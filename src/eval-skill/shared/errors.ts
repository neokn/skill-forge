/** Shared kernel: error types usable from every layer (core included).
 *
 * `UsageError` unifies the two currently-duplicated definitions in
 * `run_eval.ts` and `run_iteration.ts` (both `export class UsageError extends
 * Error {}`) — signals a CLI invocation mistake (bad flags, missing/invalid
 * argument); the primary CLI adapter maps it to a stderr message + exit 2,
 * never a stack trace.
 *
 * `FileNotFoundError` and `TimeoutError` migrated here from the flat
 * `executors/base.ts` / `executors/claude_cli.ts` (Task 3); today
 * `composition/executors/{base,claude_cli,codex_cli}.ts` re-export the
 * SAME class objects defined here, so `instanceof`/`.toThrow()` checks
 * against any of those paths keep matching one identity. Moved
 * verbatim — message shapes are pinned by `tests/executors_base.test.ts`
 * (`FileNotFoundError`) and `tests/executors_claude_cli.test.ts`
 * (`TimeoutError`). */
export class UsageError extends Error {}

/** Raised when a process launch can't resolve `cmd[0]` on PATH. Named to
 * mirror Python's built-in `FileNotFoundError`, which `executors/base.py`'s
 * `launch()` raised for the same condition — ported callers that used to
 * catch `except (FileNotFoundError, OSError)` should catch this class. */
export class FileNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileNotFoundError";
  }
}

/** Raised when a trigger run's process is still alive once the full
 * timeout budget (stream time plus whatever `waitForExit` gave it after
 * stream EOF) is spent — a harness failure, never a non-trigger verdict.
 * Named to mirror Python's built-in `TimeoutError`, which `runTriggerQuery`
 * raises for the same condition. Raised from both the claude and codex
 * drivers so a driver-agnostic caller can catch one class regardless of
 * which platform ran — the same way both Python drivers raised the
 * identical built-in `TimeoutError`. */
export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}
