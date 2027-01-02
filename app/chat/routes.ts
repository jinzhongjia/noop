import type { PhoneSection } from "../settings/settings-store";

export type Route =
  | { name: "channel" }
  | { name: "terminal"; host: string; task?: string; repo?: string }
  | { name: "screen"; host: string }
  | { name: "team" }
  | { name: "task"; id: string }
  | { name: "machines" }
  | { name: "host"; host: string }
  | { name: "notify" }
  | { name: "settings"; section: PhoneSection }
  | { name: "member"; id: string }
  | { name: "routine"; routine: string }
  | { name: "rules" }
  | { name: "tasks" }
  | { name: "prs"; prId?: string }
  | { name: "reports" }
  | { name: "doc"; path: string };
export const CHANNEL: Route = { name: "channel" };
