/** Primary adapter: `improve_description`'s CLI entry point. Port of
 * `improve_description.py`'s `main` — argv parsing, `-h`/`--help`, and the
 * stdout/stderr + exit-code contract. Moved verbatim from the flat
 * `improve_description.ts` (behavior-pinned; do not "improve").
 *
 * The only side effects this command needs (SKILL.md existence probe,
 * eval-results/history JSON reads, `parseSkillMd`, and the full
 * `improveDescription` call) live behind `ImproveDescriptionUseCase` in
 * `core/application/use-cases/improve_description.ts`. This adapter may only
 * import `core/**`/`shared/**` (never `composition/improve_description.ts`),
 * so it never constructs the real adapters/deps singleton itself:
 * `createMain(deps)` takes the wired `ImproveDescriptionUseCase` as an
 * explicit parameter — plain dependency injection, no service-locator/
 * mutable-slot indirection. `composition/improve_description.ts` builds the
 * real instance and calls `createMain(...)` once, at wiring time,
 * exporting the result as `main`. */

import { CLI_NAMES, type CliName } from "../../../../core/application/services/executors/index";
import type { ImproveDescriptionUseCase } from "../../../../core/application/use-cases/improve_description";
import { toPythonJson } from "../../../../core/domain/improve_description";

// ---------------------------------------------------------------------------
// CLI argument parsing (argparse port)

interface ParsedCliArgs {
  evalResults: string;
  skillPath: string;
  history: string | null;
  model: string;
  cli: CliName;
  verbose: boolean;
}

class CliUsageError extends Error {}

/** Signals `-h`/`--help` was seen where argparse would treat it as its own
 * option -- as opposed to appearing in the *value* slot of a preceding
 * option that still needs an argument, which is a different, exit-2 error
 * path (see `takeValue` below). Caught separately from `CliUsageError` in
 * `main` so it exits 0 with help text instead of 2 with an error line. */
class HelpRequested extends Error {}

/** Short, hand-written stand-in for argparse's auto-generated `-h`/`--help`
 * output. Not a byte-for-byte reproduction of argparse's usage-block
 * formatting (no pytest case pins that text -- only the exit code is a
 * documented contract) but covers every flag so a human running `--help`
 * gets real use out of it. */
const HELP_TEXT = `usage: improve_description.ts [-h] --eval-results EVAL_RESULTS --skill-path
                               SKILL_PATH [--history HISTORY] --model MODEL
                               --cli {claude,codex} [--verbose]

Improve a skill description based on eval results

options:
  -h, --help            show this help message and exit
  --eval-results EVAL_RESULTS
                        Path to eval results JSON (from run_eval.ts)
  --skill-path SKILL_PATH
                        Path to skill directory
  --history HISTORY     Path to history JSON (previous attempts)
  --model MODEL         Model for improvement
  --cli {claude,codex}  Headless CLI for the improvement call (required)
  --verbose             Print thinking to stderr`;

