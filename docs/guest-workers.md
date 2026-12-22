# Guest workers (shared / public machines)

A guest worker is a low-trust Noop worker for machines you share with other people, such as a Windows test box several
people's accounts log into. It is built so that the machine can neither read your fleet's memory nor be used to attack
your Noop deployment.

| | regular worker | guest worker |
|---|---|---|
| credential | shared machine key (`HUB_TOKEN`) | its own token, revocable per guest |
| hub files (memory, policies, journal, decisions, tasks) | full mirror, read/write | none |
| chat, settings, export/import, sign-in admin | yes | no |
| tasks | anything routed to it | only tasks explicitly assigned to that guest |
| results | applied by the fleet | stored as untrusted; the primary reviews them |
| GitHub / model credentials | the fleet's | none of ours; the machine's own model login |

## Set up
1. On the primary (or any trusted machine): `noop guest invite "shared-win-1"` prints a one-time join code valid for
   10 minutes, with the commands to run on the guest machine.
2. On the shared machine, in the account that will run it: install the Noop daemon binary (build it with
   `bash scripts/build-daemon.sh`, copy the binary for this OS/arch to `~/.local/bin/noop` and `chmod +x`; see
   [deploy.md](deploy.md), part 2, "访客机器（guest）"; there is no installer script and no source checkout is needed),
   then join as the guest, with no owner login and no machine key: `noop guest join <url> <code>`.
   To update a guest, replace the binary and run `noop guest install` again to restart its service.

   `noop guest install` starts the guest as a per-account background service (systemd user unit, launchd agent, or
   a hidden process from the account's Run key on Windows; no admin rights), `noop guest uninstall` removes it, and
   `noop guest run` runs it in the foreground instead. Install and log in to `claude` (or
   `codex`, `opencode auth login`, `devin auth login` or `agy login`) in that account first: the guest runs tasks with
   the machine's own login. It uses the first one installed (in the order claude, codex, opencode, devin, agy); if
   that one is not signed in, pin the signed-in one with `noop guest install --cli agy` (or `claude`, `codex`,
   `opencode`, `devin`). Antigravity (`agy`) runs as a `noop-guest` custom agent that Noop writes into the clone for
   the task: it has file tools only (no shell, web search, fetch or MCP), and its PreToolUse hook refuses paths outside
   the clone and writes to agent config. The repository's own `.agents/` and other agent config are moved aside first.
3. An idle guest asks for work every 5 minutes (`GUEST_IDLE_MS`), so an assigned task can wait up to that long to
   start. A revoked guest stops for good instead of retrying.
   The token lives in `NOOP_GUEST_HOME` (default `~/.noop-guest`). Each person/OS account on a shared machine uses its
   own home, so their guests never see each other's tasks or tokens.

## Use
- `noop guest assign G-xxxx T-1234 "Run the Windows install test" -b "steps…" --repo https://github.com/o/r`
  queues a self-contained task for that guest. Write the body for the guest: it gets nothing else (no memory, no
  owner profile, no other tasks).
- `noop guest results [--ack]` shows finished results (text and `git diff`), marked UNTRUSTED. Review before using any
  patch; nothing is merged or applied automatically.
- `noop guest list` · `noop guest revoke G-xxxx` (immediate; its queued tasks are dropped).

## Limits
Results are capped at 256 KB, tasks at 32 KB, 20 queued tasks per guest; a claimed task with no result returns to the
queue after 6 hours. Anyone with access to the guest's home folder can act as that guest, which only lets them take
the tasks assigned to it and send back results that are reviewed anyway.

## Safety on the guest machine
The cloned repository is untrusted. The agent runs without the repo's project settings, hooks or MCP servers (Claude:
`--setting-sources user --strict-mcp-config`, no Bash/WebFetch/WebSearch; Codex: `workspace-write` sandbox with network
off; OpenCode: `OPENCODE_DISABLE_PROJECT_CONFIG=1` and every tool denied but reading and editing files; Devin: the
clone's agent config entries (`.devin/`, `.windsurf/`, `.claude/`, `.agents/`, `.mcp.json`, …), which Devin loads and
runs in any folder, are moved out for the run and back before the diff, and a PreToolUse hook allows only reading,
searching and editing files inside the clone, never an agent config file), so a hostile repo can't execute commands or reach other machines. Only `https://` repos are cloned. Result text
and patches have terminal control characters stripped before they're stored or printed on the primary.
