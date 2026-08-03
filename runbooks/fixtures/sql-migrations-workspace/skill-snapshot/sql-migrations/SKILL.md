---
name: sql-migrations
description: This skill should be used when the user wants to write, review, or fix SQL schema migrations — adding columns or indexes, backfilling data, or renaming safely. Trigger phrases include "write a migration", "schema change", "backfill this column".
---

# SQL Migrations

Write migrations that are safe to run on a live service.

## Naming and shape

- Migrations should generally contain one logical change per file, named like
  `V<utc-timestamp>__<snake_case_description>.sql`.
- It is better to keep schema changes and data backfills in separate
  migrations, because a mixed migration is hard to retry when it fails
  partway through.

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