function parseCliArgs(argv: string[]): ParsedCliArgs {
  let evalResults: string | null = null;
  let skillPath: string | null = null;
  let history: string | null = null;
  let model: string | null = null;
  let cli: CliName | null = null;
  let verbose = false;

  let i = 0;
  while (i < argv.length) {
    const token = argv[i]!;

    // `-h`/`--help` only means "show help" when it's being examined here,
    // at the top of the loop, as its OWN token -- a `-h`/`--help` sitting
    // in the *value* slot of a preceding option (`--model -h`) is never
    // reached by this check at all: `takeValue` below consumes it via
    // `i += 2` before the loop ever loops back around to inspect it, and
    // -- per argparse's own behavior -- a value slot that looks like
    // another option string is instead rejected as a missing argument (see
    // `takeValue`), never treated as help.
    if (token === "-h" || token === "--help") {
      throw new HelpRequested();
    }

    // This parser has no positional arguments at all (unlike e.g.
    // check_trace.py's `events_path`), so any token that isn't a `--flag`
    // is unrecognized -- there is no positional slot to fall into.
    if (!token.startsWith("--")) {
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
      // (starts with "-") must not be silently consumed as this option's
      // value -- argparse itself raises "expected one argument" for both,
      // rather than treating e.g. `--model -h` as the value "-h".
      if (next === undefined || next.startsWith("-")) {
        throw new CliUsageError(`argument ${name}: expected one argument`);
      }
      i += 2;
      return next;
    };

    switch (name) {
      case "--eval-results":
        evalResults = takeValue();
        break;
      case "--skill-path":
        skillPath = takeValue();
        break;
      case "--history":
        history = takeValue();
        break;
      case "--model":
        model = takeValue();
        break;
      case "--cli": {
        const value = takeValue();
        if (value !== "claude" && value !== "codex") {
          throw new CliUsageError(`argument --cli: invalid choice: '${value}' (choose from ${CLI_NAMES.map((n) => `'${n}'`).join(", ")})`);
        }
        cli = value;
        break;
      }
      case "--verbose":
        if (inlineValue !== null) {
          throw new CliUsageError(`argument --verbose: ignored explicit argument '${inlineValue}'`);
        }
        verbose = true;
        i += 1;
        break;
      default:
        throw new CliUsageError(`unrecognized arguments: ${token}`);
    }
  }

  // Matches argparse's actual behavior: ALL missing required arguments are
  // collected into one error message, comma-separated, in add_argument
  // order -- not reported one at a time.
  const missing: string[] = [];
  if (evalResults === null) missing.push("--eval-results");
  if (skillPath === null) missing.push("--skill-path");
  if (model === null) missing.push("--model");
  if (cli === null) missing.push("--cli");
  if (missing.length > 0) {
    throw new CliUsageError(`the following arguments are required: ${missing.join(", ")}`);
  }

  return { evalResults: evalResults!, skillPath: skillPath!, history, model: model!, cli: cli!, verbose };
}

// ---------------------------------------------------------------------------
// main

/** Builds `main(argv)`, closing over the already-wired
 * `ImproveDescriptionUseCase` (real fs reads, `parseSkillMd`, and
 * `improveDescription` — all bound to the real adapters/deps singleton by
 * `composition/improve_description.ts`). Plain dependency injection: `deps`
 * is an ordinary function parameter, not a service-locator or a slot this
 * module writes into. The composition module calls `createMain(deps)`
 * exactly once, at wiring time, and exports the returned function as `main`.
 *
 * `argv` excludes the bun executable and script path (matching the
 * entry-point convention shared across this port). */
export function createMain(deps: ImproveDescriptionUseCase): (argv: string[]) => Promise<number> {
  return async function main(argv: string[]): Promise<number> {
    let args: ParsedCliArgs;
    try {
      args = parseCliArgs(argv);
    } catch (error) {
      if (error instanceof HelpRequested) {
        console.log(HELP_TEXT);
        return 0;
      }
      if (error instanceof CliUsageError) {
        console.error(`improve_description.ts: error: ${error.message}`);
        return 2;
      }
      throw error;
    }

    if (!deps.skillMdExists(args.skillPath)) {
      console.error(`Error: No SKILL.md found at ${args.skillPath}`);
      return 1;
    }

    const evalResults = deps.loadEvalResults(args.evalResults);
    const history: Record<string, unknown>[] = args.history ? deps.loadHistory(args.history) : [];

    const [name, , content] = deps.parseSkillMd(args.skillPath);
    const currentDescription = evalResults.description;

    if (args.verbose) {
      console.error(`Current: ${currentDescription}`);
      console.error(`Score: ${evalResults.summary.passed}/${evalResults.summary.total}`);
    }

    const newDescription = await deps.improveDescription(name, content, currentDescription, evalResults, history, args.model, args.cli);

    if (args.verbose) {
      console.error(`Improved: ${newDescription}`);
    }

    // Output as JSON with both the new description and updated history
    const output = {
      cli: args.cli,
      description: newDescription,
      history: [
        ...history,
        {
          description: currentDescription,
          passed: evalResults.summary.passed,
          failed: evalResults.summary.failed,
          total: evalResults.summary.total,
          results: evalResults.results,
        },
      ],
    };
    console.log(toPythonJson(output));

    return 0;
  };
}
