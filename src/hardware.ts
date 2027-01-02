// What this machine is (its model, processor and kind of case), for the app's Machines page. Read once when the daemon
// starts and then sent with every heartbeat: it does not change while the machine runs, so it costs no extra push.
import { readFileSync } from "node:fs";
import { cpus } from "node:os";

export type Hardware = { /** "Mac mini", "ThinkPad X1" */ model?: string; /** "Apple M4 Pro" */ chip?: string; /** SMBIOS chassis type: 3 desktop, 10 notebook, 23 rack */ chassis?: number };

/** Firmware fields a builder never filled in say nothing about the machine. */
const BLANK = /^(to be filled|system product name|default string|not (specified|applicable|available)|o\.?e\.?m\.?$|none$|unknown$|n\/a$|all series$|x\.x$|\W*$)/i;
export const madeName = (s: unknown): string | undefined => {
  const name = typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, 60) : "";
  return name && !BLANK.test(name) ? name : undefined;
};
const chassisOf = (x: unknown): number | undefined => { const n = Number(x); return Number.isInteger(n) && n > 0 && n < 128 ? n : undefined; };

/** `system_profiler SPHardwareDataType -json` → the model as Apple names it; `hw.model` alone is only a code ("Mac16,11"). */
export function parseMac(json: string): Hardware {
  const d = (JSON.parse(json) as { SPHardwareDataType?: { machine_name?: string; chip_type?: string; cpu_type?: string }[] }).SPHardwareDataType?.[0];
  return { model: madeName(d?.machine_name), chip: madeName(d?.chip_type ?? d?.cpu_type) };
}
/** Lenovo puts a type code in the model ("21CBCTO1WW") and the name people know in the version ("ThinkPad X1 Carbon Gen 10"). */
export const modelOf = (maker: unknown, model: unknown, version: unknown): string | undefined =>
  (/lenovo/i.test(String(maker ?? "")) ? madeName(version) : undefined) ?? madeName(model);
/** PowerShell's `{ Maker, Model, Version, Chassis }`; Chassis may come as a list. */
export function parseWindows(json: string): Hardware {
  const d = JSON.parse(json) as { Maker?: string; Model?: string; Version?: string; Chassis?: number | number[] };
  return { model: modelOf(d.Maker, d.Model, d.Version), chassis: chassisOf([d.Chassis].flat()[0]) };
}

const WINDOWS = "$c=Get-CimInstance Win32_ComputerSystem; $p=Get-CimInstance Win32_ComputerSystemProduct; $e=Get-CimInstance Win32_SystemEnclosure | Select-Object -First 1; @{Maker=$c.Manufacturer; Model=$c.Model; Version=$p.Version; Chassis=@($e.ChassisTypes)} | ConvertTo-Json -Compress";

async function run(cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: 20_000, windowsHide: true });
  const out = await new Response(p.stdout).text();
  if ((await p.exited) !== 0) throw new Error(`${cmd[0]} failed`);
  return out;
}

async function probe(): Promise<Hardware> {
  if (process.platform === "darwin") return parseMac(await run(["/usr/sbin/system_profiler", "SPHardwareDataType", "-json"]));
  if (process.platform === "win32") return parseWindows(await run(["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", WINDOWS]));
  const dmi = (f: string) => { try { return readFileSync(`/sys/class/dmi/id/${f}`, "utf8").trim(); } catch { return undefined; } };
  return { model: modelOf(dmi("sys_vendor"), dmi("product_name"), dmi("product_version")), chassis: chassisOf(dmi("chassis_type")) };
}

let known: Hardware | undefined;
/** What is known so far; undefined until `readHardware` has answered. */
export const hardware = (): Hardware | undefined => known;

/** Reads it, once. Anything that cannot be read is left out: the page then goes by the machine's name and system. */
export async function readHardware(): Promise<Hardware> {
  if (known) return known;
  const hw = await probe().catch((): Hardware => ({}));
  return (known = { model: hw.model, chip: hw.chip ?? madeName(cpus()[0]?.model), chassis: hw.chassis });
}
