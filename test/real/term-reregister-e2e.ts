// Real check of terminal re-registration hardening against a Worker on workerd (see README.md for starting it).
//   bun run test/real/term-reregister-e2e.ts [http://localhost:8799]
// Covers: probe + quiet replace of a silent socket, alert with both IPs for an answering socket, per-machine token name binding.
import { hotp, b32decode, stepAt } from "../../cloud/src/totp";

const BASE = process.argv[2] ?? "http://localhost:8799", WS = BASE.replace("http", "ws"), TOKEN = "testtoken123456789012345678901234", EMAIL = "owner@example.com";
const run = Date.now().toString(36);
let fails = 0;
const check = (name: string, ok: boolean, extra = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? " — " + extra : ""}`); if (!ok) fails++; };
const call = async (path: string, method = "GET", body?: unknown, token = TOKEN, headers: Record<string, string> = {}) => {
  const r = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${token}`, "content-type": "application/json", ...headers }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: (await r.json().catch(() => ({}))) as any };
};
const notices = async () => ((await call("/api/feed?since=")).data.events as any[]).filter((e) => e.kind === "notice").map((e) => String(e.text));

// owner session (fresh Worker state: bind 2FA, log in via the machine key's login code)
const sec = (await call("/api/host/2fa/setup", "POST", {})).data.secret as string | undefined;
let session = "";
if (sec) {
  const key = b32decode(sec);
  await call("/api/host/2fa/confirm", "POST", { totp: await hotp(key, stepAt() - 1) });
  await call("/api/auth/start", "POST", { email: EMAIL }, "");
  const lc = await call("/api/host/login-code");
  session = (await call("/api/auth/verify", "POST", { email: EMAIL, code: lc.data.code, totp: await hotp(key, stepAt()) }, "")).data.session;
}
check("owner session (2FA already bound on a reused Worker is fine only if state is fresh)", !!session);

/** A fake machine terminal socket: answers probes only when `answer`. */
function termHost(name: string, token: string, opts: { answer: boolean; headers?: Record<string, string> }) {
  return new Promise<{ ws: WebSocket; probes: number; closed: Promise<{ code: number; reason: string }> } | { refused: number }>((res) => {
    // Bun's WebSocket accepts headers as an option
    const ws = new (WebSocket as any)(`${WS}/api/term/host?token=${token}&host=${name}`, { headers: { "x-noop-host": name, ...(opts.headers ?? {}) } }) as WebSocket;
    const o = { ws, probes: 0, closed: null as unknown as Promise<{ code: number; reason: string }> };
    o.closed = new Promise((r) => (ws.onclose = (e) => r({ code: e.code, reason: e.reason })));
    ws.onmessage = (m) => { try { const d = JSON.parse(String(m.data)); if (d.type === "probe") { o.probes++; if (opts.answer) ws.send(JSON.stringify({ type: "probe-ack", n: d.n })); } } catch {} };
    ws.onopen = () => res(o);
    ws.onerror = () => res({ refused: -1 });
  });
}
const hostsOf = async () => (await call("/api/term/hosts", "GET", undefined, session)).data.hosts as string[];
/** Bun's client only reports "closed" once the handshake completes, which a Worker-initiated close in wrangler dev (same on the
 *  pre-PR commit) does not always do; a socket that has left OPEN has been closed by the Worker. */
const gone = async (o: any, ms = 9000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (o.ws.readyState !== 1) return Date.now() - t0; await Bun.sleep(50); } return -1; };
const t = async <T>(p: Promise<T>, ms: number): Promise<T | "timeout"> => Promise.race([p, Bun.sleep(ms).then(() => "timeout" as const)]);

// 1. silent old socket: replaced quietly after the probe window, no alert
const hA = `silent-${run}`;
const a1 = await termHost(hA, TOKEN, { answer: false }) as any;
await Bun.sleep(300);
const before = (await notices()).length;
const t0 = Date.now();
const a2 = await termHost(hA, TOKEN, { answer: true }) as any;
const goneA1 = await gone(a1);
check("silent old socket got the probe", a1.probes === 1, `probes=${a1.probes}`);
check("silent old socket replaced (left OPEN) after the probe window", goneA1 >= 0, `registration took ${Date.now() - t0}ms, readyState=${a1.ws.readyState}`);
check("no alert for a leftover socket", (await notices()).length === before, `${(await notices()).length - before} new notices`);
check("host still listed", (await hostsOf()).includes(hA));

