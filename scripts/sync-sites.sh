#!/usr/bin/env bash
# Carry this repo's branches into the standalone instance repos (one-way sync).
#
#   scripts/sync-sites.sh              # sync both instances
#   scripts/sync-sites.sh demo         # develop -> Demo:main   (auto-deploys Demo)
#   scripts/sync-sites.sh personal     # main    -> Personal:main (auto-deploys Personal)
#
# Development happens only here. Demo receives `develop` automatically in GitHub
# Actions (.github/workflows/sync-to-demo.yml); Personal receives `main` only after
# a manual approval (.github/workflows/sync-to-personal.yml). This script is the
# manual fallback and the way to resolve merge conflicts the workflows refuse to touch.
#
# Site-owned files — .github/workflows/*, docs/BRANCHES.md, the demo seed tooling —
# are auto-resolved in favour of the instance repo. Conflicts in shared files
# (app code, docker-compose.yml, Dockerfile, package.json, README.md) stop the
# script for manual resolution.
set -euo pipefail

declare -A URL=(
  [demo]=https://github.com/rickycbanks/Marcia_Recipe_Demo.git
  [personal]=https://github.com/rickycbanks/Marcia_Recipe_Personal.git
)
declare -A SRC=(
  [demo]=develop
  [personal]=main
)

owned() {
  case "$1" in
    docs/BRANCHES.md|.github/workflows/*|scripts/demo-seed/*|scripts/*demo-seed*.ts|tests/unit/demo-seed.test.ts|scripts/sync-sites.sh|.github/workflows/sync-*.yml) return 0 ;;
    *) return 1 ;;
  esac
}

sites=("$@")
[ ${#sites[@]} -gt 0 ] || sites=(demo personal)

for site in "${sites[@]}"; do
  url=${URL[$site]:-}
  [ -n "$url" ] || { echo "unknown site: $site (use: demo, personal)" >&2; exit 1; }
  src=${SRC[$site]}
  git remote get-url "$site" >/dev/null 2>&1 || git remote add "$site" "$url"

  echo "==> syncing $src -> $site"
  git fetch origin "$src"
  git fetch "$site" main
  git switch -C "sync/$site" "$site/main"
  premerge=$(git rev-parse HEAD)

  if git merge-base --is-ancestor "origin/$src" HEAD; then
    echo "    already up to date"
    git switch main
    git branch -D "sync/$site"
    continue
  fi

  if ! git merge --no-edit --allow-unrelated-histories "origin/$src"; then
    unresolved=0
    for f in $(git diff --name-only --diff-filter=U); do
      if owned "$f"; then
        echo "    conflict in site-owned $f — keeping $site version"
        git checkout --ours -- "$f" 2>/dev/null && git add "$f" || git rm -q -f "$f"
      else
        echo "    UNRESOLVED shared-file conflict: $f" >&2
        unresolved=1
      fi
    done
    if [ "$unresolved" -eq 1 ]; then
      echo >&2
      echo "Resolve the shared-file conflicts above, commit, then:" >&2
      echo "  git push $site sync/$site:main && git switch main" >&2
      exit 1
    fi
    git commit --no-edit
  fi

  # Upstream-only files must never land in an instance repo; the instance doc wins.
  git rm -q -f --ignore-unmatch \
    .github/workflows/sync-to-demo.yml \
    .github/workflows/sync-to-personal.yml \
    scripts/sync-sites.sh || true
  if git cat-file -e "$premerge:docs/BRANCHES.md" 2>/dev/null; then
    git checkout "$premerge" -- docs/BRANCHES.md
  fi
  if ! git diff --cached --quiet; then
    git commit --amend --no-edit
  fi

  git push "$site" "sync/$site:main"
  git switch main
  git branch -D "sync/$site"
done

echo "Synced: ${sites[*]}"
