/** Core application service: driver-agnostic process machinery -- launch a
 * headless CLI, stream JSONL events, and mount trigger-measurement
 * candidate skills. Ported from `executors/base.ts` (formerly a flat
 * script), rewired onto `FileSystemPort`/`IdsPort`/`ProcessRunnerPort` so
 * this file never touches `node:fs`, `node:crypto`, or `Bun.*` directly --
 * the composition layer binds the real adapters.
 *
 * `iterStreamEvents`/`waitForExit` need no injected deps at all: they only
 * read/call the structural surface of a `LaunchedProcess` (itself supplied
 * by the caller) plus web-standard globals (`ReadableStream`, `TextDecoder`,
 * `setTimeout`, `performance.now()`) -- ported verbatim, unchanged line for
 * line relative to the pre-migration flat script. */

import { join } from "node:path";
import { FileNotFoundError } from "../../../../shared/errors";
import type { FileSystemPort } from "../../ports/file-system";
import type { IdsPort } from "../../ports/ids";
import type { ProcessRunnerPort, SpawnedProcess } from "../../ports/process-runner";

export { FileNotFoundError };

/** A process as returned by `launch()`. Structural mirror of the subset of
 * `Bun.Subprocess`'s own surface the machinery below reads/calls directly
 * (see `ProcessRunnerPort`'s doc comment for why). */
export type LaunchedProcess = SpawnedProcess;

/** A sentinel distinguishing "timed out" from a legitimately-`null`/absent
 * queued value; never exposed outside this module. */
const TIMED_OUT = Symbol("timed-out");

/** `mkdtemp` prefix for the throwaway Tier 1 trigger sandbox. Distinct from
 * run_behavioral's `skf-` so a leftover is attributable to the tier that
 * made it. */
export const TRIGGER_SANDBOX_PREFIX = "skf-trigger-";

export interface BaseServiceDeps {
  fs: FileSystemPort;
  ids: IdsPort;
  processRunner: ProcessRunnerPort;
}

export interface LaunchOptions {
  cwd?: string;
  env?: Record<string, string>;
  inputText?: string;
}

export interface CollectEventsOptions {
  env?: Record<string, string>;
  inputText?: string;
  /** Live tap on the event stream: called once per parsed event, in stream
   * order, with the same object the returned `events` array accumulates.
   * Observability only -- a callback that throws aborts the collection, so
   * sinks are expected to contain their own failures. */
  onEvent?: (event: unknown) => void;
}

export interface BaseService {
  /** Mint a throwaway sandbox, mount a uniquely-named minimal candidate
   * skill (name + description only) inside it, run `fn(cleanName, sandbox)`,
   * and remove the whole sandbox once `fn` settles, whether it resolves or
   * rejects. Port of the `@contextmanager`-based `inject_candidate_skill`:
   * JS has no `with`-statement equivalent, so the body that ran inside the
   * Python `with` block is passed here as `fn`, and this function's
   * `finally` does the cleanup the Python generator did after its `yield`.
   *
   * The sandbox is a fresh `mkdtemp` directory holding exactly one
   * discovery root (`mountDirName`, i.e. `.claude` or `.agents`) with the
   * candidate inside it. It is NEVER the caller's project root: injecting
   * into a live repo left real, discoverable skill directories behind
   * whenever a run was killed before `finally` ran -- and those leftovers
   * are not inert litter, they compete for the model's attention with
   * character-identical descriptions and silently deflate every subsequent
   * trigger measurement. Confinement is now structural rather than
   * best-effort cleanup: nothing outside the sandbox is ever written.
   *
   * Both drivers inject through this one implementation so Tier 1 measures
   * the identical object on either platform: a real skill directory, never
   * a command-file proxy. The `-skill-<8 hex>` suffix gives the event scans
   * an unambiguous needle (and stays collision-free against anything the
   * host environment still contributes). The description is flattened onto
   * one line inside a double-quoted YAML scalar.
   *
   * What is deliberately NOT copied here: the real skill's body. The
   * synthesized two-field SKILL.md is what makes the description
   * measurable -- `run-loop`'s improve-and-remeasure loop and `run-eval
   * --description` both work by feeding a CANDIDATE description in as
   * `skillDescription`. Mounting the on-disk skill instead would make every
   * iteration measure the same unchanged description. */
  injectCandidateSkill<T>(
    mountDirName: string,
    skillName: string,
    skillDescription: string,
    fn: (cleanName: string, sandbox: string) => Promise<T>,
  ): Promise<T>;

