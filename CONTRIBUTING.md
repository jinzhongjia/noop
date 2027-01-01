# Contributing to Noop

Technical reference for people and AI agents working on this codebase.

## Third-party pull requests

Noop accepts third-party pull requests only for:

- Bug fixes.
- Security fixes.
- Performance optimizations.

Noop was not intended to accept third-party pull requests that shape the product. Changes to product design, scheduling behavior, workflows, or product details are not accepted. New features and other changes outside the three categories above will be declined.

Keep fixes focused on the existing behavior. A bug fix, security fix, or performance optimization must not bundle unrelated product or workflow changes.

## Principles

- Single owner. Noop serves one person (the CEO); there is no multi-tenant or shared service. Each user deploys their own Cloudflare Worker.
- No personal data or secrets in this repository. Templates are generic.
- Everything is Bun + TypeScript. The client is written with NSH.
- The owner only sees results and decisions. Never surface raw errors, internal routine failures or test data.

## Docs

- [docs/architecture.md](docs/architecture.md) — how Noop works: sync, Worker API, code layout, agents and safety.

## Development

```bash
bun install
bun test                 # unit + sync tests
mise run test:e2e        # offline end to end (fake CLI, HUB_SYNC_FAKE store)
bunx tsc --noEmit
```

Worker:

```bash
cd cloud && bunx wrangler dev --port 8799 --var HUB_TOKEN:test
bun cloud/test/run.ts http://127.0.0.1:8799      # file sync harness (see cloud/test)
```

The app is built with NSH v0.12.0 (the version CI's `nsh test` pins): `mise install` installs it, with the rest of the toolchain pinned in `mise.toml` (see [docs/deploy.md](docs/deploy.md)). The client's `nsh.json` is at the repository root, beside `package.json`, and names its entry (`"entry": "app/App.tsx"`): run `nsh run` and `nsh test` from the root. Build the web client with `mise run build:web`. `app/dist` is not in git: `wrangler dev` and `wrangler deploy` need that build first.

Daemon binary:

```bash
mise run build:daemon
./dist/daemon/noop-$(uname -s | tr A-Z a-z)-$(uname -m | sed 's/x86_64/x64/') --version
```

The task builds all five platforms (`dist/daemon/noop-<os>-<arch>`); `NOOP_BINARY=dist/daemon/noop-linux-x64 bun test` runs the optional compiled-binary smoke test.

## Deploying

Deploying the standalone Worker (with its web client), installing the daemon binary and building the native clients
are three independent steps, written out in [docs/deploy.md](docs/deploy.md). There is no installer script. Pushing a `v*` tag
makes `.github/workflows/release.yml` publish the daemon binaries and the Linux, Windows and Android clients to GitHub Releases; the macOS DMG is built on a Mac and uploaded with `mise run release:macos <tag>`. No machine deploys the Worker; update the Worker with `mise run deploy:worker`, and update the daemon by replacing the binary (or `brew upgrade noop`) and restarting `noop run` / `brew services restart noop`.

Do not run tests against a production Worker or a live `DATA` directory.
