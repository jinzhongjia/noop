# Noop architecture

## Architecture

```
  native app (NSH: macOS / Windows / Linux / mobile) ── HTTPS ──┐
                                                                ▼
            Owner's Cloudflare Worker + Durable Object (SQLite)
            API · web client (static assets) · files + history · chat feed
            inbox · status · media · email OTP login · Web Push
                ▲                                  ▲
                │ outbound HTTPS                   │
       primary (macOS / Linux, always on)  workers (macOS, Linux, Windows)
       routines, triage, judge, agents      claim tasks when online
```

- Three independent parts, each deployed on its own ([deploy.md](deploy.md)): the standalone Worker on Cloudflare with its web client (built and deployed with `mise run deploy:worker`; no machine ever deploys the Worker), the daemon on machines (one self-contained binary built by `mise run build:daemon`, updated by replacing the binary and restarting it, e.g. `brew services restart noop`, never auto-updated), and the native clients (`nsh package app`).
- Machines never need inbound connections; they call the Worker. The primary's local API (`src/server.ts`, `:8787`) listens on `127.0.0.1` unless `[server] host` opens it, and serves no web client.
- Shared state is a set of files. Each machine keeps a local mirror (`DATA`) so agents read and write plain Markdown; `src/sync.ts` syncs it with the Worker (`cloud/src/files.ts`).
- Commits are compare-and-swap per path (`base_version`). A 409 means another host won; task claims rely on this, so exactly one host claims a task.
- Every file version is kept in `history` (90 days / 20k rows, latest per path always kept; past 500 MB only that latest version, and none for `reports/`) and can be reverted — this is how self-evolution edits are audited and undone.
- The primary mirrors chat events to the Worker and takes the owner's messages, settings and MCP writes as nudges over the hibernating `/api/host/stream` WebSocket, falling back to polling `/api/host/inbox` only while the socket is down (`src/cloud.ts`).
- Chat brain (`src/brain.ts`): every owner message that isn't a bare `D-0012 A` goes to a fast model following the configurable `fallbacks.chat` chain (pre-spawned warm Claude or Devin ACP processes, with one-shot replay fallback for other CLIs) that runs a short agent loop over Noop's tools (`cloud/src/tools.ts`, shared with the MCP server): answer, look up, create/amend/cancel/reprioritise/reassign tasks, answer decisions, remember, edit or delete memories. The owner's model login stays on the primary; only the message and the reply cross the Worker. Latency per message: `~/.noop/brain.jsonl`.

## Layout

| Path | What |
|---|---|
| `src/cli.ts` | CLI entry and the daemon loop (`pull → routines → replies → judge → run tasks → push`) |
| `src/core.ts` | config, local paths (`HOME_DIR`), tasks, claims, journal, `locked()` |
| `src/sync.ts` | file sync with the Worker (CAS commit, pull, merge of append-only files) |
| `src/integrity.ts` | torn-write protection: spots zero-filled files, durable writes, restores memory files, daily memory snapshots |
| `src/runner.ts` | prompt building and running Claude Code / Codex / OpenCode (v2) / Devin / Antigravity |
| `src/acp-run.ts` | Devin and Antigravity over ACP as JSON lines: MCP servers, permission requests checked against the gates |
| `src/chat-devin.ts` | the chat brain's persistent Devin ACP conversation: warm process, no-tools run config, first-turn system prompt |
| `src/devin-config.ts`, `src/devin-gate.ts` | a Devin run's private config and its PreToolUse hook (gates, guest, no tools) |
| `src/agy-output.ts`, `src/gate-match.ts` | Antigravity stream-json parsing and deny rules; gate rules as regexes |
| `src/decisions.ts`, `src/autonomy.ts` | the judge, proposals, graduated autonomy |
| `src/gates.ts`, `src/github.ts` | hard gates, GitHub quota etiquette |
| `src/accounts.ts` | one own login per CLI per machine, quota cooldown, login from the app / Slack / Discord, identity |
| `src/resources.ts` | resource governor and disk cleanup |
| `src/presence.ts` | macOS: whether the owner used this Mac in the last ten minutes; the governor then starts fewer agents (`[resources] owner_parallel`, `owner_max_load`, `owner_hold`), and heartbeats carry it as `stats.ownerActive` |
| `src/priority.ts` | macOS: agents on all cores where `[host] unattended = true` in `config.local.toml`, else Background like the daemon |
| `src/notify.ts`, `src/server.ts`, `src/cloud.ts` | events, local API (127.0.0.1 by default), Worker bridge |
| `src/sessions.ts` | learning the owner from local Claude/Codex/OpenCode/Devin/Antigravity history (redacted, never uploaded raw) |
| `src/setup.ts` | init, join (service management is left to the package that installed the binary, e.g. Homebrew) |
| `src/self.ts`, `src/version.ts`, `mise.toml` `build:daemon` | single-binary dispatch, version/build identity, daemon build task (`dist/daemon/noop-<os>-<arch>`) |
| `cloud/` | the Worker: `index.ts` (routes, auth, feed), `files.ts`, `smtp.ts`, `push.ts` |
| `app/` | the NSH client: `nsh package app` builds the native apps, `mise run build:web` the web package the Worker serves (`app/dist/web/noop`) |
| `app/genui/`, `src/genui.ts` | interactive cards in messages (OpenUI Lang via `@openuidev/lang-core`, drawn natively; Markdown elsewhere): see [genui.md](genui.md) |
| `app/machines/`, `app/state/machines.ts`, `app/ui/machine-art.tsx` | the Machines page: a map of the hub, the machines and the agents at each. People share pictures of the map, so it never shows a task title, an address or an account; those belong in the lists under it |
| `src/hardware.ts` | what a machine is (model, processor, kind of case), read once and sent with its heartbeat |
| `templates/` | default config, agents, policies and memory seeded into a new install |

