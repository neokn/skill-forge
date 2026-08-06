/** Primary adapter: `run_behavioral`'s CLI entry point. Port of
 * `run_behavioral.py`'s single-level argparse (`--cli`, `--runbook`/
 * `--eval-set` mutually exclusive, `--eval-id`, `--configuration`,
 * `--workspace`, `--run-number`, and the optional flags), `-h`/`--help`,
 * and the stdout/stderr + exit-code contract. Moved verbatim from the flat
 * `run_behavioral.ts` (behavior-pinned; do not "improve").
 *
 * The only side effects this command needs beyond argv parsing (loading
 * evals[] from a runbook or eval-set file, and running the eval) live
 * behind `RunBehavioralUseCase` in
 * `core/application/use-cases/run_behavioral.ts`. This adapter may only
 * import `core/**`/`shared/**` (never `composition/run_behavioral.ts`), so
 * it never constructs the real adapters/deps singleton itself:
 * `createMain(deps)` takes the wired `RunBehavioralUseCase` as an explicit
 * parameter -- plain dependency injection, no service-locator/mutable-slot
 * indirection. `composition/run_behavioral.ts` builds the real instance
 * and calls `createMain(...)` once, at wiring time, exporting the result
 * as `main`. */

import {
  assertDeclaredCarrier,
  assertFixtureExerciseDestination,
  pyJsonDumps,
  DEFAULT_TIMEOUT,
  type EvalSpec,
  type ExecuteRunResult,
} from "../../../../core/domain/run_behavioral";
import type { RunBehavioralUseCase } from "../../../../core/application/use-cases/run_behavioral";
import { validateEvals } from "../../../../core/application/services/runbook";
import { UsageError } from "../../../../shared/errors";

/** Signals a CLI-usage failure whose message is already on stderr; main()
 * turns this into exit code 2. Kept internal to this module -- callers of
 * executeRun() never see it. */
class CliUsageError extends Error {}

/** Signals `-h`/`--help` was seen where argparse would treat it as its own
 * option -- as opposed to appearing in the *value* slot of a preceding
 * option that still needs an argument, which is a different, exit-2 error
 * path (see `takeValue` in `parseCliArgs`). Caught separately from
 * `CliUsageError` in `main` so it exits 0 with help text instead of 2 with
 * an error line. */
class HelpRequested extends Error {}

// Configurations that mount a skill directory and therefore require
// --skill-dir at the CLI level. Mirrors (does not import -- a TS port of
// run_iteration.ts would import THIS module, so importing back would be
// circular) run_iteration's KNOWN_CONFIGURATIONS minus "without_skill",
// which mounts an intentionally empty discovery root. Without this gate, a
// with_skill/new_skill/old_skill repair run invoked without --skill-dir
// silently falls through executeRun()'s skillDir=null default and executes
// a baseline (skill-less) run filed under the with-skill label, corrupting
// the paired delta. executeRun() itself stays permissive (frozen
// contract) -- this is a main()-only usage gate; --configuration values
// outside this vocabulary (unknown names) are unaffected, same as before
// this fix.
const SKILL_DIR_REQUIRED_CONFIGURATIONS = new Set(["with_skill", "new_skill", "old_skill"]);

const PROG = "run_behavioral.ts";

const USAGE = `usage: ${PROG} [-h] --cli {claude,codex}
                         (--runbook RUNBOOK | --eval-set EVAL_SET) --eval-id
                         EVAL_ID --configuration CONFIGURATION --workspace
                         WORKSPACE --run-number RUN_NUMBER
                         [--skill-dir SKILL_DIR] [--model MODEL]
                         [--effort EFFORT] [--timeout TIMEOUT]
                         [--keep-sandbox] [--repo-root REPO_ROOT] [--stream]
                         [--override-executor]`;

/** Short, hand-written stand-in for argparse's auto-generated `-h`/`--help`
 * output. Not a byte-for-byte reproduction of argparse's usage-block
 * formatting (no pytest case pins that text -- only the exit code is a
 * documented contract, same rationale as check_trace.ts's argparse-level
 * error messages) but covers every flag so a human running `--help` gets
 * real use out of it. */
