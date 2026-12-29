// One real machine terminal host in its own process: bun test/real/term-host-proc.ts <base> <token> <name> [seconds]
import { startTermHost } from "../../src/term";
const [base, token, name, secs] = process.argv.slice(2);
const stop = startTermHost({ cloud: { url: base }, server: { token }, terminal: { enabled: true } } as any, name, { idleMs: 60_000 });
console.log(`[${process.pid}] host ${name} ${stop ? "started" : "NOT started"}`);
setTimeout(() => { stop?.(); process.exit(0); }, Number(secs ?? 20) * 1000);
