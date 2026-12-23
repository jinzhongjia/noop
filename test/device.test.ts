// A security alert names the device a person would recognise, not the raw User-Agent.
import { expect, test } from "bun:test";
import { deviceOf } from "../cloud/src/device";

test("browsers and systems by name", () => {
  expect(deviceOf("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36")).toBe("Chrome 159 · macOS");
  expect(deviceOf("Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1")).toBe("Safari 26 · iPhone");
  expect(deviceOf("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0")).toBe("Edge 140 · Windows");
  expect(deviceOf("Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0")).toBe("Firefox 140 · Linux");
  expect(deviceOf("Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36")).toBe("Chrome 150 · Android");
});

test("a native client or tool keeps its name; an unknown agent stays as it came", () => {
  expect(deviceOf("noop/1.3.4")).toBe("noop 1.3.4");
  expect(deviceOf("curl/8.7.1")).toBe("curl 8.7.1");
  expect(deviceOf("")).toBe("");
  expect(deviceOf("something odd")).toBe("something odd");
});