  /** Spawn `cmd`, resolving cmd[0] on PATH first (so npm's `.cmd`/`.exe`
   * shims are found via PATHEXT on Windows, where a bare spawn of
   * `["claude", ...]` would not resolve them). Throws FileNotFoundError
   * naming the missing CLI when cmd[0] can't be found.
   *
   * When `inputText` is given, it is piped to the child's stdin (then
   * closed) by the ProcessRunnerPort adapter; otherwise stdin is left as
   * `"inherit"` so the child inherits the parent's, same as before. */
  launch(cmd: string[], options?: LaunchOptions): LaunchedProcess;

  /** Run a headless CLI to completion (or timeout).
   *
   * Returns `[events, durationMs, exitCode]`; `exitCode` is `null` when the
   * process had to be killed at the timeout -- the caller must treat that
   * as a harness failure, never as a run result. */
  collectEvents(
    cmd: string[],
    cwd: string,
    timeout: number,
    options?: CollectEventsOptions,
  ): Promise<[events: unknown[], durationMs: number, exitCode: number | null]>;
}

/** Build a `BaseService` bound to the given ports. */
export function createBaseService(deps: BaseServiceDeps): BaseService {
  async function injectCandidateSkill<T>(
    mountDirName: string,
    skillName: string,
    skillDescription: string,
    fn: (cleanName: string, sandbox: string) => Promise<T>,
  ): Promise<T> {
    const uniqueId = deps.ids.shortHexId();
    const cleanName = `${skillName}-skill-${uniqueId}`;
    const sandbox = deps.fs.mkdtempSync(TRIGGER_SANDBOX_PREFIX);
    const skillDir = join(sandbox, mountDirName, "skills", cleanName);

    try {
      deps.fs.mkdirSync(skillDir, { recursive: true });
      const escapedDescription = skillDescription
        .replaceAll("\\", "\\\\")
        .replaceAll('"', '\\"')
        .replaceAll("\n", " ");
      deps.fs.writeFileSync(
        join(skillDir, "SKILL.md"),
        `---\n` +
          `name: ${cleanName}\n` +
          `description: "${escapedDescription}"\n` +
          `---\n\n` +
          `# ${skillName}\n\n` +
          `This skill handles: ${skillDescription}\n`,
        "utf-8",
      );
      return await fn(cleanName, sandbox);
    } finally {
      // The whole sandbox goes, not just the skill dir -- it was minted
      // here and nothing outside it was ever written. A hard kill (SIGKILL)
      // can still leak it, but it leaks into the system temp dir where it
      // is inert, rather than into a discovery root where it would be a
      // live, competing skill.
      try {
        deps.fs.rmSync(sandbox, { recursive: true, force: true });
      } catch {
        // best-effort cleanup, mirrors shutil.rmtree(ignore_errors=True)
      }
    }
  }

  function launch(cmd: string[], options: LaunchOptions = {}): LaunchedProcess {
    const { cwd, env, inputText } = options;
    const resolved = deps.processRunner.which(cmd[0]!);
    if (resolved === null) {
      throw new FileNotFoundError(`${cmd[0]} CLI not found on PATH`);
    }
    const fullCmd = [resolved, ...cmd.slice(1)];
    return deps.processRunner.spawn(fullCmd, { cwd, env, stdinText: inputText });
  }

  async function collectEvents(
    cmd: string[],
    cwd: string,
    timeout: number,
    options: CollectEventsOptions = {},
  ): Promise<[events: unknown[], durationMs: number, exitCode: number | null]> {
    const start = Date.now();
    const child = launch(cmd, { cwd, env: options.env, inputText: options.inputText });
    const events: unknown[] = [];
    let exitCode: number | null = null;
    try {
      const streamStarted = performance.now();
      for await (const event of iterStreamEvents(child, timeout)) {
        options.onEvent?.(event);
        events.push(event);
      }
      // iterStreamEvents() can return either because the deadline expired or
      // because the stream hit EOF -- and EOF can happen a hair before the
      // child's exit code is actually available (see waitForExit's doc
      // comment). Rather than a bare peek right here, spend whatever is left
      // of the *original* timeout budget waiting for the child to actually
      // exit: a fast EOF leaves most of the budget remaining (plenty of room
      // for a genuinely-exiting child to finish), while a stream that
      // already consumed the whole deadline leaves ~0 remaining, which
      // collapses to the same immediate check as before.
      const remaining = timeout - (performance.now() - streamStarted) / 1000;
      exitCode = await waitForExit(child, Math.max(remaining, 0));
    } finally {
      if (exitCode === null) {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill();
        }
        await child.exited;
      }
    }
    const durationMs = Math.trunc(Date.now() - start);
    return [events, durationMs, exitCode];
  }

  return { injectCandidateSkill, launch, collectEvents };
}

/** A tiny FIFO queue with a timed `get()`, standing in for Python's
 * `queue.Queue` used by the reader-thread/`iter_stream_events` pairing.
 * Internal wiring only -- not exported. */
type QueueWaiter = {
  resolve: (v: Uint8Array | null | typeof TIMED_OUT) => void;
  timer: ReturnType<typeof setTimeout>;
};

