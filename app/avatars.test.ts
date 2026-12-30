import { expect, test } from "nsh/test";
import { agentDisplayName, avatarOf } from "./avatars";


test("every fleet agent id and name has an avatar", () => {
  const ids = ["lead", "reviewer", "rust-maintainer", "release-manager", "ops-watcher", "chief-of-staff", "dispatcher", "architect", "reporter", "apprentice", "oss-triage", "planner", "whitehat"];
  for (const id of ids) expect(avatarOf(id)).not.toBeNull();
  expect(avatarOf("Zhenyuan@huacnlee-omarchy-lb")).not.toBeNull();
});

test("the planner is shown as Zhenyuan", () => {
  expect(agentDisplayName("Zhenyuan@host", false)).toBe("Zhenyuan");
  expect(agentDisplayName("planner", true)).toBe("镇元子");
  expect(agentDisplayName("medic@huacnlee-omarchy-lb", true)).toBe("千里眼");
  expect(agentDisplayName("medic@huacnlee-omarchy-lb", false)).toBe("Qianli");
  expect(avatarOf("medic@host")).toBeNull();
});

test("the white hat is shown as Bai Ze with its own avatar", () => {
  expect(avatarOf("Bai Ze@huacnlee-omarchy-lb")).toBe(avatarOf("whitehat"));
  expect(agentDisplayName("Bai Ze@host", true)).toBe("白泽");
  expect(agentDisplayName("Bai Ze@host", false)).toBe("Bai Ze");
  expect(agentDisplayName("whitehat", true)).toBe("白泽");
});
