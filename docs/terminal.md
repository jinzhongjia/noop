# Remote terminal

Open a shell in a machine's Home folder (the primary or any worker) from the web client or the app: **Settings → Machines → the machine → Open terminal**. By default you land in `$HOME`. From a task's page, **Open terminal on <machine>** (shown when the task's machine offers a terminal) opens the shell in that task's workspace instead, to take over a stuck headless task; see *Opening in a task's folder* below.

Off by default. Two ways to turn it on for a machine:

- **In the app or web client:** Settings → Machines → the machine → **Remote terminal** switch. Turning it on asks for a fresh 2FA code (the Worker checks it; no 2FA bound, no switch). The Worker hands the change to the primary, which saves `terminal.hosts.<machine> = true` in `settings.json`; every machine reads that file, and the one named starts offering its terminal within about a minute, **no restart**. Turning it off needs no code: the Worker drops the machine's offer and open shells at once, and the machine stops at its next read of the file.
- **On the machine** (as before), in its `config.local.toml`, then restart it (`brew services restart noop`, or your own service manager; see docs/deploy.md):

```toml
[terminal]
enabled = true
# shell = "/bin/zsh"   # default: $SHELL
```

A machine that must never offer a shell, whatever the app says, sets `enabled = false` in its own `config.local.toml` (the shared `config.toml` default does not count as a veto). The app shows such a machine as off; one switched on in its own config shows as "On in this machine's config.local.toml" and can only be changed there.

macOS and Linux machines only for now (the pty comes from `Bun.spawn`'s `terminal` option). Windows machines log that and stay off.

## How it works (and how it differs from Paseo)

[getpaseo/paseo](https://github.com/getpaseo/paseo) puts a dumb relay between a client and a daemon behind a firewall: the daemon dials out to the relay, the client dials in, and the two run a Noise `NK` end-to-end handshake over it, because the relay is untrusted. The daemon then spawns the shell on a `node-pty` terminal and streams its bytes as binary frames (`packages/server/src/terminal/`, `packages/relay/`).

Noop already has a trusted relay: the owner's own Worker, where the owner signs in. So the Worker here is the authenticated pairing point instead of an end-to-end tunnel, and it does not store or read frames:

```
machine ──ws──► /api/term/host        always on, hibernating; idle costs nothing
owner   ──POST► /api/term/ticket      owner session + a fresh 2FA code → one-time ticket (60 s, one session, one machine)
owner   ──ws──► /api/term?ticket=     Worker tells the machine {"type":"open", id, cols, rows} and announces it in the chat
machine ──ws──► /api/term/pipe?id=    the machine starts the shell on a pty in $HOME; the Worker pairs the two sockets
```

## Opening in a task's folder

`POST /api/term/ticket` and the `{"type":"open"}` message to the machine take an optional target, either `task` (+ `repo`) or `cwd` (a task wins if both come). The Worker checks only the shape (task ids `[A-Za-z0-9._-]`, at most 64; `repo`/`cwd` at most 512 characters, no NUL or control characters; a malformed field is dropped, so the shell opens in Home) and announces the target in the chat line ("Terminal opened on <machine> · <task>"). It stores nothing and adds no polling; the task page asks `/api/term/hosts` once when it opens to know whether to show the button.

The machine decides what it means (`termCwd` in `src/term.ts`):

- **`task`**: `<workspace root>/<repo>-<task>` (the task's worktree; `workspaceRoot`/`workspaceName` in `src/workspaces.ts`). Without a `repo` the one folder `*-<task>` in the workspace root; two matches are ambiguous and fall back. If the worktree is gone, the repo's own checkout (`localCheckout`). Otherwise Home.
- **`cwd`**: `~` is expanded, then the real path (symlinks and `..` resolved) must be an existing directory inside Home, the workspace root, or a `[resources].work_dirs` entry. Anything else (outside those roots, a symlink pointing out, a missing folder) opens in Home, and the machine tells the page (`{"type":"cwd","dir":…,"fellBack":true}`), which shows it in the header.
- Only a **new** shell picks its folder. Coming back to a running shell (same `term` id) keeps its folder and repaints, whatever target the page sent.

A task's shell has its own persistent id (`noop.term.id.<machine>.<task>`), so it never replaces the machine's default Home shell. The 2FA, the 12 h grace, single-use tickets, and the 4-terminal / 8-shell limits are unchanged.

Binary frames are keystrokes (owner → machine) and shell output (machine → owner). Text frames are `{"type":"resize"}` one way and `{"type":"ready"|"cwd"|"exit"}` the other.

Code: Worker `cloud/src/term.ts` and `Hub.term()` in `cloud/src/index.ts`; machine `src/term.ts` (daemon side) and `src/term-holder.ts` (the process that holds the shells); client `app/term-client.ts` (socket + ticket), `app/term-screen.ts` (a small VT screen emulator), `app/term-keys.ts` (key → bytes), `TerminalPage` in `app/App.tsx`.

## Persistence, font, latency

- **Shells outlive the page.** The page names its shell with an id kept on the device (`noop.term.id.<machine>`). The machine keeps the shell running when the window closes or the connection drops, with the last 256 KiB of its output; opening the page again asks for the same id, and the machine repaints that output and resizes the shell to the new window (a full-screen program redraws itself). A shell is let go when it exits, on **End shell** (`{"type":"kill"}`), after 12 hours with nobody attached, or when the terminal is switched off. A second window for the same id takes the shell over. **Shells survive a restart of the daemon.** The ptys and their screens are held by a separate background process, the **Term Holder** (`noop term-holder`, a hidden subcommand; `src/term-holder.ts`), that the daemon starts detached (its own session) the first time a terminal is opened. The daemon talks to it over a Unix socket, `<NOOP_HOME>/run/term-holder.sock` (folder 0700, socket 0600; no network). The holder owns the shells, the 256 KiB output tail, the libghostty screen, the 8-shell cap and the 12 h unattended timer; the daemon keeps the Worker connections, the sign-in, the 8 ms / 48 KiB framing and the 30 min idle / 12 h window limits. So when the daemon restarts or its binary is replaced (`brew upgrade noop`, self-update), it only detaches: the new daemon finds the socket, and the page's next open with the same id gets its shell back, repainted from the screen snapshot, still running. A leftover socket file of a dead holder is replaced. The holder exits by itself when no shell is left and no daemon is connected.
  - **Switching the terminal off still ends everything:** the daemon tells the holder to destroy all shells and the holder exits at once. That also holds when the switch was turned off while no daemon was running: the next daemon start finds the holder and destroys its shells.
  - The holder is a separate long-running process: it keeps running the old binary until its shells are gone (the protocol is versioned; a holder of a different version is not replaced while it holds shells, the open fails with a message; switch the terminal off and on to replace it). Under systemd, run the daemon with `KillMode=process` or the unit's cgroup kill will take the holder down with the service; launchd (`brew services`) does not, the holder is in its own session. Shells do not survive a reboot or a crash of the holder itself.
  - The repaint is the exact screen from libghostty; if that module cannot load, it falls back to the raw tail of the output, where an escape sequence cut at the start of the tail, or an alternate-screen program that started earlier than 256 KiB ago, can paint wrongly until it redraws.
- **Offline reminders (OSC).** `src/term-osc.ts` reads the shell's output stream inside the Term Holder (no libghostty needed) and sends the daemon a `notice` control message for `OSC 7501 ; state=<working|blocked|done|error|idle>:app=…:message=…`, `OSC 9 ; <text>` (the `9;4;…` progress bar is ignored) and `OSC 777 ; notify ; <title> ; <body>`, ended by BEL or ST, even when split across chunks (an unterminated sequence is dropped after 4 KiB). When nobody is attached, a 7501 *change* to `blocked`/`done`/`error` and any OSC 9/777 become one ordinary notice (chat timeline + phone push, `kind: "notice"`, with the machine name). While a window is attached nothing is sent; a repeated state is not repeated; each shell sends at most one reminder per 30 s. Text is stripped of control characters and cut at 200 characters. `<`, `>` and `@` are also removed, because the text comes from whatever the shell prints and goes on to Slack/Discord, where they would mention people. A holder that is still running from before this version does not send reminders until its shells are gone (or the terminal is switched off and on). It is event-driven: no timers, and no change to the Worker or the client protocol.
- **Font:** A− / A+ and a font-family box on the terminal page (9–28 px; empty family = the system monospace font), saved on the device. The page measures a cell as 0.6 × the size wide, which fits most monospace fonts.
- **Latency:** like Paseo's coalescer, the machine sends the first bytes after a quiet moment at once and batches only a burst (8 ms), and the page redraws at once for an echoed key and at most every 16 ms during a burst. Distance to the Worker is not changed by any of this.

## Security

- **Only an owner session can open a terminal.** The machine key (`HUB_TOKEN`, held by every machine), guest tokens and MCP-scope sessions get 403, so one stolen worker cannot walk into the others.
- **The authenticator is asked once per 12 hours per login.** A correct code opens terminals for the same login without another code for `TERM_GRACE_MS` (12 h, `cloud/src/term.ts`); a different login, an expired grace, or `noop revoke-sessions` asks again, and a code typed meanwhile is checked and renews the grace. Each code still works once, and wrong codes count toward the sign-in's daily lockout and raise an alert, so a stolen session token alone is not a shell until its owner has just proved the code. Switching a machine's terminal on always asks. With no 2FA bound there is no terminal (`noop 2fa setup` first).
- **Every open is announced in the chat** with the device, so a hijacked session shows up.
- Tickets live in the Worker's memory only, are single-use and bound to the session that asked.
- A session can be answered only by the machine the owner picked, and only once. Any holder of the machine key can still *claim a machine's name* on `/api/term/host` and receive that machine's terminals (names are not proof, the key is shared); a re-registration over a live socket is announced in the chat. A stolen machine key is the fleet's root-of-trust problem, as everywhere else.
- Switching a machine on from the app asks for the authenticator, is announced in the chat, and is journalled by the primary (`settings: terminal <machine> on`). It does weaken "each machine opts in on its own": a session that has passed the 2FA code can now turn a shell on for any machine, not only the one in front of you; a machine can still veto it locally. Anyone who can write the hub's `settings.json` (the data repo, i.e. a holder of the machine key) can also flag a machine on, but still cannot open a terminal without an owner session and a code. The shell's environment drops `NOOP_*` and `HUB_*` variables.
- At most 4 attached terminals at once and 8 shells per machine. A window detaches after 30 minutes without input or 12 hours; closing it does not end the shell (see Persistence). Frames over 64 KiB close the session; the owner may only send `resize` and `kill` as text.

## Free-plan budget

Nothing is stored. An idle machine socket is answered by the Worker's automatic `ping`/`pong` without waking the object. While a terminal is open, each incoming frame bills as 1/20 request; the machine batches output for 12 ms (up to 48 KiB a frame), so a busy shell is a few dozen frames a second at most, and a quiet one sends nothing. Over the daily budget (`shed`) new terminals are refused. Steady state adds one hibernating socket per opted-in machine and no timers.

## What was checked for real

- Worker on a real `workerd` (`wrangler dev`), the machine side with a real pty, an owner client over real WebSockets (`test/real/term-e2e.ts`): 2FA bound, owner sign-in, ticket, binary keystrokes and output round trip, Home as cwd, `NOOP_*`/`HUB_*` stripped from the shell, resize reaching the pty, owner text other than a resize closing the session, tickets and 2FA codes single-use, the machine key refused for tickets, shell exit closing the socket.
- The app's terminal page under `nsh test` 0.11 with `network: "live"` against that Worker (`test/real/README.md`): NSH's own `WebSocket` receives the shell's binary frames as `ArrayBuffer` and the page shows the output typed through its input line. A stubbed page test (`App.test.tsx`) covers the 2FA prompt and a refused ticket in CI.

Persistence and the grace period are covered by `test/term-host.test.ts` (a real pty in a real detached holder process: detach, reattach with the same pid and a repaint, resize on resume, kill, release after the detach time, a daemon restart that keeps the shell and its screen, destroy on switch-off, a stale socket file) and `test/term-hub.test.ts` (grace per login, expiry, term id passed through). The grace period, the persistent shells and the page's auto-open were not run on a deployed Worker or in a real window; `app/App.test.tsx` was updated for the page's auto-open but could not be run here (no `nsh`).

Not checked: a deployment on Cloudflare itself, the web build in a browser, and a native window on a device.
