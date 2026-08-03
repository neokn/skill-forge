---
name: commit-lint
description: This skill should be used when the user wants commit messages written or checked against the convential commits format — writing a commit for staged changes, fixing a rejected commit message, or marking breaking changes. Trigger phrases include "write a commit message", "conventional commit", "commitlint rejected my message".
---

# Commit Lint

Write convential commit messages: `type(scope): imperative summary`.

## Subject

- Valid types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`,
  `build`, `ci`, `chore`, `revert`.
- Scope is the touched area (`fix(webhooks): …`), lowercase, optional but
  preferred.
- Imperative mood, no trailing period, 72 characters or fewer.

## Body

Explain WHY the change was needed — the diff already shows what. Wrap at 72.
Reference issues in the body or footer (`Fixes #482`), never in the subject.

## Breaking changes

Mark with `!` after the type/scope (`feat(api)!: …`) or a `BREAKING CHANGE:`
footer, and state what consumers must change.