// 2. answering old socket: replaced, owner is alerted with both IPs
const hB = `alive-${run}`;
const b1 = await termHost(hB, TOKEN, { answer: true, headers: { "cf-connecting-ip": "203.0.113.7" } }) as any;
await Bun.sleep(300);
const b2 = await termHost(hB, TOKEN, { answer: true, headers: { "cf-connecting-ip": "198.51.100.9" } }) as any;
check("answering old socket replaced", (await gone(b1)) >= 0, `readyState=${b1.ws.readyState}`);
const nb = (await notices()).filter((x) => x.includes(hB));
console.log("  alert text:", nb.at(-1));
check("alert raised once for the answering socket", nb.length === 1);
check("alert carries new and earlier IP", !!nb[0] && /(new IP|新连接 IP) \S+/.test(nb[0]) && /(earlier IP|旧连接 IP) \S+/.test(nb[0]), nb[0]);
const ips = nb[0]?.match(/(?:new IP|新连接 IP) ([^,，)）]*)(?:[,，] ?(?:earlier IP|旧连接 IP) ([^)）]*))?/);
console.log(`  new=${ips?.[1]} earlier=${ips?.[2]} (wrangler dev may rewrite cf-connecting-ip to the socket address)`);

// 3. no old socket: first registration, no alert
const hC = `first-${run}`;
const c1 = await termHost(hC, TOKEN, { answer: true }) as any;
check("first registration: no alert", !(await notices()).some((x) => x.includes(hC)));

// 4. per-machine tokens: claim, other token refused, root refused, same token may reconnect
const mint = async (host: string) => (await call("/api/host/join", "POST", { host }, session)).data.token as string;
const nameM = `bound-${run}`;
const tokX = await mint(`mx-${run}`), tokY = await mint(`my-${run}`);
check("machine tokens minted (m_ prefix)", /^m_/.test(tokX) && /^m_/.test(tokY));
const x1 = await termHost(nameM, tokX, { answer: true }) as any;
check("token X claims the name", !("refused" in x1));
const y1 = await termHost(nameM, tokY, { answer: true });
check("token Y refused for X's name", "refused" in y1);
const root1 = await termHost(nameM, TOKEN, { answer: true });
check("root key refused for X's name", "refused" in root1);
const nr = (await notices()).filter((x) => x.includes(nameM) && /Refused|已拒绝/.test(x));
check("owner notified of the refusal with IP, once (second refusal inside the quarter-hour throttle)", nr.length === 1 && /IP \S+/.test(nr[0]), nr[0]);
const x1b = x1;
const x2 = await termHost(nameM, tokX, { answer: true }) as any;
check("token X may reconnect to its own name", !("refused" in x2));
check("X's old socket replaced", (await gone(x1b)) >= 0);
const x3 = await termHost(`other-${run}`, tokX, { answer: true });
check("token X cannot take a second name", "refused" in x3);
const stillListed = await hostsOf();
check("bound host listed, refused names not listed", stillListed.includes(nameM) && !stillListed.includes(`other-${run}`), JSON.stringify(stillListed));

// 5. join again replaces the old token and its claim
const tokX2 = await mint(`mx-${run}`);
const old = await termHost(nameM, tokX, { answer: true });
check("old token of a re-joined machine no longer authenticates", "refused" in old);
const nx = await termHost(nameM, tokX2, { answer: true });
check("re-joined machine's new token can claim the name again", !("refused" in nx));

for (const s of [a2, b2, c1, x2, nx]) try { s?.ws?.close(); } catch {}
console.log(fails ? `\n${fails} FAILED` : "\nALL PASS");
process.exit(fails ? 1 : 0);
