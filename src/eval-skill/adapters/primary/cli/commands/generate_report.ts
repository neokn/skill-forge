/** Primary adapter: `generate_report`'s CLI entry point. Port of
 * `generate_report.py`'s `main` — argv parsing and the stdout/stderr +
 * exit-code contract. Moved verbatim from the flat `generate_report.ts`
 * (behavior-pinned; do not "improve"), including its output-call idiom,
 * which does NOT uniformly use `console.*` the way `check_trace`'s does:
 *   - `-h`/`--help` -> `process.stdout.write(HELP_TEXT)` (HELP_TEXT already
 *     ends in a newline)
 *   - every argv-error path, and the "Report written to ..." notice
 *     -> `process.stderr.write(...)` (each string already has its own
 *     trailing `\n`)
 *   - the HTML report itself, when no `-o`/`--output` was given
 *     -> `console.log(htmlOutput)` (relies on `console.log`'s own added
 *     `\n`)
 * Swapping any of these for `console.error`/`process.stdout.write` would
 * change the emitted bytes (an extra or missing trailing newline), so each
 * call site is preserved exactly as in the original — this module also
 * does NOT reuse check_trace's `HelpRequested`/`CliUsageError` exception
 * structure; the original handles `-h` and argument errors with inline
 * `return 0`/`return 2`, and that shape moves verbatim too.
 *
 * The only side effects this command needs are reading the input JSON and
 * writing the output HTML file, both behind
 * `core/application/use-cases/generate_report.ts`'s `GenerateReportUseCase`.
 * This adapter may only import `core/**`/`shared/**` (never
 * `composition/generate_report.ts`), so it never constructs the real
 * adapter itself: `createMain(deps)` takes the wired `GenerateReportUseCase`
 * as an explicit parameter — plain dependency injection, no
 * service-locator/mutable-slot indirection. `composition/generate_report.ts`
 * builds the real instance and calls `createMain(...)` once, at wiring
 * time, exporting the result as `main`. */

import { generateHtml } from "../../../../core/domain/generate_report";
import type { GenerateReportUseCase } from "../../../../core/application/use-cases/generate_report";

const PROG = "generate_report.ts";
const USAGE = `usage: ${PROG} [-h] [-o OUTPUT] [--skill-name SKILL_NAME] input`;
const HELP_TEXT = `${USAGE}

Generate HTML report from run_loop output

positional arguments:
  input                 Path to JSON output from run_loop.ts (or - for stdin)

options:
  -h, --help            show this help message and exit
  -o OUTPUT, --output OUTPUT
                        Output HTML file (default: stdout)
  --skill-name SKILL_NAME
                        Skill name to include in the report title
`;

/** Builds `main(argv)`, closing over the already-wired
 * `GenerateReportUseCase` (real `loadReportData`/`writeReport`, bound to
 * the real fs adapter by `composition/generate_report.ts`). Plain
 * dependency injection: `deps` is an ordinary function parameter, not a
 * service-locator or a slot this module writes into. The composition
 * module calls `createMain(deps)` exactly once, at wiring time, and
 * exports the returned function as `main`.
 *
 * Port of `generate_report.main()`. Flags: positional `input` (path, or
 * "-" for stdin), `-o`/`--output` (HTML file; default stdout),
 * `--skill-name`. Argument errors (missing/duplicate positional, unknown
 * flag, or a flag missing its value) print a usage message to stderr and
 * return exit code 2 — matching argparse's exit code (the exact banner
 * text is not pinned by any Python test; see the report's concerns
 * section). File-not-found and invalid-JSON are left to throw unwrapped
 * (mirroring Python's uncaught `FileNotFoundError`/`json.JSONDecodeError`
 * traceback, which also exits with status 1). */
export function createMain(deps: GenerateReportUseCase): (argv: string[]) => Promise<number> {
  return async function main(argv: string[]): Promise<number> {
    let output: string | null = null;
    let skillName = "";
    const positionals: string[] = [];

    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (arg === "-h" || arg === "--help") {
        process.stdout.write(HELP_TEXT);
        return 0;
      } else if (arg === "-o" || arg === "--output") {
        // Consume the next token as this flag's value, but only if one is
        // actually present and doesn't itself look like another flag (e.g.
        // `-o --skill-name in.json` must NOT silently swallow
        // `--skill-name` as -o's value) — matches argparse's `error:
        // argument -o/--output: expected one argument` + exit 2 for this
        // shape.
        const value = argv[i + 1];
        if (value === undefined || value.startsWith("-")) {
          process.stderr.write(`${USAGE}\n${PROG}: error: argument -o/--output: expected one argument\n`);
          return 2;
        }
        i++;
        output = value;
      } else if (arg.startsWith("--output=")) {
        output = arg.slice("--output=".length);
      } else if (arg.startsWith("-o") && arg.length > 2) {
        // Concatenated short-flag form: `-oVALUE` (argparse accepts this
        // for single-character options, e.g. `-o/tmp/out.html`).
        output = arg.slice(2);
      } else if (arg === "--skill-name") {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith("-")) {
          process.stderr.write(`${USAGE}\n${PROG}: error: argument --skill-name: expected one argument\n`);
          return 2;
        }
        i++;
        skillName = value;
      } else if (arg.startsWith("--skill-name=")) {
        skillName = arg.slice("--skill-name=".length);
      } else if (arg !== "-" && arg.startsWith("-")) {
        process.stderr.write(`${USAGE}\n${PROG}: error: unrecognized arguments: ${arg}\n`);
        return 2;
      } else {
        positionals.push(arg);
      }
    }

    if (positionals.length === 0) {
      process.stderr.write(`${USAGE}\n${PROG}: error: the following arguments are required: input\n`);
      return 2;
    }
    if (positionals.length > 1) {
      process.stderr.write(
        `${USAGE}\n${PROG}: error: unrecognized arguments: ${positionals.slice(1).join(" ")}\n`,
      );
      return 2;
    }
    const input = positionals[0]!;

    const data = deps.loadReportData(input);

    const htmlOutput = generateHtml(data, false, skillName);

    if (output) {
      deps.writeReport(output, htmlOutput);
      process.stderr.write(`Report written to ${output}\n`);
    } else {
      console.log(htmlOutput);
    }
    return 0;
  };
}
