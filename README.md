# Noop

Your own AI team, so your day can be a no-op.

> [!NOTE]
> **This is a fork.** `jinzhongjia/noop` is a fork of [huacnlee/noop](https://github.com/huacnlee/noop), developed
> on its own. It adds OpenCode v2, Devin CLI and Antigravity CLI (`agy`) as agent CLIs next to Claude Code and Codex:
> tasks, MCP servers, guests, routing and review, `noop learn`, in-app sign-in for each machine's own CLI logins
> (including gateways), and a per-machine CLI switch. It has no installer scripts and no prebuilt releases: the Worker, the daemon binary and the native
> clients are each deployed from source, step by step, as [docs/deploy.md](docs/deploy.md) describes. Issues and pull
> requests go to [jinzhongjia/noop](https://github.com/jinzhongjia/noop/issues).

<img width="2000" height="1390" alt="The Noop app: the team channel with agent updates, beside lists of tasks" src="docs/screenshot.png" />

Noop runs a small team of Claude Code, Codex, OpenCode, Devin and Antigravity agents on your own computers. They do your daily work, decide what they can based on how you've decided before, and only ask you when something really needs you — with a short list of options you answer in one tap.

- **Works for you, not with you** — give it a goal in one sentence; it breaks the work down, runs it in parallel and comes back with results.
- **Learns how you decide** — starts cautious, asks more early on, and takes over more as it proves it decides like you.
- **Quiet** — no noise, no raw errors. You hear about results and decisions, nothing else.
- **Yours** — runs on your machines and your own free Cloudflare account. No shared service, no one else's server; the only outside calls are anonymous usage statistics ([details](#usage-statistics)).

Noop was created by huacnlee: [sponsor the original author](https://github.com/sponsors/huacnlee).

## Deploy

Noop has three independent parts, each deployed on its own: the **Worker** on your Cloudflare account (the API and
the web client), the **daemon** on your machines (one always-on primary, any number of workers and guests, shipped as
one self-contained binary), and the optional **native clients** (macOS, Windows, Linux, iOS, Android). See
[docs/deploy.md](docs/deploy.md) for the exact commands (in Chinese).

On macOS, run the daemon in your logged-in desktop session (`brew services start noop` starts it at login; Noop
registers no service of its own). It keeps the Mac from idle sleep while it runs. Keep the primary Mac logged in and awake; sleep, logout or closing the lid
pauses scheduling and chat processing until it returns.

## Use

Open your Noop address on any device and sign in with a code sent to your email. On your phone, add it to the home screen and turn on notifications.

Then just talk to it. When it needs you, you'll get a notification with the choices; answer right there.

## Remote control

Noop includes low-latency P2P WebRTC remote screen control (`sidecar/noop-screen`):

- **Signaling only on the Worker**: `cloud/src/screen.ts` forwards only `rtc.offer`, `rtc.answer`, `rtc.ice`, and `rtc.close` JSON frames and issues short-lived STUN/TURN credentials. Media and keyboard/mouse input never pass through the Durable Object.
- **P2P data plane**: one SendOnly low-latency H.264 video track (zero B-frames, NACK/TWCC, PLI/FIR keyframe recovery) plus two DataChannels: `motion` (`ordered: false, maxRetransmits: 0`, 13-byte little-endian binary frames) and `input` (`ordered: true`, JSON for keyboard, mouse buttons, wheel, clipboard, and quality).
- **Rust sidecar (`sidecar/noop-screen`)**: built with `str0m` (Sans-IO, `aws-lc-rs`) + `tokio` (`tokio::select!`). Capture and input per platform: ScreenCaptureKit + VideoToolbox + CGEvent (macOS, native); FFmpeg `gdigrab` + H.264 + SendInput (Windows); FFmpeg `x11grab` + VA-API or libx264 + `xdotool`/`ydotool` (Linux). `source = "mock"` produces a test pattern and is meant for tests only.

Build and test the sidecar:

```sh
mise run build:sidecar   # cargo build --release --manifest-path sidecar/noop-screen/Cargo.toml
mise run test:sidecar    # unit + WebRTC P2P loopback tests with --source mock
```

Enable on a machine in `config.local.toml` (or via **Settings → Machines** with 2FA):

```toml
[screen]
enabled = true
# binary = "/path/to/noop-screen"   # optional; or set NOOP_SCREEN_BIN
# source = "auto"                   # auto | native | ffmpeg | mock
```

Optional TURN credentials (Worker secrets in `cloud/`):

- **Cloudflare Calls TURN**: `HUB_CF_TURN_TOKEN_ID`, `HUB_CF_TURN_API_TOKEN`
- **coturn / TURN REST (HMAC-SHA1)**: `HUB_TURN_URLS`, `HUB_TURN_SECRET`
- **Static fallback / STUN**: `HUB_TURN_USERNAME`, `HUB_TURN_CREDENTIAL`, `HUB_STUN_URLS`, `HUB_TURN_TTL`

OS permissions required on the controlled host:

- **macOS**: Screen Recording and Accessibility (System Settings → Privacy & Security).
- **Windows**: interactive desktop session, and `ffmpeg` on `PATH` (it does all the capture and encoding).
- **Linux**: an X11 session (`DISPLAY` set; Wayland is not supported, capture uses `x11grab`), `ffmpeg` with `x11grab` and libx264 on `PATH` (VA-API is used when a render node is present), and an input tool on `PATH`: `xdotool` is recommended, `ydotool` (with its daemon running) is supported. The sidecar does not write to `/dev/uinput` itself.

## Usage statistics

Noop counts usage with the author's own [NsMetry](https://github.com/huacnlee/nsmetry) instance on Cloudflare (no cookies, no fingerprinting, no IP address kept):

- The apps send the name of each screen opened (`/chat`, `/task`, `/settings`, ...), the app version, the OS and a random install ID, in batches. No email, Noop URL, task, channel, message or file name.
- The primary machine sends one heartbeat a day with the Noop build date, the OS family and a random install ID.
- Your Noop Worker sends one report a day with the Noop build date, a random install ID and counts only: machines online, devices signed in during the last day per platform (iOS, Android, macOS, Windows, Linux, web) and MCP connectors. It is sent by the deployed Worker with every redeploy, so it also covers apps that are not updated.

The daemon heartbeat can be turned off with either of these:

```toml
# config.toml
[telemetry]
enabled = false
```

```sh
export NOOP_TELEMETRY=0   # or DO_NOT_TRACK=1
```

The Worker report is turned off on the Worker itself, from `cloud/`:

```sh
bunx wrangler secret put HUB_TELEMETRY   # enter: off
```

## License

MIT

## More projects

- [Disktree](https://huacnlee.github.io/disktree/) — A native disk-space explorer for macOS and Linux. See what fills your disk as a nested treemap, and review every path before removing anything.
- [Omasend](https://huacnlee.github.io/omasend/) — A native LocalSend client. Share files, folders, screenshots, and text over your local network, with no account or cloud upload.
- [Omamail](https://huacnlee.github.io/omamail/) — A native email and calendar app with multiple accounts and keyboard navigation. Runs as an Omarchy plugin or a standalone desktop app.
- [huacnlee/cargo](https://huacnlee.github.io/cargo/) — A drop-in Cargo fork: every git worktree of a project shares one build directory, which stays under a size limit on its own.
- [omarchy-mihoro](https://github.com/huacnlee/omarchy-mihoro) — An Omarchy bar panel for Mihoro. Monitor your proxy, switch between Rule, Global, and Direct modes, and manage subscriptions.
- [omarchy-which-key](https://github.com/huacnlee/omarchy-which-key) — Which Key for the desktop. Hold Super to see a shortcut guide drawn from your active Omarchy and Hyprland keybindings.
