#!/usr/bin/env bash
# Build standalone Noop daemon executables (one self-contained file per target, no source checkout or bun needed).
# Usage: scripts/build-daemon.sh [version]
#   version defaults to `git describe --tags --always` (e.g. v1.2.15-52-g33832aa).
# Outputs dist/daemon/noop-<os>-<arch>[.exe].
set -euo pipefail
cd "$(dirname "$0")/.."
trap 'rm -f .*.bun-build' EXIT

VERSION="${1:-$(git describe --tags --always 2>/dev/null || echo dev)}"
REV="$(git rev-parse HEAD 2>/dev/null || true)"
BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

mkdir -p dist/daemon
for target in bun-darwin-arm64 bun-darwin-x64 bun-linux-x64 bun-linux-arm64 bun-windows-x64; do
  os_arch="${target#bun-}"
  name="noop-${os_arch}"
  if [[ "$os_arch" == windows-* ]]; then name="${name}.exe"; fi
  echo "==> $target -> dist/daemon/$name"
  bun build --compile --minify --sourcemap --target="$target" \
    --define "NOOP_VERSION=\"$VERSION\"" \
    --define "NOOP_REV=\"$REV\"" \
    --define "NOOP_BUILT_AT=\"$BUILT_AT\"" \
    src/cli.ts --outfile "dist/daemon/$name"
done
echo "Built binaries in dist/daemon:"
ls -lh dist/daemon/noop-* | grep -v '\.map$'
