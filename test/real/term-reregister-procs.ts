// Two real host processes (src/term.ts, the daemon's own code) registering the same terminal name against a Worker.
//   bun run test/real/term-reregister-procs.ts [http://localhost:8799]   (fresh Worker state: it binds 2FA itself)
import { hotp, b32decode, stepAt } from "../../cloud/src/totp";
const BASE = process.argv[2] ?? "http://localhost:8799", TOKEN = "testtoken123456789012345678901234", EMAIL = "owner@example.com", run = Date.now().toString(36);
let fails = 0;
const check = (n: string, ok: boolean, x = "") => { console.log(`${ok ? "PASS" : "FAIL"} ${n}${x ? " — " + x : ""}`); if (!ok) fails++; };
const call = async (path: string, method = "GET", body?: unknown, token = TOKEN) => { const r = await fetch(BASE + path, { method, headers: { Authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, data: (await r.json().catch(() => ({}))) as any }; };
const notices = async () => ((await call("/api/feed?since=")).data.events as any[]).filter((e) => e.kind === "notice").map((e) => String(e.text));
const sec = (await call("/api/host/2fa/setup", "POST", {})).data.secret as string;
const key = b32decode(sec);
await call("/api/host/2fa/confirm", "POST", { totp: await hotp(key, stepAt() - 1) });
await call("/api/auth/start", "POST", { email: EMAIL }, "");
const lc = await call("/api/host/login-code");
const session = (await call("/api/auth/verify", "POST", { email: EMAIL, code: lc.data.code, totp: await hotp(key, stepAt()) }, "")).data.session;
check("owner session", !!session);
const procs: ReturnType<typeof Bun.spawn>[] = [];
const spawn = (token: string, name: string, secs: number) => { const p = Bun.spawn(["bun", "test/real/term-host-proc.ts", BASE, token, name, String(secs)], { stdout: "inherit", stderr: "inherit" }); procs.push(p); console.log(`  spawned pid ${p.pid} name ${name} token ${token === TOKEN ? "root" : "machine"}`); return p; };

// A: same name, same token, two real processes both alive -> second replaces the first, owner alerted with both IPs
const nA = `procA-${run}`;
spawn(TOKEN, nA, 14); await Bun.sleep(2500);
const before = (await notices()).filter((x) => x.includes(nA)).length;
spawn(TOKEN, nA, 10); await Bun.sleep(8000);
const a = (await notices()).filter((x) => x.includes(nA));
console.log("  notices:", a);
check("alive second copy -> alert raised", a.length > before && a.length >= 1);
check("alert has both IPs", a.some((x) => /(new IP|新连接 IP) \S+/.test(x) && /(earlier IP|旧连接 IP) \S+/.test(x)));
check("host listed", ((await call("/api/term/hosts", "GET", undefined, session)).data.hosts as string[]).includes(nA));

// B: per-machine token owns the name; a real process with the root key (a "copied shared key") cannot take it
const nB = `procB-${run}`;
const tokX = (await call("/api/host/join", "POST", { host: `mx-${run}` }, session)).data.token as string;
spawn(tokX, nB, 14); await Bun.sleep(2500);
spawn(TOKEN, nB, 8); await Bun.sleep(4000);
const b = (await notices()).filter((x) => x.includes(nB));
console.log("  notices:", b);
check("impostor with root key refused and owner told", b.some((x) => /Refused|已拒绝/.test(x)));
check("real owner of the name still listed", ((await call("/api/term/hosts", "GET", undefined, session)).data.hosts as string[]).includes(nB));
await Promise.all(procs.map((p) => Promise.race([p.exited, Bun.sleep(25000)])));
console.log(fails ? `\n${fails} FAILED` : "\nALL PASS"); process.exit(fails ? 1 : 0);