const HELP_TEXT = `${USAGE}

Hermetic single-run executor for one Tier 2/3 behavioral/pressure eval.

options:
  -h, --help            show this help message and exit
  --cli {claude,codex}  headless CLI to run the eval through
  --runbook RUNBOOK     runbook YAML path (evals[] source)
  --eval-set EVAL_SET   portable evals.json path (evals[] source)
  --eval-id EVAL_ID     evals[].id to run
  --configuration CONFIGURATION
                        e.g. with_skill / without_skill / new_skill /
                        old_skill
  --workspace WORKSPACE
                        iteration directory
  --run-number RUN_NUMBER
  --skill-dir SKILL_DIR
                        skill directory to mount; omit for a baseline run
  --model MODEL         model id for the CLI (platform-scoped)
  --effort EFFORT       reasoning-effort value for the CLI
  --timeout TIMEOUT     seconds before the executor is killed (default ${DEFAULT_TIMEOUT})
  --keep-sandbox        skip sandbox cleanup; print its path to stderr
  --repo-root REPO_ROOT
                        base directory for resolving this eval's fixture
                        files[] entries (default: cwd)
  --stream              live observability: mirror events into a per-run
                        run-<N>.live.jsonl (removed on success) and print
                        one-line event summaries to stderr
  --override-executor   force a hermetic cli-carrier run for a primary-arm
                        configuration even though the runbook declares
                        executor: subagent (results belong to the cli
                        stratum)`;

interface ParsedArgs {
  cli: string;
  runbook: string | null;
  evalSet: string | null;
  evalId: number;
  configuration: string;
  workspace: string;
  runNumber: number;
  skillDir: string | null;
  model: string | null;
  effort: string | null;
  timeout: number;
  keepSandbox: boolean;
  repoRoot: string | null;
  stream: boolean;
  overrideExecutor: boolean;
}

const INT_PATTERN = /^\s*[+-]?\d+\s*$/;

function parseCliArgs(argv: string[]): ParsedArgs {
  let cli: string | null = null;
  let runbook: string | null = null;
  let evalSet: string | null = null;
  let evalId: number | null = null;
  let configuration: string | null = null;
  let workspace: string | null = null;
  let runNumber: number | null = null;
  let skillDir: string | null = null;
  let model: string | null = null;
  let effort: string | null = null;
  let timeout = DEFAULT_TIMEOUT;
  let stream = false;
  let keepSandbox = false;
  let repoRoot: string | null = null;
  let overrideExecutor = false;

  let i = 0;
  while (i < argv.length) {
    const token = argv[i]!;

    // `-h`/`--help` only means "show help" when it's being examined here,
    // at the top of the loop, as its OWN token. A `-h`/`--help` sitting in
    // the *value* slot of a preceding option that still needs an argument
    // is never reached by this check: `takeValue` below rejects it as a
    // missing argument first (see `takeValue`'s own comment), matching
    // real argparse (`--cli -h` -> "expected one argument", never help).
    if (token === "-h" || token === "--help") {
      throw new HelpRequested();
    }

    if (!token.startsWith("--")) {
      // No positional arguments exist in this script's contract -- any
      // bare token (or a lone "-x") is unrecognized.
      throw new CliUsageError(`unrecognized arguments: ${token}`);
    }

    const eq = token.indexOf("=");
    const name = eq >= 0 ? token.slice(0, eq) : token;
    const inlineValue = eq >= 0 ? token.slice(eq + 1) : null;

    const takeValue = (): string => {
      if (inlineValue !== null) {
        i += 1;
        return inlineValue;
      }
      const next = argv[i + 1];
      // A missing next token, OR one that itself looks like another option
      // (starts with "-"). Deviation from real argparse: argparse special-
      // cases a value that merely *looks* like a negative number (e.g.
      // `--run-number -1` IS accepted as "-1" by real argparse, verified
      // empirically), which this simplified parser does not replicate --
      // same simplification `check_trace.ts` already established for this
      // port, untested by pytest and not exercised by documented usage
      // (eval ids/run numbers/timeouts are never negative in practice); see
      // the task report's Deviations section.
      if (next === undefined || next.startsWith("-")) {
        throw new CliUsageError(`argument ${name}: expected one argument`);
      }
      i += 2;
      return next;
    };

    switch (name) {
      case "--cli": {
        const value = takeValue();
        if (value !== "claude" && value !== "codex") {
          throw new CliUsageError(`argument --cli: invalid choice: '${value}' (choose from 'claude', 'codex')`);
        }
        cli = value;
        break;
      }
      case "--runbook": {
        if (evalSet !== null) {
          throw new CliUsageError("argument --runbook: not allowed with argument --eval-set");
        }
        runbook = takeValue();
        break;
      }
      case "--eval-set": {
        if (runbook !== null) {
          throw new CliUsageError("argument --eval-set: not allowed with argument --runbook");
        }
        evalSet = takeValue();
        break;
      }
      case "--eval-id": {
        const value = takeValue();
        if (!INT_PATTERN.test(value)) {
          throw new CliUsageError(`argument --eval-id: invalid int value: '${value}'`);
        }
        evalId = Number(value);
        break;
      }
      case "--configuration":
        configuration = takeValue();
        break;
      case "--workspace":
        workspace = takeValue();
        break;
      case "--run-number": {
        const value = takeValue();
        if (!INT_PATTERN.test(value)) {
          throw new CliUsageError(`argument --run-number: invalid int value: '${value}'`);
        }
        runNumber = Number(value);
        break;
      }
      case "--skill-dir":
        skillDir = takeValue();
        break;
      case "--model":
        model = takeValue();
        break;
      case "--effort":
        effort = takeValue();
        break;
      case "--timeout": {
        const value = takeValue();
        if (!INT_PATTERN.test(value)) {
          throw new CliUsageError(`argument --timeout: invalid int value: '${value}'`);
        }
        timeout = Number(value);
        break;
      }
      case "--keep-sandbox":
        if (inlineValue !== null) {
          throw new CliUsageError(`argument --keep-sandbox: ignored explicit argument '${inlineValue}'`);
        }
        keepSandbox = true;
        i += 1;
        break;
      case "--repo-root":
        repoRoot = takeValue();
        break;
      case "--stream":
        if (inlineValue !== null) {
          throw new CliUsageError(`argument --stream: ignored explicit argument '${inlineValue}'`);
        }
        stream = true;
        i += 1;
        break;
      case "--override-executor":
        if (inlineValue !== null) {
          throw new CliUsageError(`argument --override-executor: ignored explicit argument '${inlineValue}'`);
        }
        overrideExecutor = true;
        i += 1;
        break;
      default:
        throw new CliUsageError(`unrecognized arguments: ${token}`);
    }
  }

  const missing: string[] = [];
  if (cli === null) missing.push("--cli");
  if (evalId === null) missing.push("--eval-id");
  if (configuration === null) missing.push("--configuration");
  if (workspace === null) missing.push("--workspace");
  if (runNumber === null) missing.push("--run-number");
  if (missing.length > 0) {
    throw new CliUsageError(`the following arguments are required: ${missing.join(", ")}`);
  }
  if (runbook === null && evalSet === null) {
    throw new CliUsageError("one of the arguments --runbook --eval-set is required");
  }

  return {
    cli: cli!,
    runbook,
    evalSet,
    evalId: evalId!,
    configuration: configuration!,
    workspace: workspace!,
    runNumber: runNumber!,
    skillDir,
    model,
    effort,
    timeout,
    keepSandbox,
    repoRoot,
    stream,
    overrideExecutor,
  };
}

