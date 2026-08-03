/** Core application service: executor driver identity constants. Ported
 * from `executors/index.ts` (formerly a flat script) -- the portable,
 * dependency-free half only.
 *
 * `getExecutor`/`ExecutorModule` stay OUT of this file and live in
 * `composition/executors/index.ts` instead: `getExecutor("claude")` must
 * return a reference `===` to the exact module namespace object produced by
 * `import * as cc from ".../composition/executors/claude_cli"` (see
 * `tests/executors_claude_cli.test.ts`'s `getExecutor('claude') returns the
 * claude driver module` case, which asserts `.toBe(cc)`). Module namespace
 * objects are unique per resolved file, and the driver modules bind real
 * adapters (making them composition by definition), so the function that
 * returns their namespaces is composition too -- `core/**` may neither
 * import composition nor reproduce that identity. */

export const CLI_NAMES = ["claude", "codex"] as const;

export type CliName = (typeof CLI_NAMES)[number];
