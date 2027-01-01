// The app's NsMetry client is opt-in: nothing is created, stored or sent unless a local setting explicitly enables it.
// When enabled, only screen names and the app version leave the device, with a random install id kept in Storage
// under "nsmetry.uid": no email, hub address, task, channel or message content.
import { signal, Storage } from "nsh";
import { createNsMetry } from "nsmetry";
import { CLIENT_VERSION } from "./version";

/** Local settings that opt in to NsMetry ("1", "true" or "on"). Off unless one is explicitly set. */
export const ANALYTICS_ENABLED_KEYS = ["nsmetry.enabled", "hub.analytics", "hub.nsmetry"] as const;
const isOn = (v: string | null | undefined) => {
  const s = (v ?? "").trim().toLowerCase();
  return s === "1" || s === "true" || s === "on" || s === "yes";
};

type Client = ReturnType<typeof createNsMetry>;
let enabled = false;
let client: Client | null = null;
let resolved = false;
const pending: ((c: Client) => void)[] = [];

function start(): Client {
  if (client) return client;
  client = createNsMetry({
    endpoint: "https://nsmetry.huacnlee-account.workers.dev",
    site: "noop",
    persistUserId: true,
    // Release builds write the version into version.ts; a dev build reports "dev".
    appVersion: CLIENT_VERSION,
  });
  for (const fn of pending.splice(0)) fn(client);
  return client;
}

function use(fn: (c: Client) => void) {
  if (client) fn(client);
  else if (!resolved) pending.push(fn);
}

async function loadOptIn() {
  try {
    for (const key of ANALYTICS_ENABLED_KEYS) {
      if (isOn(await Storage.getItem(key))) {
        enabled = true;
        resolved = true;
        start();
        return;
      }
    }
  } catch {
    // storage unavailable: stay off
  }
  resolved = true;
  pending.length = 0;
}
const optIn = loadOptIn();

/** A client-shaped facade: inert unless the opt-in setting is present. */
export const nsmetry = {
  track(name: string, props?: Record<string, string | number | boolean | null | undefined>) {
    use((c) => c.track(name, props));
  },
  screen(path: string, props?: Record<string, string | number | boolean | null | undefined>) {
    use((c) => c.screen(path, props));
  },
  identify(userId: string | null | undefined) {
    use((c) => c.identify(userId));
  },
  async flush(): Promise<void> {
    await optIn;
    if (client) await client.flush();
  },
  shutdown(): Promise<void> {
    return client ? client.shutdown() : Promise.resolve();
  },
  setEnabled(on: boolean) {
    enabled = on;
    resolved = true;
    if (on) start();
    else { pending.length = 0; client?.setEnabled(false); }
  },
  get queued(): number {
    return client?.queued ?? 0;
  },
};

/** The page the signed-in app shows, as a path without ids ("/task", not "/task/T-1"); set by the chat view. */
export const chatScreen = signal<string | null>(null);
