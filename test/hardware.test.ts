import { expect, test } from "bun:test";
import { madeName, parseMac, parseWindows, readHardware, hardware } from "../src/hardware";
import { awayHosts } from "../src/core";

test("a Mac reports the name and chip Apple gives it", () => {
  expect(parseMac(JSON.stringify({ SPHardwareDataType: [{ machine_name: "Mac mini", machine_model: "Mac16,11", chip_type: "Apple M4 Pro", serial_number: "SECRET" }] })))
    .toEqual({ model: "Mac mini", chip: "Apple M4 Pro" });
  expect(parseMac("{}")).toEqual({ model: undefined, chip: undefined });
});

test("Windows reports its model and case, whether the case is a number or a list", () => {
  expect(parseWindows('{"Model":"ThinkPad X1 Carbon","Chassis":[10]}')).toEqual({ model: "ThinkPad X1 Carbon", chassis: 10 });
  expect(parseWindows('{"Maker":"LENOVO","Model":"21CBCTO1WW","Version":"ThinkPad X1 Carbon Gen 10","Chassis":[10]}').model).toBe("ThinkPad X1 Carbon Gen 10");
  expect(parseWindows('{"Maker":"Acme","Model":"A1","Version":"1.0","Chassis":[3]}').model).toBe("A1");
  expect(parseWindows('{"Model":"System Product Name","Chassis":3}')).toEqual({ model: undefined, chassis: 3 });
});

test("firmware fields nobody filled in are left out", () => {
  for (const s of ["To Be Filled By O.E.M.", "System Product Name", "Default string", "O.E.M.", "", "  ", "None", undefined, 7]) expect(madeName(s)).toBeUndefined();
  expect(madeName(" NUC13ANHi7 ")).toBe("NUC13ANHi7");
});

test("this machine's hardware is read once and carries no serial number", async () => {
  const hw = await readHardware();
  expect(hardware()).toBe(hw);
  expect(Object.keys(hw).sort()).toEqual(["chassis", "chip", "model"]);
});

test("a machine is away when it was seen in the last two weeks but is not online", () => {
  const now = Date.parse("2027-01-01T12:00:00Z");
  const beat = (host: string, seen: string) => ({ host, caps: ["os:linux"], seen, busy: 2, version: "1" });
  const all = [beat("on", "2027-01-01T11:59:00Z"), beat("asleep", "2026-12-31T20:00:00Z"), beat("gone", "2026-12-01T00:00:00Z"), { ...beat("off-duty", "2026-12-31T20:00:00Z"), worker_disabled: true }, beat("broken", "")];
  expect(awayHosts(new Set(["on"]), all, now).map((h) => h.host)).toEqual(["asleep"]);
});
