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
bash test/e2e.sh         # offline end to end (fake CLI, HUB_SYNC_FAKE store)
bunx tsc --noEmit
```

Worker:

```bash
cd cloud && bunx wrangler dev --port 8799 --var HUB_TOKEN:test
bun cloud/test/run.ts http://127.0.0.1:8799      # file sync harness (see cloud/test)
```

The app is built with NSH v0.10.0 (the version CI's `nsh test` pins): install it from its GitHub release as [docs/deploy.md](docs/deploy.md) shows. The client's `nsh.json` is at the repository root, beside `package.json`, and names its entry (`"entry": "app/App.tsx"`; this needs an NSH nightly with `nsh.json` `entry`): run `nsh run` and `nsh test` from the root. Run `app/build-web.sh` (from any directory). `app/dist` is not in git: `wrangler dev` needs that build first (`noop cloud deploy` runs it before every deploy).

## Deploying

Deploying the Worker (with its web client), installing machines and building the native clients are three separate
steps, written out in [docs/deploy.md](docs/deploy.md). There is no installer script and no release CI.

Do not run tests against a production Worker or a live `DATA` directory.
