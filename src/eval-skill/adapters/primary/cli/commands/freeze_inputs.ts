/** Primary adapter: `freeze_inputs`'s CLI entry point. Port of
 * `freeze_inputs.py`'s `main` — argv parsing, `-h`/`--help`, and the
 * stdout/stderr + exit-code contract. Moved verbatim from the flat
 * `freeze_inputs.ts` (behavior-pinned; do not "improve").
 *
 *   write --workspace <dir> <path>...   Hash every file under each path and
 *                                       write <workspace>/input-hashes.sha256.
 *   check --workspace <dir>              Recompute each manifest entry's
 *                                       hash and print one line per file.
 *
 * Exit codes: 0 = write succeeded / check found everything OK; 1 = check
 * found at least one MISMATCH or MISSING; 2 = harness failure (manifest
 * absent for check, bad input path for write, or a malformed manifest
 * line).
 *
 * All side effects this command needs (directory walking, hashing,
 * manifest read/write) live in
 * `core/application/use-cases/freeze_inputs.ts`. This adapter may only
 * import `core/**`/`shared/**` (never `composition/freeze_inputs.ts`), so
 * it never constructs the real adapters itself: `createMain(deps)` takes
 * the wired `FreezeInputsUseCase` as an explicit parameter — plain
 * dependency injection, no service-locator/mutable-slot indirection.
 * `composition/freeze_inputs.ts` builds the real instance and calls
 * `createMain(...)` once, at wiring time, exporting the result as
 * `main`. */

import type { FreezeInputsUseCase } from "../../../../core/application/use-cases/freeze_inputs";
import { pyRepr } from "../../../../shared/py";

// ---------------------------------------------------------------------------
// CLI argument parsing (moved verbatim from the flat freeze_inputs.ts)

type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** True when a value-taking flag's next token is missing, or is itself
 * flag-shaped (starts with `-`). Either case must take argparse's
 * `expected one argument` error path (exit 2) rather than silently
 * swallowing a `-`-prefixed token as the flag's value — see global
 * constraint 16 (the `-o --skill-name` lesson from an earlier review
 * round). Known, accepted deviation from full `argparse` semantics: real
 * `argparse` special-cases a lone `-` and negative-number-shaped tokens
 * (e.g. `-5`) as acceptable values; this project's global convention
 * (constraint 16) treats every `-`-prefixed token uniformly, which is a
 * simplification, not a bug — `--workspace` values are filesystem paths,
 * and a workspace path starting with `-` is not a realistic input. */
function isMissingFlagValue(value: string | undefined): boolean {
  return value === undefined || value.startsWith("-");
}

function parseWriteArgs(rest: string[]): ParseResult<{ workspace: string; paths: string[] }> {
  let workspace: string | null = null;
  const paths: string[] = [];
  let i = 0;
  while (i < rest.length) {
    const token = rest[i]!;
    if (token === "--workspace") {
      const value = rest[i + 1];
      if (isMissingFlagValue(value)) {
        return { ok: false, error: "argument --workspace: expected one argument" };
      }
      workspace = value!;
      i += 2;
      continue;
    }
    if (token.startsWith("--workspace=")) {
      workspace = token.slice("--workspace=".length);
      i += 1;
      continue;
    }
    if (token.startsWith("--")) {
      return { ok: false, error: `unrecognized arguments: ${token}` };
    }
    paths.push(token);
    i += 1;
  }
  if (workspace === null) {
    return { ok: false, error: "the following arguments are required: --workspace" };
  }
  if (paths.length === 0) {
    return { ok: false, error: "the following arguments are required: paths" };
  }
  return { ok: true, value: { workspace, paths } };
}

function parseCheckArgs(rest: string[]): ParseResult<{ workspace: string }> {
  let workspace: string | null = null;
  const extras: string[] = [];
  let i = 0;
  while (i < rest.length) {
    const token = rest[i]!;
    if (token === "--workspace") {
      const value = rest[i + 1];
      if (isMissingFlagValue(value)) {
        return { ok: false, error: "argument --workspace: expected one argument" };
      }
      workspace = value!;
      i += 2;
      continue;
    }
    if (token.startsWith("--workspace=")) {
      workspace = token.slice("--workspace=".length);
      i += 1;
      continue;
    }
    extras.push(token);
    i += 1;
  }
  if (workspace === null) {
    return { ok: false, error: "the following arguments are required: --workspace" };
  }
  if (extras.length > 0) {
    return { ok: false, error: `unrecognized arguments: ${extras.join(" ")}` };
  }
  return { ok: true, value: { workspace } };
}

