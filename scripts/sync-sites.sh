#!/usr/bin/env bash
# Carry this repo's main into the standalone instance repos.
#
#   scripts/sync-sites.sh              # sync both instances
#   scripts/sync-sites.sh personal     # sync one instance
#   scripts/sync-sites.sh demo
#
# Mirrors the pre-split flow (main was merged into for_personal / for_demo).
# Site-specific files — compose overrides in personal, the demo seed and its
# workflows in demo — occasionally conflict; resolve, commit, and re-run.
set -euo pipefail

declare -A URL=(
  [personal]=https://github.com/rickycbanks/Marcia_Recipe_Personal.git
  [demo]=https://github.com/rickycbanks/Marcia_Recipe_Demo.git
)

sites=("$@")
[ ${#sites[@]} -gt 0 ] || sites=(personal demo)

for site in "${sites[@]}"; do
  url=${URL[$site]:-}
  [ -n "$url" ] || { echo "unknown site: $site (use: personal, demo)" >&2; exit 1; }
  git remote get-url "$site" >/dev/null 2>&1 || git remote add "$site" "$url"

  echo "==> syncing main -> $site"
  git fetch origin main
  git fetch "$site" main
  git switch -C "sync/$site" "$site/main"
  if ! git merge --no-edit origin/main; then
    echo >&2
    echo "Merge conflict syncing '$site'." >&2
    echo "Resolve, commit, then:  git push $site sync/$site:main && git switch main" >&2
    exit 1
  fi
  git push "$site" "sync/$site:main"
  git switch main
  git branch -D "sync/$site"
done

echo "Synced: ${sites[*]}"
