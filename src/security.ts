// `noop security`: a deterministic check of this Noop deployment and this machine's Noop setup. The weekly built-in
// routine `security-check` runs it first, then looks at the rest of the computer. Read-only: it never changes anything.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { okRedirect } from "../cloud/src/mcp";
import { type Cfg, HOME_DIR, L, P } from "./core";
import { FileKeyStore, type KeyStore, OsKeyStore, keyStore } from "./dpop";
import { dpopRefusal, hubFetch, tokenState } from "./hub";

export type Finding = { level: "ok" | "warn" | "bad"; area: "Worker" | "本机"; text: string };

export async function securityReport(cfg: Cfg, host: string, primary: boolean, getKeyStore: () => KeyStore = keyStore): Promise<Finding[]> {
  const out: Finding[] = [];
  const add = (level: Finding["level"], area: Finding["area"], text: string) => out.push({ level, area, text });
  const url = String(cfg.cloud?.url ?? "").replace(/\/$/, "");
  const token = String(cfg.server?.token ?? "");
  let live: number | null | undefined; // entries in the Worker's HUB_ALLOW_IPS (null: off; undefined: Worker didn't say)
  let liveOwners: string[] | undefined; // Worker's live HUB_OWNER_EMAIL allow-list (undefined: unreachable or older Worker)
  let liveMail: boolean | undefined; // Worker's live mailer readiness (undefined: unreachable or older Worker)
  let reached = false;

  // ---- the Worker (the owner's own Cloudflare deployment)
  if (!url) add("warn", "Worker", L("[cloud] url is not configured: no cloud deployment to check", "没有配置 [cloud] url：没有云端部署可查"));
  else {
    // A dead or unroutable Worker must fail this check quickly, not hang the whole command.
    // The table exports are root-only (credential tables are never open to a step-up): a HUB_TOKEN in the environment is
    // used for this run only (key: null, not saved); otherwise the saved credentials.
    const envRoot = process.env.HUB_TOKEN?.trim();
    const call = (path: string, root = false) =>
      hubFetch(cfg, `${url}${path}`, { headers: { "x-noop-host": host }, signal: AbortSignal.timeout(15_000) }, root && envRoot ? { token: envRoot, key: null } : {});
    let audited = false;
    const audit = async () => {
      audited = true;
      let noRoot = false;
      const rows = async (table: string) => {
        const r = await call(`/api/host/export?table=${table}&after=0&limit=200`, true).catch(() => null);
        if (r?.status === 403 && !noRoot) { noRoot = true; add("warn", "Worker", L("Sessions, OAuth clients and login failures were not audited: a joined machine's token cannot export tables. Run HUB_TOKEN=<root key> noop security (the value is used for that run only)", "未审计登录会话、OAuth 客户端和登录失败：加入的机器的凭据不能导出表。请用 HUB_TOKEN=<根密钥> noop security 运行（只用于这一次）")); }
        return r?.ok ? ((await r.json()) as { rows: Record<string, any>[] }).rows : null;
      };
      const ownerList = (liveOwners ?? owners(cfg)).map((e) => e.toLowerCase());
      const sessions = await rows("sessions");
      if (sessions) {
        const strangers = sessions.filter((s) => ownerList.length && !ownerList.includes(String(s.email).toLowerCase()));
        const lines = sessions.map((s) => L(`${s.email} · ${s.scope ?? (String(s.ua).startsWith("mcp:") ? "mcp" : "owner")} · ${String(s.ua ?? "").slice(0, 40)} · last ${new Date(Number(s.last_seen)).toISOString().slice(0, 10)}`, `${s.email} · ${s.scope ?? (String(s.ua).startsWith("mcp:") ? "mcp" : "owner")} · ${String(s.ua ?? "").slice(0, 40)} · 最近 ${new Date(Number(s.last_seen)).toISOString().slice(0, 10)}`));
        add(strangers.length ? "bad" : sessions.length > 6 ? "warn" : "ok", "Worker",
          L(`${sessions.length} login session(s)${strangers.length ? `, ${strangers.length} not from an owner email` : ""}${sessions.length > 6 ? " (a lot; if you do not recognise them run noop revoke-sessions)" : ""}${lines.length ? `:\n    ${lines.join("\n    ")}` : ""}`, `${sessions.length} 个登录会话${strangers.length ? `，其中 ${strangers.length} 个不是 owner 邮箱` : ""}${sessions.length > 6 ? "（偏多，不认识的就运行 noop revoke-sessions）" : ""}${lines.length ? `：\n    ${lines.join("\n    ")}` : ""}`));
      }
      const clients = await rows("oauth_clients");
      if (clients) {
        const view = clients.map((c) => { const j = JSON.parse(String(c.json)); return { name: String(j.client_name), uris: (j.redirect_uris ?? []) as string[] }; });
        const bad = view.filter((c) => c.uris.some((u) => !okRedirect(u)));
        add(bad.length ? "warn" : "ok", "Worker", L(`${view.length} MCP/OAuth client(s)${bad.length ? `, ${bad.length} with a callback outside the allowed range (can no longer authorize): ${bad.map((c) => `${c.name} → ${c.uris.join(" ")}`).join("; ")}` : ""}`, `${view.length} 个 MCP/OAuth 客户端${bad.length ? `，${bad.length} 个回调地址不在允许范围（已无法授权）：${bad.map((c) => `${c.name} → ${c.uris.join(" ")}`).join("；")}` : ""}`));
      }
      const kv = await rows("kv");
      const fails = kv?.find((r) => r.k === "auth_fails");
      if (fails) {
        const f = JSON.parse(String(fails.v));
        if (f.day === new Date().toISOString().slice(0, 10) && f.n > 0) add(f.n >= 10 ? "warn" : "ok", "Worker", L(`${f.n} failed verification(s) today (locks at 20)`, `今天验证失败 ${f.n} 次（20 次锁定）`));
      }
    };
    const tf = await call("/api/host/2fa").catch((e) => e as Error);
    if (tf instanceof Error) add("bad", "Worker", L(`Cannot reach ${url}: ${tf.message}`, `连不上 ${url}：${tf.message}`));
    else if (tf.status === 403 && (await tf.clone().json().catch(() => ({})) as { error?: string }).error === "ip_blocked") {
      const { ip } = await tf.json().catch(() => ({})) as { ip?: string };
      add("bad", "Worker", L(`This machine's public IP is blocked by HUB_ALLOW_IPS: ${ip}`, `本机出口 IP 被 HUB_ALLOW_IPS 挡住了：${ip}`));
    } else if (tf.status === 404) add("bad", "Worker", L("The Worker runs old code (no 2FA): redeploy the Worker", "Worker 运行的是旧代码（没有两步验证）：请重新部署 Worker"));
    else if (tf.status === 401 && await dpopRefusal(tf)) add("bad", "Worker", L(`${await dpopRefusal(tf)}`, `Worker 拒绝了 DPoP 证明：${await dpopRefusal(tf)}（若与时钟有关，请校准本机时间）`));
    else if (tf.status === 401) add("bad", "Worker", L("The Worker rejected the machine key (401): this machine's [server] token does not match the Worker's HUB_TOKEN", "机器密钥被 Worker 拒绝（401）：本机的 [server] token 和 Worker 的 HUB_TOKEN 不一致"));
    else if (!tf.ok) add("bad", "Worker", L(`Checking 2FA failed: HTTP ${tf.status}`, `查询两步验证失败：HTTP ${tf.status}`));
    else {
      const skew = Date.parse(tf.headers.get("date") ?? "") - Date.now();
      if (Math.abs(skew) > 45_000) add("warn", "本机", L(`This machine's clock is ${Math.round(Math.abs(skew) / 1000)}s ${skew > 0 ? "behind" : "ahead of"} the Worker's: DPoP proofs are rejected beyond about 60s. Turn on automatic time`, `本机时钟与 Worker 相差 ${Math.round(Math.abs(skew) / 1000)} 秒（${skew > 0 ? "慢了" : "快了"}）：超过约 60 秒 DPoP 证明会被拒绝。请开启自动校时`));
      reached = true;
      const d = (await tf.json()) as { bound: boolean; since: number | null; allow_ips?: number | null; owners?: unknown; mail?: unknown };
      live = d.allow_ips;
      if (Array.isArray(d.owners)) liveOwners = d.owners.map((e) => String(e).trim()).filter(Boolean);
      if (typeof d.mail === "boolean") liveMail = d.mail;
      add(d.bound ? "ok" : "bad", "Worker", d.bound ? L(`2FA is bound (${new Date(d.since ?? 0).toISOString().slice(0, 10)})`, `两步验证已绑定（${new Date(d.since ?? 0).toISOString().slice(0, 10)}）`) : L("2FA is not bound: nobody can log in. Run noop 2fa setup", "两步验证还没绑定：任何人都无法登录。运行 noop 2fa setup"));
      await audit(); // the exports below
    }
    if (!audited && envRoot) await audit(); // saved credentials refused: the root key from the environment can still audit
    // configuration that belongs on the Worker: prefer the live Worker status, fall back to local config.toml for older Workers
    if (reached) {
      const effectiveOwners = liveOwners ?? owners(cfg);
      add(
        effectiveOwners.length ? "ok" : "bad",
        "Worker",
        effectiveOwners.length
          ? L(`Owner email allow-list: ${effectiveOwners.join(", ")}`, `owner 邮箱白名单：${effectiveOwners.join(", ")}`)
          : liveOwners !== undefined
            ? L("HUB_OWNER_EMAIL is not configured on the Worker: no owner allow-list, and login notices cannot be sent", "Worker 没有配置 HUB_OWNER_EMAIL：没有 owner 白名单，登录通知也发不出去")
            : L("[email] to is not configured: no owner allow-list, and login notices cannot be sent", "没有配置 [email] to：没有 owner 白名单，登录通知也发不出去"),
      );
      const mailOk = liveMail !== undefined ? liveMail : Boolean(cfg.email?.host || cfg.email?.from);
      add(
        mailOk ? "ok" : "warn",
        "Worker",
        mailOk
          ? L("Email sending is configured (codes, login notices)", "发信已配置（验证码、登录通知）")
          : liveMail !== undefined
            ? L("Email sending is not configured on the Worker (HUB_SMTP / HUB_MAIL_FROM): no new-login notices", "Worker 没有配置发信（HUB_SMTP / HUB_MAIL_FROM）：收不到新登录通知")
            : L("Email sending is not configured: no new-login notices", "没有配置发信：收不到新登录通知"),
      );
    }
    // what the Worker enforces (live): HUB_ALLOW_IPS is a Worker secret, set with `wrangler secret put` and a redeploy
    if (live === null) add("warn", "Worker", L("No IP allow-list: any network can reach the login page", "没有开启 IP 白名单：任何网络都能访问登录页"));
    else if (typeof live === "number") add("ok", "Worker", L(`IP allow-list active: ${live} entries`, `IP 白名单生效中：${live} 项`));
  }

  // ---- this machine's Noop setup
  let ks: KeyStore | null = null;
  let ksErr: string | null = null;
  try { ks = getKeyStore(); } catch (e) { ksErr = (e as Error).message; }
  const ts = ks ? tokenState(cfg) : (!token ? "none" : token.startsWith("m_") || cfg.server?.jkt ? "unbound" : "root");
  if (ts === "bound") add("ok", "本机", L(`This machine's token is bound to a device key (jkt ${String(cfg.server?.jkt).slice(0, 12)}…)`, `本机令牌已绑定设备密钥（jkt ${String(cfg.server?.jkt).slice(0, 12)}…）`));
  else if (ts === "unbound") add("warn", "本机", L("This machine's token is not bound to a device key (made before DPoP, or the key file is missing): run noop init to log in again", "本机令牌没有绑定设备密钥（DPoP 之前签发的，或密钥文件丢了）：运行 noop init 重新登录"));
  else if (ts === "root") add("bad", "本机", L("A root-style key (HUB_TOKEN) is saved on this machine in plain text and is not bound to a device key: log in with noop init (it removes the saved key), keep the root key only in the Worker secret and your password manager", "本机明文保存着根密钥（HUB_TOKEN），且没有绑定设备密钥：运行 noop init 登录（会删除已保存的密钥），根密钥只放在 Worker secret 和密码管理器里"));
  if (ksErr || !ks) {
    add("bad", "本机", L(`No OS secret store is available for the device key: ${ksErr ?? "unavailable"}`, `本机没有可用的系统密钥库来保存设备密钥：${ksErr ?? "不可用"}`));
  } else if (ks instanceof OsKeyStore) {
    if (ks.plainLeft()) add("bad", "本机", L(`A plain-text device key file is still on disk next to noop.toml (it could not be moved into ${ks.describe()}): run noop init, or delete dpop-key.json`, `磁盘上仍有明文设备密钥文件 dpop-key.json（没能迁入 ${ks.describe()}）：运行 noop init，或手动删除该文件`));
    else add("ok", "本机", L(`The device key lives in the ${ks.describe()}; no plain-text copy on disk`, `设备密钥存在 ${ks.describe()} 中，磁盘上没有明文副本`));
  } else {
    let keyHere = false, m: number | null = null;
    try { keyHere = ks instanceof FileKeyStore && ks.exists(); if (keyHere) m = (ks as FileKeyStore).mode(); }
    catch (e) { add("warn", "本机", L(`The device key location could not be checked: ${(e as Error).message}`, `无法检查设备密钥的位置：${(e as Error).message}`)); }
    if (keyHere) {
      const note = L("the key is a PLAIN-TEXT file: anyone who copies this disk has it. This host has no OS secret store (macOS Keychain, Windows DPAPI, or secret-tool on Linux); install one", "密钥是明文文件：整盘被拷走就泄露。本机没有可用的系统密钥库（macOS Keychain、Windows DPAPI 或 Linux 的 secret-tool），请安装");
      add("bad", "本机", L(`The device key file ${ks.describe()}${m !== null ? ` (mode ${m.toString(8)})` : ""}: `, `设备密钥文件 ${ks.describe()}${m !== null ? `（权限 ${m.toString(8)}）` : ""}：`) + note);
    }
  }
  if (token.length < 32) add("bad", "本机", L("The machine key is too short (< 32 characters)", "机器密钥太短（< 32 个字符）"));
  for (const f of [join(HOME_DIR, "noop.toml"), P("config.local.toml")]) {
    if (!existsSync(f) || process.platform === "win32") continue;
    const mode = statSync(f).mode & 0o777;
    if (mode & 0o077) add("bad", "本机", L(`${f} has mode ${mode.toString(8)}, readable by other users: chmod 600 ${f}`, `${f} 权限是 ${mode.toString(8)}，其他用户可读：chmod 600 ${f}`));
  }
  const shared = existsSync(P("config.toml")) ? sharedSecrets(Bun.TOML.parse(readFileSync(P("config.toml"), "utf8")) as Cfg) : [];
  if (shared.length) add("warn", "本机", L(`The shared config.toml (synced to every host and the cloud) holds secrets: ${shared.join(", ")}. Move them to config.local.toml (never synced) and rotate them`, `共享的 config.toml（会同步到每台主机和云端）里有密钥：${shared.join("、")}。移到 config.local.toml（不同步）并更换`));
  const srv = cfg.server ?? {};
  if (primary && srv.enabled !== false) {
    const h = String(srv.host ?? "127.0.0.1");
    if (h === "0.0.0.0" || h === "::") add("warn", "本机", L(`The local chat server listens on ${h}:${srv.port ?? 8787} (plain HTTP, machine key): anyone on the LAN can connect. With the cloud in use, change it to 127.0.0.1 or bind only the Tailscale IP`, `本机聊天服务监听 ${h}:${srv.port ?? 8787}（明文 HTTP、机器密钥）：局域网里的人都能连。用了云端就改成 127.0.0.1，或只绑 Tailscale IP`));
    else add("ok", "本机", L(`The local chat server listens only on ${h}`, `本机聊天服务只监听 ${h}`));
  }
  const stateFile = P("accounts", "state.json");
  if (existsSync(stateFile) && process.platform !== "win32") {
    try {
      const mode = statSync(stateFile).mode & 0o777;
      if (mode & 0o077) add("bad", "本机", L(`accounts/state.json has mode ${mode.toString(8)}, readable by other users: chmod 600 ${stateFile}`, `accounts/state.json 权限是 ${mode.toString(8)}，其他用户可读：chmod 600 ${stateFile}`));
    } catch {}
  }
  const ntf = cfg.notify ?? {};
  if (ntf.slack_bot_token && ntf.slack_channel && !String(ntf.slack_owner_user_id ?? "").trim())
    add("warn", "本机", L("Slack reply polling is off: notify.slack_owner_user_id is not set, so decision cards cannot be answered from Slack (fail-closed)", "Slack 回复轮询未启用：没有设置 notify.slack_owner_user_id，因此无法从 Slack 回答决策卡（安全默认拒绝）"));
  if (ntf.discord_bot_token && ntf.discord_channel && !String(ntf.discord_owner_user_id ?? "").trim())
    add("warn", "本机", L("Discord reply polling is off: notify.discord_owner_user_id is not set, so decision cards cannot be answered from Discord (fail-closed)", "Discord 回复轮询未启用：没有设置 notify.discord_owner_user_id，因此无法从 Discord 回答决策卡（安全默认拒绝）"));
  return out;
}

