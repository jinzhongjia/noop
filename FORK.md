# This fork

`jinzhongjia/noop` started as a fork of [huacnlee/noop](https://github.com/huacnlee/noop) and is developed on its own:
it does not merge upstream. An upstream change is taken by hand, one at a time, only when wanted.

## How it is maintained

- **`main` is the release channel.** Run `mise run check`, `mise run test` and `mise run test:e2e` before every push.
  Machines do not self-update: update one by replacing its binary and running `noop restart`.
- **Deploying** is three independent parts, written out in [docs/deploy.md](docs/deploy.md): the standalone Worker
  with its web client (`mise run deploy:worker`, secrets with
  `wrangler secret put`), the daemon (a single binary built with `mise run build:daemon`), and the native clients
  (`mise run build:macos`). There are no installer scripts, no Deploy to Cloudflare template and no project website.
- **Releases:** pushing a `v*` tag runs `.github/workflows/release.yml`, which tests, builds and publishes the daemon
  binaries for every platform, the macOS DMG (both ad-hoc signed, not notarized) and the Android APK (signed with
  the fork's release keystore, kept in secrets) to this fork's GitHub Releases.
- The Worker's IP allow-list (`HUB_ALLOW_IPS`) is set only with `wrangler secret put HUB_ALLOW_IPS` and a redeploy;
  it is read-only in the apps. The Worker generates and stores its own VAPID keys when the `HUB_VAPID_*` secrets are
  unset.
- The Cloudflare free-plan budget in `AGENTS.md` still applies.

## What differs from upstream

- OpenCode v2, Devin CLI and Antigravity CLI (`agy`) as agent CLIs, after Claude and Codex: tasks, MCP, guests,
  router and judge, `noop learn`, sign-in links, several accounts and gateways, account pins.
- Split into independent parts. The Worker is standalone: it serves the web client built from this repository
  (`mise run build:web`) and its own deployment, deployed only with `wrangler deploy`; nothing is downloaded from a
  release. **No machine deploys the Worker**: not on `noop init`, not from the CLI or the apps. The daemon is a single
  compiled binary (`src/self.ts`, `src/version.ts`, the `build:daemon` task in `mise.toml`) containing its runtime, templates and
  hidden subcommands; target machines need no source checkout or Bun.
- **Removed:** the old Worker deploy command, `noop cloud` (its `deploy` subcommand used to build and deploy the
  Worker), daemon self-update
  (`src/setup.ts` `selfUpdate`), the medic repair (`src/medic.ts`), the fleet "update every machine" action, and the
  `allow_ips` / `/api/fleet/update` paths. Guest invites print commands to run after installing the daemon binary,
  not a piped installer.
- The primary's local API listens on `127.0.0.1` by default and serves no web client.
- **Noop registers no service.** `noop install`, `start`, `stop`, `restart`, `uninstall` and `noop guest install` /
  `uninstall` are gone, with the launchd / systemd / Task Scheduler definitions they wrote. The daemon is `noop run`
  (SIGTERM drains running tasks); starting it at login and keeping it alive is the package's job, such as the tap's
  `brew services start noop`.
- App builds have no `updater` (`nsh.json`), and the Worker has no `/api/updates/*` redirect: clients are rebuilt,
  not updated in place.
- Removed upstream files: the shell/PowerShell/client installer scripts, `deploy/cloudflare`, `website/`,
  upstream's `release.yml` (replaced by this fork's own), `website.yml`.

## Still tied to upstream

- **Usage statistics** go to upstream's NsMetry (`src/telemetry.ts`, `cloud/src/telemetry.ts`, `app/analytics.ts`);
  README "Usage statistics" lists the switches that turn them off.
- **Links and marks**: `app/app-menu.ts` homepage and issues, the Slack and Discord marks, the `src/core.ts`
  signature, `nsh.json` store and Linux metadata.
- **Store identities**: App Store, Mac App Store and Microsoft Store (`dev.huacnlee.noop`, team `6K2XXVCSDD`,
  `nsh.json` `store` / `windows`) are upstream's accounts. Their release scripts were removed from this fork.
