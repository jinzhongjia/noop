import { expect, test } from "nsh/test";
import { interfaceLocale } from "./interface-locale";

test("the system is told the interface is Chinese only when the device is not", () => {
  expect(interfaceLocale("zh", "en-US")).toBe("zh-CN");
  expect(interfaceLocale("zh", "ja-JP")).toBe("zh-CN");
  expect(interfaceLocale("zh", "zh-HK")).toBe(null);
  expect(interfaceLocale("en", "en-US")).toBe(null);
  expect(interfaceLocale("en", "zh-CN")).toBe(null);
});
