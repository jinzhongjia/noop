# This fork

`jinzhongjia/noop` started as a fork of [huacnlee/noop](https://github.com/huacnlee/noop) and is developed on its own:
it does not merge upstream. An upstream change is taken by hand, one at a time, only when wanted.

## How it is maintained

- **`main` is the release channel.** Machines installed from this repository self-update from its `origin/main`
  (`src/setup.ts` `selfUpdate`: fetch, test, hard reset), so whatever lands on `main` reaches every machine. Run
  `bunx tsc --noEmit`, `bun test` and `bash test/e2e.sh` before every push.
- **Deploying** is three separate steps, written out in [docs/deploy.md](docs/deploy.md): the Worker with its web
  client (`noop cloud deploy`), the daemon (from source), the native clients (`nsh package`). There are no installer
  scripts, no Deploy to Cloudflare template, no project website and no release CI.
- The Cloudflare free-plan budget in `AGENTS.md` still applies.

## What differs from upstream

- OpenCode v2, Devin CLI and Antigravity CLI (`agy`) as agent CLIs, after Claude and Codex: tasks, MCP, guests,
  medic, router and judge, `noop learn`, sign-in links, several accounts and gateways, account pins.
- The Worker serves the web client built from this repository (`noop cloud deploy` runs `app/build-web.sh`); nothing
  is downloaded from a release. Machines never deploy the Worker: not on self-update, not on the owner's "update every
  machine", not on `noop init --primary`.
- The primary's local API listens on `127.0.0.1` by default and serves no web client.
- App builds have no `updater` (`nsh.json`), and the Worker has no `/api/updates/*` redirect: clients are rebuilt,
  not updated in place.
- Removed: `install.sh`, `install.ps1`, `install-client.*`, `deploy/cloudflare`, `website/`, `release.yml`,
  `website.yml`. Guest invites print commands to run after a source install, not a piped installer.

## Still tied to upstream

- **Usage statistics** go to upstream's NsMetry (`src/telemetry.ts`, `cloud/src/telemetry.ts`, `app/analytics.ts`);
  README "Usage statistics" lists the switches that turn them off.
- **Links and marks**: `app/app-menu.ts` homepage and issues, the Slack and Discord marks, the `src/core.ts`
  signature, `nsh.json` store and Linux metadata.
- **Store identities and release scripts**: App Store, Mac App Store and Microsoft Store (`dev.huacnlee.noop`, team
  `6K2XXVCSDD`, `nsh.json` `store` / `windows`), `scripts/release-*-app-store.sh` and `scripts/prepare-client-release.py`
  are upstream's accounts and tooling; the store release sections of `AGENTS.md` do not apply here.