class LineQueue {
  private items: (Uint8Array | null)[] = [];
  private waiters: QueueWaiter[] = [];

  push(item: Uint8Array | null): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter.resolve(item);
    } else {
      this.items.push(item);
    }
  }

  get(timeoutMs: number): Promise<Uint8Array | null | typeof TIMED_OUT> {
    if (this.items.length > 0) {
      return Promise.resolve(this.items.shift()!);
    }
    return new Promise((resolve) => {
      const waiter: QueueWaiter = {
        resolve: (v) => {
          clearTimeout(waiter.timer);
          resolve(v);
        },
        timer: setTimeout(() => {
          const idx = this.waiters.indexOf(waiter);
          if (idx !== -1) this.waiters.splice(idx, 1);
          resolve(TIMED_OUT);
        }, Math.max(timeoutMs, 0)),
      };
      this.waiters.push(waiter);
    });
  }
}

/** Reader-task body: forward each line (bytes up to and including `\n`, or
 * a final unterminated remainder at EOF -- matching Python's
 * `readline()`), then signal EOF with `null`. Runs independently of
 * whatever is (or isn't) currently pulling from `queue`, the same way
 * Python's daemon reader thread keeps draining stdout even after
 * `iter_stream_events` has returned on a deadline. */
async function drainStdout(stdout: ReadableStream<Uint8Array>, queue: LineQueue): Promise<void> {
  const reader = stdout.getReader();
  let buffered = new Uint8Array(0);
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value && value.length > 0) {
        const merged = new Uint8Array(buffered.length + value.length);
        merged.set(buffered, 0);
        merged.set(value, buffered.length);
        buffered = merged;
        let newlineIndex: number;
        while ((newlineIndex = buffered.indexOf(10)) !== -1) {
          queue.push(buffered.slice(0, newlineIndex + 1));
          buffered = buffered.slice(newlineIndex + 1);
        }
      }
    }
  } catch {
    // reader aborted (e.g. the process was killed mid-read) -- fall
    // through to the EOF sentinel below
  } finally {
    if (buffered.length > 0) {
      queue.push(buffered);
    }
    queue.push(null);
  }
}

/** Yield parsed JSON events from the process's stdout until it ends or
 * times out (`timeout` in seconds).
 *
 * A background task drains stdout into a queue independently of this
 * generator's own consumption -- mirroring Python's daemon reader thread,
 * so a caller that stops iterating early (deadline expiry) doesn't stall
 * the drain. This generator pulls off the queue with a timeout against an
 * overall deadline; on deadline expiry it returns without throwing -- the
 * caller distinguishes a timeout from a clean finish via
 * `child.exitCode`/`child.signalCode` (see `waitForExit`). No injected
 * deps needed: everything here is web-standard (`ReadableStream`,
 * `TextDecoder`, `setTimeout`, `performance.now()`). */
export async function* iterStreamEvents(child: LaunchedProcess, timeout: number): AsyncGenerator<unknown> {
  const queue = new LineQueue();
  const stdout = child.stdout;
  if (stdout instanceof ReadableStream) {
    void drainStdout(stdout, queue).catch(() => {
      // belt-and-braces: drainStdout's own try/catch already swallows
      // reader errors, but a fire-and-forget promise must never be
      // allowed to surface as an unhandled rejection.
    });
  } else {
    queue.push(null);
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const deadline = performance.now() + timeout * 1000;
  while (true) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) return;
    const line = await queue.get(remaining);
    if (line === TIMED_OUT) return;
    if (line === null) return; // EOF sentinel from the drain task
    const text = decoder.decode(line).trim();
    if (!text) continue;
    try {
      yield JSON.parse(text);
    } catch {
      continue;
    }
  }
}

/** Bounded wait for a child to be reapable. Returns its exit code, or
 * `null` when it is still running after `timeout` seconds (never throws).
 *
 * `child.exitCode`/`child.signalCode` and `child.exited` ask two
 * different questions: has the child's stdout closed (what EOF on the
 * stream tells us) vs. has the exit transition completed (is the exit
 * code actually available)? Those two steps of process teardown are not
 * guaranteed atomic, so peeking `exitCode` right after observing EOF can
 * still see "not yet exited" for a child that has, in fact, already
 * exited. Awaiting `child.exited` (bounded by a timer here) gives the
 * runtime a bounded window to catch up instead of checking once and
 * giving up. No injected deps needed. */
export async function waitForExit(child: LaunchedProcess, timeout: number): Promise<number | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), Math.max(timeout, 0) * 1000);
  });
  try {
    const result = await Promise.race([child.exited, timedOut]);
    return result === TIMED_OUT ? null : result;
  } finally {
    clearTimeout(timer);
  }
}
