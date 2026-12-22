import { expect, test } from "bun:test";
import { adoptedWorker } from "../src/setup";

test("a new primary takes over an existing Worker by its address and token", () => {
  expect(adoptedWorker("https://noop.alice.workers.dev/", " t0ken ")).toEqual({ cloud: { url: "https://noop.alice.workers.dev", name: "noop" }, token: "t0ken" });
  expect(adoptedWorker("https://my-team.alice.workers.dev", "t")?.cloud.name).toBe("my-team");
  expect(adoptedWorker("https://noop.example.com", "t")?.cloud).toEqual({ url: "https://noop.example.com", name: "noop" });
  expect(adoptedWorker("https://noop.alice.workers.dev", "")).toBeNull();
  expect(adoptedWorker("https://noop.alice.workers.dev")).toBeNull();
  expect(adoptedWorker("noop.alice.workers.dev", "t")).toBeNull();
});
