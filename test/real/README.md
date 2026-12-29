# Real remote-terminal check (not run by CI)

Needs the Worker on a real workerd, a real machine host with a pty, and the app's own NSH engine:

1. `cd cloud && mkdir -p ../app/dist/web/noop && echo ok > ../app/dist/web/noop/index.html && bunx wrangler dev --port 8799 --var HUB_TOKEN:testtoken123456789012345678901234 --persist-to /tmp/noop-wr`
2. `bun run test/real/term-e2e.ts` runs the Worker/machine/owner round trip over real WebSockets (fresh Worker state each time).
3. With `PREPARE=/tmp/prep bun run test/real/term-e2e.ts` it also writes `app/term-real.gen.test.tsx` (from `term-page.live.txt`, with a live session and 2FA code) and keeps the host up; then `nsh test app/term-real.gen.test.tsx` drives the app's terminal page against it with `network: "live"`. Delete the generated file afterwards.

## Re-registration probe
Same Worker setup (fresh state). `bun run test/real/term-reregister-e2e.ts [url]` checks raw sockets: a silent socket is replaced quietly after the 4 s probe, an answering socket is replaced with an alert carrying both IPs, a first registration raises nothing.
