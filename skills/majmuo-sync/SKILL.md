---
name: majmuo-sync
description: Check majmuo.com for new or changed duas, refresh the local mirror, and record pending changes without touching approved rows.
---

# majmuo-sync

Use this skill when the user wants to check majmuo.com for updates and bring fresh data into the dua database.

## What it does

1. Fetches the dua list from `https://majmuo.com/webservices/duas.php`.
2. Compares each dua's meta fields and content lines with the stored mirror (`majmuo_duas`, `majmuo_dualines`).
3. For changed or new duas, fetches fresh content from `dua.php?id=N`.
4. Updates the mirror tables.
5. For duas that are the current source of a local item, writes line-level pending changes to `majmuo_pending_changes`.
6. For new duas not yet mapped, records a `new_dua` pending row so reviewers can see them.

The script never edits `item_translations` content. Approved rows stay untouched. Reviewers apply or reject pending changes from the web app.

## Commands

Incremental check (default, fast):

    python3 sync_majmuo.py

Full scan (all duas, slower, use weekly):

    python3 sync_majmuo.py --full

Report only, no writes:

    python3 sync_majmuo.py --dry-run

Against Turso (set env first):

    export TURSO_DATABASE_URL=https://your-db.turso.io
    export TURSO_AUTH_TOKEN=your-token
    python3 sync_majmuo.py

## Reviewing pending changes

Open the web app, click **Pending**, then apply or reject changes. You can cherry-pick individual lines or apply all.

## Continuous check

A GitHub Actions workflow (`.github/workflows/sync-majmuo.yml`) runs this script daily with the Turso secrets. It does not auto-apply changes.
EOF