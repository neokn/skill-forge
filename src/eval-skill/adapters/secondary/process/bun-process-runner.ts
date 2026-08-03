/** Secondary adapter: ProcessRunnerPort on `Bun.spawn`. `spawn()` returns
 * the raw `Bun.Subprocess` object (structurally cast to `SpawnedProcess`,
 * never wrapped in a class of our own) so its native `exited`/`exitCode`/
 * `signalCode`/`kill()` behave EXACTLY as `executors/base.ts` always relied
 * on — in particular `.kill()` called with no arguments uses Bun's own
 * default signal, matching the flat script's bare `process.kill()` calls; a
 * wrapping class that hard-coded a signal (the discarded first draft of
 * this adapter did, `"SIGKILL"`) or reimplemented these as computed state
 * would risk subtly changing that. */

import type {
  ProcessRunnerPort,
  SpawnedProcess,
  SpawnOptions,
} from "../../../core/application/ports/process-runner";

export class BunProcessRunner implements ProcessRunnerPort {
  which(command: string): string | null {
    return Bun.which(command);
  }

  spawn(argv: string[], options: SpawnOptions): SpawnedProcess {
    const child = Bun.spawn(argv, {
      cwd: options.cwd,
      env: options.env,
      stdout: "pipe",
      stderr: "ignore",
      // No stdinText -> "inherit" (the child shares the parent's stdin),
      // matching executors/base.ts's pre-migration launch() exactly (see
      // this port's doc comment for why that's fixed, not configurable).
      stdin: options.stdinText !== undefined ? "pipe" : "inherit",
    }) as Bun.Subprocess<"pipe" | "inherit", "pipe", "ignore">;

    if (options.stdinText !== undefined) {
      // Fire-and-forget, mirroring executors/base.ts's launch(): the write
      // runs concurrently with draining stdout elsewhere, since doing it on
      // the same flow that also has to drain stdout would risk a deadlock
      // (each side's pipe buffer fills while the other side waits).
      const stdin = child.stdin;
      void (async () => {
        if (!stdin) return;
        try {
          stdin.write(options.stdinText!);
          await stdin.end();
        } catch {
          // child exited early / closed its stdin first -- not fatal here
        }
      })().catch(() => {
        // belt-and-braces: the try/catch above already swallows everything
        // this task can throw, but a fire-and-forget promise must never be
        // allowed to surface as an unhandled rejection.
      });
    }

    return child as unknown as SpawnedProcess;
  }

  currentEnvironment(): Record<string, string> {
    const snapshot: Record<string, string> = {};
    for (const [key, value] of Object.entries(Bun.env)) {
      if (value !== undefined) snapshot[key] = value;
    }
    return snapshot;
  }
}

/** Stateless — a single shared instance is the port composition roots wire. */
export const bunProcessRunner: ProcessRunnerPort = new BunProcessRunner();