const TOP_LEVEL_USAGE = "usage: freeze_inputs.ts [-h] {write,check} ...";
const WRITE_USAGE = "usage: freeze_inputs.ts write [-h] --workspace WORKSPACE paths [paths ...]";
const CHECK_USAGE = "usage: freeze_inputs.ts check [-h] --workspace WORKSPACE";

/** True when `tokens` contains a bare `-h`/`--help` in *option position* —
 * i.e. not consumed as the value of a preceding flag in `valueFlags`
 * (matched by exact token, or by an inline `<flag>=value` form, neither of
 * which ever inspects its value for `-h`/`--help`). Mirrors argparse: help
 * is recognized anywhere among a (sub)parser's own tokens and short-circuits
 * immediately (before required-argument validation), but a flag's own value
 * position must never be misread as another flag — see global constraint 12
 * (help must be implemented everywhere) and the constraint-16 lesson (a
 * value-position token, e.g. after `--workspace`, is never re-interpreted as
 * a flag). Confirmed against the real `freeze_inputs.py` binary: `write
 * --workspace -h somefile` does NOT trigger help — `-h` right after
 * `--workspace` is rejected as a flag-shaped value (`expected one argument`,
 * exit 2), which is exactly what this scan plus `isMissingFlagValue`
 * reproduces together (the scan skips it as a value slot; parsing then
 * rejects it for looking like a flag). */
function scanForHelp(tokens: string[], valueFlags: string[]): boolean {
  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (valueFlags.includes(token)) {
      i += 2; // this flag's value slot is never inspected for -h/--help
      continue;
    }
    if (valueFlags.some((flag) => token.startsWith(`${flag}=`))) {
      i += 1; // inline value (`--workspace=x`); nothing extra consumed
      continue;
    }
    if (token === "-h" || token === "--help") {
      return true;
    }
    i += 1;
  }
  return false;
}

// ---------------------------------------------------------------------------
// main

/** Builds `main(argv)`, closing over the already-wired `FreezeInputsUseCase`
 * (real hashing/fs/env, bound to the real adapters by
 * `composition/freeze_inputs.ts`). Plain dependency injection: `deps` is an
 * ordinary function parameter, not a service-locator or a slot this module
 * writes into. The composition module calls `createMain(deps)` exactly
 * once, at wiring time, and exports the returned function as `main`. */
export function createMain(deps: FreezeInputsUseCase): (argv: string[]) => Promise<number> {
  return async function main(argv: string[]): Promise<number> {
    const [command, ...rest] = argv;

    if (command === "-h" || command === "--help") {
      console.log(TOP_LEVEL_USAGE);
      return 0;
    }

    if (command === "write") {
      if (scanForHelp(rest, ["--workspace"])) {
        console.log(WRITE_USAGE);
        return 0;
      }
      const parsed = parseWriteArgs(rest);
      if (!parsed.ok) {
        console.error(`freeze_inputs.ts write: error: ${parsed.error}`);
        return 2;
      }
      const result = await deps.writeManifest(parsed.value.workspace, parsed.value.paths);
      if (!result.ok) {
        console.error(`ERROR: ${result.message}`);
        return 2;
      }
      console.log(`Wrote ${result.count} file hash(es) to ${result.manifestPath}`);
      return 0;
    }

    if (command === "check") {
      if (scanForHelp(rest, ["--workspace"])) {
        console.log(CHECK_USAGE);
        return 0;
      }
      const parsed = parseCheckArgs(rest);
      if (!parsed.ok) {
        console.error(`freeze_inputs.ts check: error: ${parsed.error}`);
        return 2;
      }
      const outcome = await deps.checkManifest(parsed.value.workspace);
      if (outcome.kind === "manifest-not-found") {
        console.error(`ERROR: manifest not found: ${outcome.manifestPath}`);
        return 2;
      }
      for (const lineOutcome of outcome.lineOutcomes) {
        if (lineOutcome.kind === "ok") {
          console.log(`OK ${lineOutcome.relPath}`);
        } else if (lineOutcome.kind === "mismatch") {
          console.log(`MISMATCH ${lineOutcome.relPath}`);
        } else {
          console.log(`MISSING ${lineOutcome.relPath}`);
        }
      }
      if (outcome.kind === "malformed") {
        console.error(`ERROR: malformed manifest line ${outcome.lineno}: ${pyRepr(outcome.rawLine)}`);
        return 2;
      }
      return outcome.allOk ? 0 : 1;
    }

    if (command === undefined) {
      console.error("freeze_inputs.ts: error: the following arguments are required: command");
      return 2;
    }
    console.error(
      `freeze_inputs.ts: error: argument command: invalid choice: ${pyRepr(command)} (choose from 'write', 'check')`,
    );
    return 2;
  };
}