// Secret values that belong in config.local.toml, not in the shared config.toml that sync uploads.
const SECRET_KEYS = [["email", "pass"], ["server", "token"], ["notify", "slack_bot_token"], ["notify", "slack_webhook"],
  ["notify", "discord_bot_token"], ["notify", "discord_webhook"], ["notify", "ntfy_token"],
  ["slack", "app_token"], ["slack", "user_token"], ["discord", "bot_token"]] as const;
export const sharedSecrets = (shared: Cfg): string[] =>
  SECRET_KEYS.filter(([s, k]) => String(shared?.[s]?.[k] ?? "").trim() !== "").map(([s, k]) => `[${s}] ${k}`);

const owners = (cfg: Cfg) => String(cfg.email?.to ?? "").split(",").map((e) => e.trim()).filter(Boolean);

export function formatReport(host: string, items: Finding[]): string {
  const icon = { ok: "✓", warn: "⚠", bad: "✗" };
  const bad = items.filter((i) => i.level === "bad").length, warn = items.filter((i) => i.level === "warn").length;
  const head = L(`Noop security check · ${host} · ${bad ? `${bad} high-risk` : "no high-risk"}${warn ? `, ${warn} warning(s)` : ""}`, `Noop 安全检查 · ${host} · ${bad ? `${bad} 个高风险` : "无高风险"}${warn ? `，${warn} 个提醒` : ""}`);
  return [head, ...(["Worker", "本机"] as const).flatMap((a) => {
    const xs = items.filter((i) => i.area === a);
    return xs.length ? [`\n[${a === "本机" ? L("This machine", a) : a}]`, ...xs.map((i) => `  ${icon[i.level]} ${i.text}`)] : [];
  })].join("\n");
}
