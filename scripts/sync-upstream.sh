#!/usr/bin/env bash
# Merge upstream (huacnlee/noop) main into a sync branch of this fork and open a pull request into the fork's main.
# Conflicts open an issue instead, listing the files to resolve by hand. Runs weekly from
# .github/workflows/sync-upstream.yml; locally, in a clean checkout of this fork: bash scripts/sync-upstream.sh
# (needs gh; it switches the checkout to the sync branch and pushes it to origin). See FORK.md.
set -euo pipefail

UPSTREAM="${UPSTREAM_REPO:-huacnlee/noop}"
FORK="${FORK_REPO:-jinzhongjia/noop}"

[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "the checkout has uncommitted changes: commit or stash them first" >&2; exit 1; }
git remote get-url upstream >/dev/null 2>&1 || git remote add upstream "https://github.com/$UPSTREAM.git"
git fetch -q origin main
git fetch -q upstream main

if git merge-base --is-ancestor upstream/main origin/main; then
  echo "main already has everything from $UPSTREAM"
  exit 0
fi

up=$(git rev-parse --short upstream/main)
branch="sync/upstream-$up"
count=$(git rev-list --count origin/main..upstream/main)
if git ls-remote --exit-code --heads origin "$branch" >/dev/null 2>&1; then
  echo "$branch is already on origin: merge or close its pull request"
  exit 0
fi

# a fresh runner has no identity to commit the merge with
git config user.email >/dev/null || git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git config user.name >/dev/null || git config user.name "github-actions[bot]"

open_issue() { # title, body: one open issue per title
  local found
  found=$(gh issue list -R "$FORK" --state open --search "in:title \"$1\"" --json number --jq '.[0].number // empty')
  if [ -n "$found" ]; then echo "issue #$found is already open: $1"; else gh issue create -R "$FORK" --title "$1" --body "$2"; fi
}

git checkout -q -B "$branch" origin/main
if ! git merge -q --no-ff --no-edit -m "Merge upstream $UPSTREAM@$up" upstream/main; then
  files=$(git diff --name-only --diff-filter=U | sed 's/^/- `/; s/$/`/')
  git merge --abort
  open_issue "Upstream sync conflicts at $UPSTREAM@$up" "Merging $count new upstream commits ($UPSTREAM@$up) into main conflicts in:

$files

Resolve it locally: in a clean checkout of main, \`git fetch upstream && git checkout -b $branch origin/main && git merge upstream/main\`, fix the files above (FORK.md lists what this fork changes in them), run \`bunx tsc --noEmit && bun test && bash test/e2e.sh\`, push the branch and open a pull request into main."
  exit 1
fi

# GITHUB_TOKEN may not push upstream's changes to .github/workflows: then the sync is done locally
if ! git push -q origin "$branch"; then
  open_issue "Upstream sync at $UPSTREAM@$up needs a local run" "The merge of $count upstream commits is clean, but the workflow could not push it (upstream probably changed \`.github/workflows\`, which the Actions token may not push). Run \`bash scripts/sync-upstream.sh\` in a clean checkout of main."
  exit 1
fi

body="Merges $count new commits from [$UPSTREAM](https://github.com/$UPSTREAM) up to $UPSTREAM@$up. The merge itself had no conflicts.

Before merging: check that CI passed (a pull request opened by the Actions token does not start CI: close and reopen it, or run the checks locally with \`bunx tsc --noEmit && bun test && bash test/e2e.sh\`), and that FORK.md still describes the fork's changes. Merging deploys to every machine installed from this fork (they self-update from main)."
if ! gh pr create -R "$FORK" --base main --head "$branch" --title "Sync upstream: $count commits ($UPSTREAM@$up)" --body "$body"; then
  # the repository may not let Actions open pull requests (Settings → Actions → General → Workflow permissions)
  open_issue "Upstream sync at $UPSTREAM@$up is ready" "Branch \`$branch\` merges $count upstream commits cleanly: open a pull request from it: https://github.com/$FORK/compare/main...$branch"
fi
