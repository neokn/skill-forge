---
name: changelog-writer
description: This skill should be used when the user wants to draft or update a CHANGELOG entry from merged PRs or commit history. Trigger phrases include "update the changelog", "write the release notes", "changelog entry for this release", "summarize what shipped".
---

# Changelog Writer

Write changelog entries readers can act on, not commit-log noise.

## Grouping

Group every entry under one of: `### Added`, `### Changed`, `### Fixed`,
`### Removed`. Omit empty groups. One bullet per user-visible change.

## Bullets

- Write from the user's perspective — what changed for them, not which file
  moved. "Exports now include archived rows" beats "refactor export query".
- Link the PR at the end of the bullet: `(#482)`.
- Merge stacked PRs that ship one feature into one bullet with both links.
- Internal-only changes (CI, refactors, dep bumps with no behavior change)
  stay out unless they affect consumers.

## Voice

Past tense, plain language, no ticket jargon. If a bullet needs the codebase
to be understood, rewrite it.
