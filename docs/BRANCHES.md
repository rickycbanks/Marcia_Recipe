# Repositories & branch system

[← Back to Marcia Recipe](../README.md)

## Repositories

Marcia Recipe development happens here; the two hosted instances are standalone repositories:

| Repository | Purpose |
| --- | --- |
| `rickycbanks/Marcia_Recipe` (this repo) | Main development branch — all feature work lands on `main` first. `for_public` carries tagged releases for self-hosters. |
| [`rickycbanks/Marcia_Recipe_Personal`](https://github.com/rickycbanks/Marcia_Recipe_Personal) (private) | Personal instance at [recipes.inthesky.dev](https://recipes.inthesky.dev). Pushes to its `main` trigger the Deploy Personal action. |
| [`rickycbanks/Marcia_Recipe_Demo`](https://github.com/rickycbanks/Marcia_Recipe_Demo) (public) | Public demo instance at [recipes-demo.inthesky.dev](https://recipes-demo.inthesky.dev), seeded and auto-reset every hour. Pushes to its `main` trigger the Deploy Demo action. |

## Syncing the instances

Carry this repo's `main` into both instance repos:

```sh
scripts/sync-sites.sh
```

The script merges `origin/main` into each instance repo's `main` and pushes; pushes deploy
automatically. Site-specific files — compose overrides in personal, the demo seed and its
workflows in demo — occasionally conflict; resolve locally, commit, and re-run.

## Demo instance

A live demo is hosted at **https://recipes-demo.inthesky.dev**:

- **Username:** `demo`
- **Password:** `demo123456`

The demo is **reset to a seeded state every hour** (at :00 UTC) via the `Reset Demo` action in
the demo repository, restoring from an immutable seed committed there. Any changes made to the
demo — new recipes, edited recipes, new accounts — are wiped on the next reset.

> **Security note:** the demo account is intentionally low-security. Do not store anything
> sensitive on the demo instance. The personal instance is a separate repository with its own
> credentials and data volume.