Machine-local files live in `HOME_DIR` (`$NOOP_HOME`, else `~/.noop`, falling back to an existing `~/.agent-hub`): `noop.toml` (Worker URL + machine token), `sync.json`, `sync-base/` (last synced content of each file), `memory-snapshots/<day>/` (one copy of the memory files per day, newest 14 kept, never synced), `data/` (the mirror), `accounts/state.json` (login state, cooldowns, handled login requests), logs.

On each tick a machine writes a heartbeat to `data/fleet/hosts/<host>.json` with its capabilities, running activity, AI accounts and the model lists its installed CLIs expose. Model lists are discovered locally only (cached in `HOME_DIR/run/models.json`), refreshed about every 30 minutes with at most one CLI per ~8-minute check and on CLI binary changes or manual refresh; the list rides the existing heartbeat/status push and is pushed only when it changes, with no extra Worker requests or polling.

## Worker API

Auth: the machine token (hosts) or an owner session from email login (clients). A joined machine's token lives as long as the login session that minted it; it cannot export or import tables, revoke sessions or bind 2FA (root key `HUB_TOKEN` only), but still reads shared secret values for the daemon. `?token=` is accepted only for WebSocket upgrade URLs (`/api/stream`, `/api/host/stream`, `/api/term*`) and `GET /media/*`.

| Route | Who | Purpose |
|---|---|---|
| `POST /api/auth/start`, `/verify`, `/logout` | public / session | email one-time code login |
| `GET /api/feed`, `WS /api/stream`, `POST /api/messages` | session | chat timeline |
| `GET /api/status`, `GET/PUT /api/settings` | session | dashboard, UI-adjustable settings |
| `POST /api/media`, `GET /media/<id>` | both | screenshots and recordings |
| `/api/push/*` | session | Web Push subscribe / test / answer from a notification |
| `/api/files/changes`, `/commit` | machine | file sync |
| `/api/files/history`, `/revert` | session | audit and undo |
| `POST /api/events`, `PUT /api/host/state`, `GET /api/host/inbox` | machine | primary bridge |
| `POST /api/host/join` | session | a new machine gets its token |

## Agents and safety

- The lead agent owns every task and decides how much process it needs; other roles are spawned as parallel sub-agents.
- Hard gates (`src/gates.ts`) are enforced through Claude Code's `--disallowedTools`, not model judgment: merge, approve, release, publish, force-push, pushing to main, repo/secret admin, GitHub REST loops. Running one requires an owner decision, which unlocks the approvable gates (merge, approve, release, publish, push) for that task only; repo deletion, secrets, `rm -rf /` or `~` and `[gates] extra` stay blocked.
- Anything posted outside Noop carries the agent's signature.
- Failures are retried; the owner is told only about failures of work they asked for, in one plain sentence.
