# This fork

`jinzhongjia/noop` is a long-lived fork of [huacnlee/noop](https://github.com/huacnlee/noop). It follows upstream and
adds features upstream does not take. This file is the fork's own: upstream has no copy, so it never conflicts.

## How it is maintained

- **`main` is the release channel.** Machines installed from this fork self-update from its `origin/main`
  (`src/setup.ts` `selfUpdate`: fetch, test, hard reset), so whatever lands on `main` reaches every machine. Keep it
  releasable: changes arrive through pull requests only.
- **Features** go on `feat/*` branches and merge into `main` by pull request after `bunx tsc --noEmit`, `bun test`
  and `bash test/e2e.sh`. A change upstream could take goes to upstream as its own pull request, branched from
  `upstream/main`; once upstream merges it, the next sync brings it back and the fork's difference shrinks.
- **Upstream sync**, weekly: `.github/workflows/sync-upstream.yml` runs `scripts/sync-upstream.sh`. That merges
  `upstream/main` into a `sync/upstream-<sha>` branch and opens a pull request into `main`, or an issue listing the
  conflicting files. Run the script by hand in a clean checkout when the issue asks for it (upstream changed
  `.github/workflows`, which the Actions token may not push) or to sync right away. Sync by merge, never rebase:
  machines track `main`. `git config rerere.enabled true` replays conflict resolutions already made once.
- **Keeping conflicts small:** put fork features in their own files and hook them into upstream files in as few
  lines as possible; do not reformat upstream code; prefer a config switch to a changed default. Record each change
  to an upstream file below, so a conflict names its reason.
- The Cloudflare free-plan budget in `AGENTS.md` binds this fork too.

## What differs from upstream

### Features

- OpenCode v2, Devin CLI and Antigravity CLI (`agy`) as agent CLIs, after Claude and Codex: tasks, MCP, guests,
  medic, router and judge, `noop learn`, sign-in links, several accounts and gateways, account pins (PR #1).

### Distribution (where the fork points away from upstream)

| File | Change |
|---|---|
| `install.sh`, `install.ps1` | clone this fork (`NOOP_REPO` overrides); usage lines use raw.githubusercontent.com |
| `src/guest.ts` (`SITE`), `test/guests.test.ts` | guest install lines fetch this fork's installers |
| `nsh.json` | no `updater`: builds of this fork must not install upstream's releases over themselves |
| `scripts/prepare-client-release.py` and its test | accept an `nsh.json` without `updater` |
| `AGENTS.md` | a note at the top pointing here |
| `.github/workflows/sync-upstream.yml`, `scripts/sync-upstream.sh` | fork-only |

### Still upstream's (to change once the fork publishes its own releases)

- `src/webclient.ts` `LATEST`: the web client machines and the Worker serve is downloaded from upstream's latest
  release, so app changes of this fork do not reach the web client yet.
- `cloud/src/index.ts` `/api/updates/direct/*` and `install-client.sh` / `install-client.ps1`: upstream's releases.
- Usage statistics go to upstream's NsMetry (`src/telemetry.ts`, `cloud/src/telemetry.ts`, `app/analytics.ts`);
  README "Usage statistics" lists the switches that turn them off.
- Links and marks (`app/app-menu.ts` homepage and issues, Slack and Discord marks, `src/core.ts` signature).

### Never this fork's

App Store, Mac App Store and Microsoft Store identities (`dev.huacnlee.noop`, team `6K2XXVCSDD`, `nsh.json`
`store`/`windows`) and the release signing keys are upstream's accounts. The store release sections of `AGENTS.md`
do not apply here: this fork ships direct downloads only.

## Next steps

1. Gather the distribution URLs above into one module (worth offering upstream: then the fork changes one file).
2. Publish this fork's releases from `release.yml` with its own updater key pair and manifest URL, then point
   `src/webclient.ts`, the Worker's update redirect, `install-client.*` and `nsh.json` `updater` at them.
