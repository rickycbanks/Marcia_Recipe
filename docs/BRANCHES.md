# Repositories & branch system

[← Back to Marcia Recipe](../README.md)

## Repositories

All application development happens in **this repo** (`rickycbanks/Marcia_Recipe`).
The instance repos are downstream deploy targets only — **never commit feature work there**.

| Repository | Purpose |
| --- | --- |
| `rickycbanks/Marcia_Recipe` (this repo) | Source of truth. `develop` is the integration branch; `main` is stable. `for_public` carries tagged releases for self-hosters and sits outside the sync loop. |
| [`rickycbanks/Marcia_Recipe_Demo`](https://github.com/rickycbanks/Marcia_Recipe_Demo) (public) | Public demo at [recipes-demo.inthesky.dev](https://recipes-demo.inthesky.dev). Receives `develop` automatically; seeded and auto-reset every hour. |
| [`rickycbanks/Marcia_Recipe_Personal`](https://github.com/rickycbanks/Marcia_Recipe_Personal) (private) | Personal instance at [recipes.inthesky.dev](https://recipes.inthesky.dev). Receives only `main`, and only after a manual approval click. |

## Development & promotion chain

```
feature branches ──PR──▶ develop ── auto-sync Action ──▶ Demo:main ──▶ Deploy Demo
                            │
                            └── promotion PR, after testing on Demo ──▶ main
                                  ── manual approval in Actions ──▶ Personal:main ──▶ Deploy Personal
```

1. Do all work on feature branches; merge into `develop` (direct pushes to `main` are blocked).
2. Every push to `develop` auto-syncs to Demo via `.github/workflows/sync-to-demo.yml`
   (merge into Demo `main`, which triggers its Deploy Demo workflow). Test there.
3. When `develop` is good, open a promotion PR `develop → main` and merge it.
4. That push to `main` starts `.github/workflows/sync-to-personal.yml`, which waits at the
   `personal-release` environment approval. Click **Approve** to merge `main` into Personal
   and deploy it; ignore/reject to leave Personal untouched.

Sync is strictly one-way (`Marcia_Recipe → Demo/Personal`). Rollback = push the previous
SHA to the instance repo's `main` (its deploy workflow `reset --hard`s on the host).

## Sync mechanics

- Both sync workflows use the `SYNC_TOKEN` repository secret (fine-grained PAT, Contents
  read/write on the two instance repos only). **Expires 2027-03-19** — rotate by issuing a
  new token and updating the secret before then. (Token values are write-only; nothing is stored
  on any developer machine.)
- Site-owned files in the instance repos — `.github/workflows/*`, `docs/BRANCHES.md`, the
  demo seed tooling — are preserved automatically during syncs. Upstream-only paths
  (`.github/workflows/sync-*.yml`, `scripts/sync-sites.sh`) are stripped before pushing.
- Conflicts in shared files (app code, `docker-compose.yml`, `Dockerfile`, `package.json`,
  `README.md`) fail the workflow without pushing. Resolve manually:

  ```sh
  scripts/sync-sites.sh demo       # or: personal
  # resolve conflicts, commit, then push as instructed and re-run the workflow
  ```

- `.env` files, host secrets, OCI directories and data volumes are never synced; each
  instance keeps its own configuration on its host.

## Demo instance

A live demo is hosted at **https://recipes-demo.inthesky.dev**:

- **Username:** `demo`
- **Password:** `demo123456`

The demo is **reset to a seeded state every hour** (at :00 UTC) via the `Reset Demo` action in
the Demo repository, restoring from an immutable seed committed there. Any changes made to the
demo — new recipes, edited recipes, new accounts — are wiped on the next reset.

> **Security note:** the demo account is intentionally low-security. Do not store anything
> sensitive on the demo instance. The personal instance is a separate repository with its own
> credentials and data volume.