/** evals[] from --runbook (via the wired `loadRunbook` service) or
 * --eval-set (plain JSON, same field vocabulary), plus the loaded suite
 * itself (the fixture-exercise guard reads its target_skill). Throws
 * CliUsageError (message already printed to stderr) on a load/validation
 * failure. */
function loadEvals(
  deps: Pick<RunBehavioralUseCase, "loadRunbook" | "readTextFile">,
  args: ParsedArgs,
): { evals: EvalSpec[]; suite: Record<string, unknown> } {
  let suite: Record<string, unknown>;
  if (args.runbook) {
    try {
      suite = deps.loadRunbook(args.runbook);
    } catch (err) {
      // A missing/unreadable file surfaces as a Node fs error carrying a
      // `.code` (e.g. "ENOENT") -- Python's FileNotFoundError/OSError
      // equivalent. A validation failure loadRunbook() raises itself (bad
      // schema_version, not a mapping, ...) is a plain Error with no
      // `.code` -- Python's ValueError equivalent. Deviation: a malformed
      // (syntactically invalid) YAML document is ALSO a plain, code-less
      // Error here, so it lands in the "validation failure" branch below
      // instead of propagating uncaught the way Python's `yaml.YAMLError`
      // would (untested by pytest either way; see the task report).
      if (err && typeof err === "object" && "code" in err) {
        console.error(`ERROR: runbook not found: ${args.runbook}`);
      } else {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`ERROR: ${message}`);
      }
      throw new CliUsageError();
    }
  } else {
    try {
      const text = deps.readTextFile(args.evalSet!);
      suite = JSON.parse(text) as Record<string, unknown>;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`ERROR: failed to read eval set ${args.evalSet}: ${message}`);
      throw new CliUsageError();
    }
    // The runbook carrier got this inside loadRunbook; the portable eval-set
    // carrier has no such gate, and schemas.md gives the two an identical
    // field contract -- so validate here rather than leaving one authoring
    // surface guarded and the other not.
    const evalsRaw = suite["evals"];
    if (evalsRaw !== undefined && evalsRaw !== null) {
      try {
        validateEvals(evalsRaw, `eval set ${args.evalSet}`);
      } catch (err) {
        console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
        throw new CliUsageError();
      }
    }
  }
  const evals = suite["evals"];
  return { evals: Array.isArray(evals) ? (evals as EvalSpec[]) : [], suite };
}

