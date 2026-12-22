import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { TEMPLATES } from "../src/templates";

const ROOT = join(import.meta.dir, "..", "templates");

/** Every file under templates/, with forward-slash relative paths. */
function templateFiles(dir = ROOT, prefix = ""): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    return e.isDirectory() ? templateFiles(join(dir, e.name), rel) : [rel];
  }).sort();
}

test("the embedded template index lists exactly the files under templates/, with their contents", () => {
  const onDisk = templateFiles();
  expect(Object.keys(TEMPLATES).sort()).toEqual(onDisk);
  for (const rel of onDisk) expect(TEMPLATES[rel]).toBe(readFileSync(join(ROOT, rel), "utf8"));
});
