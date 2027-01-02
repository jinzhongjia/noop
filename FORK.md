# This fork

`jinzhongjia/noop` started as a fork of [huacnlee/noop](https://github.com/huacnlee/noop) and is developed on its own:
it does not merge upstream. An upstream change is taken by hand, one at a time, only when wanted.

## How it is maintained

- **`main` is the release channel.** Run `mise run check`, `mise run test` and `mise run test:e2e` before every push.
  Machines do not self-update: update one by replacing its binary (or `brew upgrade noop`) and restarting it (`noop run`,
  or `brew services restart noop` when installed through Homebrew).
- **Deploying** is three independent parts, written out in [docs/deploy.md](docs/deploy.md): the standalone Worker
  with its web client (`mise run deploy:worker`, secrets with
  `wrangler secret put`), the daemon (a single binary built with `mise run build:daemon`), and the native clients
  (`mise run build:macos`). There are no installer scripts, no Deploy to Cloudflare template and no project website.
- **Releases:** pushing a `v*` tag runs `.github/workflows/release.yml`, which tests, builds and publishes the daemon
  binaries for every platform, the Linux and Windows clients and the Android APK (signed with the fork's release
  keystore, kept in secrets) to this fork's GitHub Releases. The macOS DMG is built on a Mac and added afterwards with
  `mise run release:macos <tag>`: hosted Mac runners were too often unavailable. Nothing is notarized.
- The Worker's IP allow-list (`HUB_ALLOW_IPS`) is set only with `wrangler secret put HUB_ALLOW_IPS` and a redeploy;
  it is read-only in the apps. The Worker generates and stores its own VAPID keys when the `HUB_VAPID_*` secrets are
  unset.
- The Cloudflare free-plan budget in `AGENTS.md` still applies.

## Upstream sync

Upstream commits are reviewed up to **`b4b0518`** (huacnlee/noop `main`, 2027-01-02), including the Pull Requests page
rewrite listed below (ported by hand; see “What differs”). The next review starts from `git log b4b0518..upstream/main`. Each taken commit is its own commit here whose body names the upstream hash
(`Ported from upstream huacnlee/noop@<hash>`).

From `5783df7..51b1a1b`, taken: `385e100`, `7c12221`, `c8cc933`, `b2eea3d`, `c63fbb8`, `975c646`, `cf0dfbb`,
`0bae03c`, `9751081`, `f0e1235`, `f5d1135`. Skipped: `a157e6b` (moves the server into `backend/`; this fork keeps
`src/`), the Slack / Discord changes (`94458ce`, `e1558c6`, `0b2c9a8`, `3e3fb8c`, `4b433fc`, `3250e55`, `149d560`,
`ac249fa`, `9f08283`, `51b1a1b`), self-update and medic (`c2d173b`, `b5e54d5`, removed here) and test-layout fixes for
`backend/` (`ce03d4b`, `fc2b4d2`).

From `51b1a1b..e58cbdf`, taken: `9c05dde`, `0835752`, `360c826`, `581422e`, `def4307`, `bc9c8de`, `a2720ea`, `e58cbdf`,
`0fab074`, `bc5ff1f`, and the lockfile of `8100bb2` (NSH 0.11.1, pinned in `mise.toml`). Skipped: `a157e6b`, `bcad5cd` (self-update),
`ffbec8f` (model name in the signature; the fork's signature differs). Earlier ports `#702`..`#718` are listed in git log.

From `e58cbdf..812a892`, taken: `976a18a`, `1ea8f1d`, `aa60ea0`, `52e51b8`, `1cb9628`, `812a892`. Skipped: `04fbfb4` (#735; the fork's
`onAccounts` already has `onlyUsable` and its router call uses it), `a32bde4` (#738, self-update).

From `812a892..3d28ae7`, taken: `c984ea3`, `f69b6d4`, `9b63a33`. Skipped: `790e537` (#740; the fork picks models with
`executionModel` and the settings fallback chains, and its signature differs), `d4a75a1` (App Store notes), and the
Pull Requests decision workspace `c06c08d` (#745) with its follow-ups `6342dd5`, `41eedd4`, `c9aa33f`, `5c86fe3`,
`c1cf50a`, `3d28ae7` (about 4,000 lines of new UI and merge actions, not wanted so far).

From `3d28ae7..29f0c26`, taken: `5b57514` (#754), `d37d144` (#751), `a6e9e8f` (#755), `29f0c26` (#756), `bd569fc` (#746), `a4f330f`
(#750, without the settings-row font change), `30dbfb4` (#752), `ec01629` (#748, without the quiet-hours row and its test).
**Ported later by hand** (the Pull Requests page rewrite, kept split across `app/prs/*`): `68bc771`..`921d871` (32
commits: per-project dropdown, three-tab detail, embedded task chat, instant merge/override state) with `3fd71ad`
(#747, theme-only parts left to the fork's own theme) and `a06d703` (#749, the separate PR page on phones/upright
iPads, wired into `app/chat/ChatShell.tsx`). The hand merge kept the fork's review fixes: merge dialog bound to the PR
number and head SHA it was opened for, Alt+2 focus guard, queued-op feedback (`opId` replay guard) and the single
in-flight snapshot upload in `src/cloud.ts`. Skipped: `53c0956`, `921d871` (App Store release notes).

From `29f0c26..7d42b4a`, taken: `2a601a7` (#780), `69b6fa0` (#788), `16c582a` (#770), `2ca0c67` (#777), `bc6b4f7` (#768). Already
here from #39: `205eba3` (#764), `5c11f24` (#759), `8e42ab8` (#761), `f49cae0`. Skipped: `03047dc` (#775, patches of the
removed self-update), `235bc17` (#772, Discord test), `449c0db` (#781, Windows Settings buttons; the fork's Settings window
has no such offset). **Ported with the Pull Requests page rewrite** (the form sheet is a small fork adaptation in
`app/ui/form-sheet.tsx`): `7d42b4a`, `9062a19`, `42bcbc1`, `ef4b54a`, `07930b2`, `88d5116`, `20fb78c`, `5c18f1e`,
`dec2640`, `0535b61`, `5891de8` (PR rows under replies), `82dc4e5`, `e3f707d`, `e1dd9bb`, `33a7f1d`, `0cd9558`,
`a022dd8`, and the merge-queue specs `9b7e3e5`, `58dc9a8`, `add7093` (through the merge-queue port). Store notes
`f49cae0` skipped.

From `7d42b4a..a44a769`, taken: `8b7e812` (#792), `f562463` (#794, without `medic.ts`), `c49d9c8` (#793), `28c123b` (#798),
`3a901c3` (#799), `3de6153` (#790, `noop pr review` with its record and label; new `review.ts`), `9c4bd82` (#796, `noop pr carry`),
`69f6970` (#795) and `a44a769` (#806) (PR-description parsing that `review.ts` shares with the PR list), `1607a88` (#791, scheduler
wait reasons and stray notes), `9603dfd` (#797, keyboard-only focus ring and reading-dialog `autoFocus={false}`), `3bd8b60` (#804,
Settings keeps edits until saved, adapted to split `app/settings/*` with read-only IP allow-list). In `prs.ts` the fork's own ledger parser got upstream's fixed-line reading, `apiSectionOf` /
`changesNothing`, `runBounded` and `compareCheckout`; `headChange` lives in `head-change.ts` (upstream keeps it in the merge queue).
Already here: `32d778d` (#802, the 120 s timeout). Skipped: `de47d6e` (#801, `install.sh` removed). **Not ported:**
`01ea2e3` (#803, gateway 403 failover; needs `classifyFor`, which the fork's multi-CLI support does not have).

From `a44a769..b73356a`, taken: `84679f1` (#805), `7fc07d6` (#811), `7d24d89` (#812), `9c8ce08` (#813), `efaf573` (#814), `b73356a` (#815),
and `7afd669` (#810) in part: `app/ui/glass.ts` (the composer, pills and Merge use tinted glass with no fill over it), the Button label ink and the
fixture-based `app/glass.test.tsx`. Left out of #810: the rest of the Pull Requests page edits at the time (now taken with the rewrite below, on the fork's own tokens), the `App.tsx` test ids
and the two App-level glass tests (the fork's `App.tsx` has no `id:composer-box`, `id:to-end` or `id:msg-pr-merge-*` hooks; its composer glass comes from `composerGlass` in `app/ui/tokens.ts`, which calls `clearComposerGlass`). Skipped: `fdd4332` (#808, store notes).
`8a3edf4` (#807, NSH 0.11.1 → 0.12.0) is taken: `nsh.json` (`minRuntime` 0.12.0, `nsh-extra` ^0.12), `nsh.lock`, `mise.toml` (nsh 0.12.0) and the two tests that typed into a covered composer. The fork's CI reads the NSH version from `mise.toml`, so upstream's workflow/action edits do not apply.

From `b73356a..fa8a4a9`, taken: `0c0b0c2` (#830), `fa8a4a9` (#832), `04fc7ec` (#828), `f02edd0` (#827, with `f5911bc` #823 inside it), `de32104` (#824, without the `e2e.sh` check: the fork has no such script), `1c917f8` (#819, with the fork's `session_body_len` kept), `8fb84ca` (#829, adapted to split `pr-ledger`/`pr-graphql`/`PrDialogs`; its PR-page override reason prompt is in the UI rewrite), `d6a7b00` (#821, hand-merged keeping async `scratchTree`, `holdsBusy` and `tasks/rejected`). Skipped: `0be0202` (#809; the fork's `classify` already counts "at capacity" as a transient overload, so `failureKind` must not call it a gateway error), store notes (`64c66cf`, `7763620`), `a184e12`. **Not ported, UI:** `110e507` (#825 Sponsor page + General settings), `082a8a5` (#822), `60d79f4` (#818), `5d66dad` (#817) (collide with the fork's `app/ui` restyle and fixtures); `29c6e4b` (#820, shortened filter labels) is in the PR UI rewrite.

From `fa8a4a9..b4b0518`, taken: `cb15ecd` (#839), `de2e9c6` (#841), `f80f821` (#837, with the sidebar wait of `b4b0518` #843), `1b14a35` (#833, Task ↔ PR links + Task starring; the PR Chat tab came with the PR page upgrade), `b7a15ab` (#836, Fleet Machines map page, hardware probe and away hosts, keeping fork's per-machine CLI switches, in-app login controls and remote terminal UI on `MachineDetail`). Skipped: release/installer (`aab5c96` #840, `69e913f` #834). Also taken: `f305bcf` (#838, in `app/chat/ChatShell.tsx`, its test in `app/demo.test.tsx` waits for the fork's "Keyboard shortcuts"), `8f2794d` (#842, flat buttons on Windows and Linux in `app/ui/glass.ts` without upstream's `sendGlass`, which the fork does not have, and without its `docs/DESIGN.md` line; Merge and More hover on `app/prs/PrActionBar.tsx`). **Not ported yet:** `9859402` (#835).

Upstream paths after `a157e6b` map back as `backend/src/` → `src/`, `backend/cloud/` → `cloud/`,
`backend/test/*.spec.ts` → `test/*.test.ts`, `App.tsx` and `src/state/` → `app/`, `src/ui/` → `app/ui/`;
`backend/test/e2e.sh` is the `test:e2e` task in `mise.toml`.

## What differs from upstream

- OpenCode v2, Devin CLI and Antigravity CLI (`agy`) as agent CLIs, after Claude and Codex: tasks, MCP, guests,
  router and judge, `noop learn`, sign-in links and logging in from the app, one own login per CLI per machine
  (including gateways), and a per-machine CLI switch.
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
- Interactive cards in messages (Generative UI, [docs/genui.md](docs/genui.md)): agents write OpenUI Lang, parsed by
  `@openuidev/lang-core` and drawn natively in the app; Slack, Discord and notifications get Markdown. `noop ui`.
- The primary's local API listens on `127.0.0.1` by default and serves no web client.
- **Noop registers no service.** `noop install`, `start`, `stop`, `restart`, `uninstall` and `noop guest install` /
  `uninstall` are gone, with the launchd / systemd / Task Scheduler definitions they wrote. The daemon is `noop run`
  (SIGTERM drains running tasks); starting it at login and keeping it alive is the package's job, such as the tap's
  `brew services start noop`.
- App builds have no `updater` (`nsh.json`), and the Worker has no `/api/updates/*` redirect: clients are rebuilt,
  not updated in place.
- Removed upstream files: the shell/PowerShell/client installer scripts, `deploy/cloudflare`, `website/`,
  upstream's `release.yml` (replaced by this fork's own), `website.yml`.

- **Pull Requests decision workspace** (upstream `c06c08d` #745 and its follow-ups `6342dd5`, `41eedd4`, `c9aa33f`,
  `5c86fe3`, `c1cf50a`, `3d28ae7`), ported on request: `src/prs.ts`, `app/prs/*`, `app/prs.ts`, the Settings → GitHub
  section and the Worker's `/api/prs/*` routes. Backend persistent `src/merge-queue.ts` (replacing `src/head-change.ts`),
  2-tier incremental GraphQL sync (`hydratePrDetail`, disk cache, rate-limit tracking, `syncPrReposWithConfig`), private
  owner-words review overrides (`fix_review` / `write_review`) and `cancel_merge` were ported in `541082a` (keeping fork
  repo/path validation, `opId` replay guard, collision-safe `compareCheckout` paths and budget-gated pushes). The
  `app/prs/*` UI rewrite was then ported by hand from upstream `68bc771`..`921d871` and the PR-page commits through
  `b4b0518` (`7d42b4a`, `9062a19`, `42bcbc1`, `ef4b54a`, `07930b2`, `88d5116`, `20fb78c`, `5c18f1e`, `dec2640`,
  `0535b61`, `5891de8`, `82dc4e5`, `e3f707d`, `e1dd9bb`, `33a7f1d`, `0cd9558`, `a022dd8`, `7afd669`, `29c6e4b`,
  `8fb84ca`, `1b14a35`), split into `app/prs/PrsPage.tsx`, `PrList.tsx`, `PrDetail.tsx`, `PrActionBar.tsx`,
  `PrDialogs.tsx`, `PrRows.tsx`, `merge.tsx` and `PrCommon.tsx`. It uses the fork's tokens, controls and glass helpers
  (`app/ui` gained a minimal `form-sheet.tsx`, `CloseButton`, `ThinkingDots`, `composerRow` / `composerField` and
  `sheetWash`), keeps the fork's 5 s PR snapshot load throttle, the merge dialog's PR + head SHA binding, Alt+2 focus
  guard, queued-op feedback (`opId`) and `src/cloud.ts`'s single in-flight snapshot upload. `app/chat/ChatShell.tsx`
  gained the `pr` route and iOS PR bar, `app/chat/Message.tsx` draws `PrRows` under replies, and the demo hub gained the
  new PR/discussion fixtures. **Not taken:** upstream's removal of the Channels section from the sidebar, its sidebar
  and Settings restyle, its theme palette change, the Settings command editor, and the answer-in-place/discussion
  backend of `9859402` (#835; only the small UI helpers it uses in the PR Chat tab are in `app/state/discuss.ts`). The
  fork keeps its own sidebar and Settings.

## Still tied to upstream

- **Usage statistics** are off by default and opt-in only: when explicitly enabled in the daemon, Worker or an app,
  they go to upstream's NsMetry (`src/telemetry.ts`, `cloud/src/telemetry.ts`, `app/analytics.ts`). README
  "Usage statistics" lists the opt-in switches.
- **Links and marks**: the app menu's homepage and issues links point to `jinzhongjia/noop`; the signature, default
  Discord keywords and user-agent name no longer advertise upstream. Slack and Discord marks are the services' own
  icons.
- **Store identities**: upstream's App Store, Mac App Store and Microsoft Store IDs, publisher/developer fields and
  store listing files were removed from this fork and its `nsh.json`; the fork's release scripts no longer publish to
  those stores. The bundle ID `dev.noop.app` and existing `~/.noop` data paths remain for compatibility.
