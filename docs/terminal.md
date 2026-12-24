# Remote terminal

Open a shell in a machine's Home folder (the primary or any worker) from the web client or the app: **Settings → Machines → the machine → Open terminal**. No workspace is involved; you land in `$HOME` and work from there.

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

Binary frames are keystrokes (owner → machine) and shell output (machine → owner). Text frames are `{"type":"resize"}` one way and `{"type":"ready"|"exit"}` the other.

Code: Worker `cloud/src/term.ts` and `Hub.term()` in `cloud/src/index.ts`; machine `src/term.ts`; client `app/term-client.ts` (socket + ticket), `app/term-screen.ts` (a small VT screen emulator), `app/term-keys.ts` (key → bytes), `TerminalPage` in `app/App.tsx`.

## Security

- **Only an owner session can open a terminal.** The machine key (`HUB_TOKEN`, held by every machine), guest tokens and MCP-scope sessions get 403, so one stolen worker cannot walk into the others.
- **The authenticator is asked every time**, each code works once, and wrong codes count toward the sign-in's daily lockout and raise an alert, so a stolen session token alone is not a shell. With no 2FA bound there is no terminal (`noop 2fa setup` first).
- **Every open is announced in the chat** with the device, so a hijacked session shows up.
- Tickets live in the Worker's memory only, are single-use and bound to the session that asked.
- A session can be answered only by the machine the owner picked, and only once. Any holder of the machine key can still *claim a machine's name* on `/api/term/host` and receive that machine's terminals (names are not proof, the key is shared); a re-registration over a live socket is announced in the chat. A stolen machine key is the fleet's root-of-trust problem, as everywhere else.
- Switching a machine on from the app asks for the authenticator, is announced in the chat, and is journalled by the primary (`settings: terminal <machine> on`). It does weaken "each machine opts in on its own": a session that has passed the 2FA code can now turn a shell on for any machine, not only the one in front of you; a machine can still veto it locally. Anyone who can write the hub's `settings.json` (the data repo, i.e. a holder of the machine key) can also flag a machine on, but still cannot open a terminal without an owner session and a code. The shell's environment drops `NOOP_*` and `HUB_*` variables.
- At most 4 terminals at once; a session ends after 30 minutes without input or 12 hours; closing either end kills the shell (SIGHUP, then SIGKILL after 2 s). Frames over 64 KiB close the session; the owner may only send resizes as text.

## Free-plan budget

Nothing is stored. An idle machine socket is answered by the Worker's automatic `ping`/`pong` without waking the object. While a terminal is open, each incoming frame bills as 1/20 request; the machine batches output for 12 ms (up to 48 KiB a frame), so a busy shell is a few dozen frames a second at most, and a quiet one sends nothing. Over the daily budget (`shed`) new terminals are refused. Steady state adds one hibernating socket per opted-in machine and no timers.

## What was checked for real

- Worker on a real `workerd` (`wrangler dev`), the machine side with a real pty, an owner client over real WebSockets (`test/real/term-e2e.ts`): 2FA bound, owner sign-in, ticket, binary keystrokes and output round trip, Home as cwd, `NOOP_*`/`HUB_*` stripped from the shell, resize reaching the pty, owner text other than a resize closing the session, tickets and 2FA codes single-use, the machine key refused for tickets, shell exit closing the socket.
- The app's terminal page under `nsh test` 0.11 with `network: "live"` against that Worker (`test/real/README.md`): NSH's own `WebSocket` receives the shell's binary frames as `ArrayBuffer` and the page shows the output typed through its input line. A stubbed page test (`App.test.tsx`) covers the 2FA prompt and a refused ticket in CI.

Not checked: a deployment on Cloudflare itself, the web build in a browser, and a native window on a device.
