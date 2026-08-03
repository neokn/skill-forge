/** Use-case: `check_trace`'s one side-effecting operation — reading and
 * parsing a run's `events.jsonl` (`loadEvents`), plus the plain
 * `isFile`-style existence probe `main` needs before attempting that read.
 * Ported from the flat `check_trace.ts`'s `load_events`/`isFile` (behavior-
 * pinned; do not "improve"), rewired onto `FileSystemPort` so this module
 * never touches `node:fs` directly — `composition/check_trace.ts` binds the
 * real adapter.
 *
 * Purely a port-parameterized factory — no assignable/mutable slot lives
 * here. `adapters/primary/cli/commands/check_trace.ts` needs this shape as
 * a *type* (`CheckTraceUseCase`, defined here alongside the factory) but
 * receives the actual wired *instance* as an explicit parameter to its own
 * `createMain(deps)` factory — composition builds the instance and passes
 * it in; core never gets written into from outside. */

import type { FileSystemPort } from "../ports/file-system";
import { isPlainObject, type TraceEvent } from "../../domain/check_trace";

export interface CheckTraceUseCaseDeps {
  fs: FileSystemPort;
}

export interface CheckTraceUseCase {
  /** Port of `load_events`: read the JSONL file, skip blank lines, skip
   * lines that don't parse as JSON, and keep only documents that parse to a
   * mapping (object) — a bare JSON array or scalar line is silently
   * dropped, matching Python's `isinstance(parsed, dict)` guard. */
  loadEvents(path: string): TraceEvent[];
  /** Port of `main`'s local `isFile` helper: true only when `path` exists
   * and is a regular file; any stat error (including ENOENT) is swallowed
   * to `false`, matching the original's bare `except Exception`-equivalent
   * `try { ... } catch { return false; }`. */
  isFile(path: string): boolean;
}

/** Build a `CheckTraceUseCase` bound to the given ports. */
export function createCheckTraceUseCase(deps: CheckTraceUseCaseDeps): CheckTraceUseCase {
  function loadEvents(path: string): TraceEvent[] {
    const text = deps.fs.readFileSync(path, "utf-8");
    const events: TraceEvent[] = [];
    for (const rawLine of text.split("\n")) {
      const line = rawLine.trim();
      if (line === "") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (isPlainObject(parsed)) events.push(parsed);
    }
    return events;
  }

  function isFile(path: string): boolean {
    try {
      return deps.fs.statSync(path).isFile();
    } catch {
      return false;
    }
  }

  return { loadEvents, isFile };
}