/** Builds `main(argv)`, closing over the already-wired `RunBehavioralUseCase`
 * (`loadRunbook`/`readTextFile`/`executeRun`, all already bound to the real
 * adapters/deps singleton by `composition/run_behavioral.ts` -- `executeRun`
 * specifically as a late-bound `deps.executeRun` read, see that interface
 * member's own doc comment). Plain dependency injection: `deps` is an
 * ordinary function parameter, not a service-locator or a slot this module
 * writes into. The composition module calls `createMain(deps)` exactly
 * once, at wiring time, and exports the returned function as `main`.
 *
 * `argv` excludes the bun executable and script path (matching the
 * entry-point convention shared across this port). */
export function createMain(deps: RunBehavioralUseCase): (argv: string[]) => Promise<number> {
  return async function main(argv: string[]): Promise<number> {
    let args: ParsedArgs;
    try {
      args = parseCliArgs(argv);
    } catch (error) {
      if (error instanceof HelpRequested) {
        console.log(HELP_TEXT);
        return 0;
      }
      if (error instanceof CliUsageError) {
        console.error(USAGE);
        console.error(`${PROG}: error: ${error.message}`);
        return 2;
      }
      throw error;
    }

    if (SKILL_DIR_REQUIRED_CONFIGURATIONS.has(args.configuration) && !args.skillDir) {
      console.error(`ERROR: configuration '${args.configuration}' requires --skill-dir`);
      return 2;
    }

    let evals: EvalSpec[];
    let suite: Record<string, unknown>;
    try {
      ({ evals, suite } = loadEvals(deps, args));
    } catch {
      return 2;
    }

    // Executor-carrier guard (runbook mode only -- an eval-set declares no
    // carrier): under `executor: subagent` this hermetic executor serves
    // only baseline arms; refuse a primary-arm configuration BEFORE any
    // workspace content is written. --override-executor forces the run.
    if (args.runbook) {
      try {
        assertDeclaredCarrier(suite["executor"], args.configuration, args.overrideExecutor);
      } catch (err) {
        if (err instanceof UsageError) {
          console.error(`ERROR: ${err.message}`);
          return 2;
        }
        throw err;
      }
    }

    // Fixture-exercise guard: refuse BEFORE any executor is spawned or any
    // workspace content written. Covers both the suite's own target_skill
    // (runbook mode; a portable eval-set may carry one too) and an explicit
    // --skill-dir pointing into runbooks/fixtures/.
    try {
      const cwd = process.cwd();
      const repoRootRaw = args.repoRoot ? args.repoRoot : cwd;
      const targetSkill = (suite["target_skill"] as string | null | undefined) ?? null;
      assertFixtureExerciseDestination(targetSkill, args.workspace, repoRootRaw, cwd);
      assertFixtureExerciseDestination(args.skillDir, args.workspace, repoRootRaw, cwd);
    } catch (err) {
      if (err instanceof UsageError) {
        console.error(`ERROR: ${err.message}`);
        return 2;
      }
      throw err;
    }

    const evalSpec = evals.find((e) => e.id === args.evalId) ?? null;
    if (evalSpec === null) {
      // Name what IS selectable: the suite is validated by now, so an
      // unmatched id is a plain typo and the available ids are the answer.
      const available = evals.map((e) => e.id);
      console.error(
        `ERROR: eval id ${args.evalId} not found in evals[]` +
          (available.length > 0 ? ` (available: ${available.join(", ")})` : " (evals[] is empty)"),
      );
      return 2;
    }

    let result: ExecuteRunResult;
    try {
      result = await deps.executeRun({
        cli: args.cli,
        evalSpec,
        configuration: args.configuration,
        workspace: args.workspace,
        runNumber: args.runNumber,
        skillDir: args.skillDir ? args.skillDir : null,
        model: args.model,
        effort: args.effort,
        timeout: args.timeout,
        keepSandbox: args.keepSandbox,
        repoRoot: args.repoRoot ? args.repoRoot : null,
        stream: args.stream,
      });
    } catch (err) {
      // executeRun() itself now converts its own post-collectEvents failures
      // into the normal result object; this is a defense-in-depth backstop
      // for anything else that could still throw (e.g. a malformed eval_spec,
      // a permissions error creating the eval dir) -- never a bare stack
      // trace for what is, from the caller's point of view, just another
      // harness-level failure.
      const error = err instanceof Error ? err : new Error(String(err));
      console.error(`ERROR: harness failure: unexpected error: ${error.constructor?.name ?? "Error"}: ${error.message}`);
      return 2;
    }

    if (result.status === "ok") {
      console.log(pyJsonDumps(result));
      return 0;
    }

    console.error(`ERROR: harness failure: ${result.reason} (${result.failure_dir})`);
    console.log(pyJsonDumps(result));
    return 2;
  };
}
