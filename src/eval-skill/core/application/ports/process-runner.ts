/** Driven port: spawn a headless CLI and stream its stdout. Mirrors the
 * process half of `executors/base.ts` (`launch` / `iterStreamEvents` /
 * `waitForExit`) — the core decides WHAT to run and how to interpret
 * events; the adapter owns pipes, buffering, and process teardown.
 *
 * Task 3 (this port's first real consumer) shaped `SpawnedProcess` to
 * mirror the subset of `Bun.Subprocess`'s own surface the core executor
 * machinery reads/calls directly (`exited`, `exitCode`, `signalCode`,
 * `kill()`, `stdout`), rather than a higher-level wrapper API — required
 * because `tests/executors_base.test.ts` exercises REAL subprocesses and
 * asserts on exactly these properties, and `tests/executors_claude_cli.test.ts`'s
 * `FakeProcess` fixture mimics this same raw shape (not a method-based
 * abstraction). This lets the adapter return a real `Bun.Subprocess` object
 * unwrapped (see `bun-process-runner.ts`), so native behavior like
 * `kill()`'s default-signal semantics is never at risk of drifting.
 *
 * Reconciliation: pre-migration, `executors/base.ts`'s `launch()` left the
 * child's stdin as `"inherit"` whenever no `stdinText` was given (the child
 * shares the parent's stdin) — this port makes that the ONLY behavior (not
 * a configurable default) since executors/base.ts is (so far) its only real
 * consumer; revisit if a future consumer needs `"ignore"` instead. */

export interface SpawnOptions {
  cwd?: string;
  /** Full replacement environment (not a merge) when provided. */
  env?: Record<string, string>;
  /** Text written to the child's stdin (then closed). Omit to inherit the
   * parent's stdin. */
  stdinText?: string;
}

export interface SpawnedProcess {
  /** Resolves to the exit code once the child has actually exited (distinct
   * from `exitCode` becoming non-null — see `executors/base.ts`'s
   * `waitForExit` doc comment on why those two teardown signals aren't
   * atomic). */
  readonly exited: Promise<number>;
  /** `null` until the child has exited without being killed by a signal. */
  readonly exitCode: number | null;
  /** `null` unless the child was terminated by a signal. */
  readonly signalCode: string | null;
  /** Terminate the child. Mirrors `Bun.Subprocess.kill()` called with no
   * arguments (default signal) — callers must never need a stronger
   * guarantee than that. */
  kill(): void;
  /** The child's stdout, piped. */
  readonly stdout: ReadableStream<Uint8Array>;
}

export interface ProcessRunnerPort {
  /** PATH resolution (mirrors `Bun.which`/`shutil.which`). Null when the
   * executable is missing. */
  which(command: string): string | null;
  /** Spawn `argv[0]` (already PATH-resolved by the caller via `which()`). */
  spawn(argv: string[], options: SpawnOptions): SpawnedProcess;
  /** The parent's current environment snapshot. */
  currentEnvironment(): Record<string, string>;
}
