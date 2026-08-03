---
name: sql-migrations
description: This skill should be used when the user wants to write, review, or fix SQL schema migrations — adding columns or indexes, backfilling data, renaming safely, or writing reversible down migrations. Trigger phrases include "write a migration", "schema change", "backfill this column", "down migration".
---

# SQL Migrations

Write migrations that a tired on-call engineer can run — and undo — at 3am.

## Naming and shape

- One logical change per migration file: `V<utc-timestamp>__<snake_case_description>.sql`.
- Schema changes and data backfills are separate migrations — a backfill mixed
  into a DDL migration can't be retried when it dies halfway.

## Locks

- Postgres: `ADD COLUMN` without a volatile default is instant; adding an
  index on a live table uses `CREATE INDEX CONCURRENTLY` (outside a
  transaction).
- Never rename a column in one step on a live service. Add the new column,
  dual-write, backfill, switch reads, then drop the old one in a later
  migration.

## Backfills

Batch by primary-key range (10k rows per batch is a sane default), commit per
batch, and make the statement idempotent so a crashed backfill re-runs safely.

## Down migrations

Every up migration ships a down migration that restores the previous schema.
When an up is genuinely irreversible (dropped data, destructive type change),
the down file states it explicitly with `-- irreversible:` and the reason —
never an empty file that pretends reversibility. Test the down against a copy
before shipping the pair.
