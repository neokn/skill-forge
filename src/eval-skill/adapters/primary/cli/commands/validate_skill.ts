/** Primary adapter: `validate_skill`'s CLI entry point. Port of
 * `validate_skill.py`'s `main` -- argv parsing and the stdout + exit-code
 * contract. Moved verbatim from the flat `validate_skill.ts` (behavior-
 * pinned; do not "improve").
 *
 * `main`'s CLI surface is deliberately NOT argparse-shaped: the Python
 * script hand-parses `sys.argv` (`args = [a for a in argv[1:] if a !=
 * "--json"]`) with no `-h`/`--help` special-casing at all -- passing `-h` is
 * treated as the positional skill-dir argument, same as any other string,
 * and fails as `skill.not_found` like any other nonexistent path (verified
 * against a live run of validate_skill.py). Global constraint 12 ("-h/--help
 * must be implemented") is scoped to argparse-based scripts; adding help
 * handling here would be a genuine 1:1 parity break against Python, which
 * constraint 1 says wins on conflict. Every print in the Python script goes
 * to stdout, including the usage line on the "wrong number of positional
 * args" path -- there is no stderr output anywhere in this script, verified
 * against a live run with stderr redirected away.
 *
 * The only side effect this command needs is `lintSkill`, which lives in
 * `core/application/use-cases/validate_skill.ts`. This adapter may only
 * import `core/**`/`shared/**` (never `composition/validate_skill.ts`), so
 * it never constructs the real adapters itself: `createMain(deps)` takes
 * the wired `ValidateSkillUseCase` as an explicit parameter -- plain
 * dependency injection, no service-locator/mutable-slot indirection.
 * `composition/validate_skill.ts` builds the real instance and calls
 * `createMain(...)` once, at wiring time, exporting the result as
 * `main`. */

import { buildReport } from "../../../../core/domain/validate_skill";
import type { ValidateSkillUseCase } from "../../../../core/application/use-cases/validate_skill";

/** `json.dumps(value, indent=2, sort_keys=True)` with Python's default
 * `ensure_ascii=True`: every code UNIT outside printable ASCII (0x20-0x7E)
 * is escaped as `\uXXXX`, lowercase hex. `JSON.stringify` never does this
 * on its own (it emits literal UTF-8/UTF-16), which would otherwise leave
 * any non-ASCII content interpolated into a message (a ref, a filename, a
 * `name`, the skill-dir path itself) un-escaped and byte-different from
 * Python's `--json` output. `JSON.stringify` already escapes 0x00-0x1F and
 * `"`/`\` with the standard short forms (`\n`, `\t`, ...) or `\u00XX`, so
 * the only remaining literal bytes in its output are printable ASCII, DEL
 * (0x7F), and anything >= 0x80 -- none of which can collide with an
 * existing escape sequence (those are themselves all ASCII), so a plain
 * global replace over the already-stringified text is safe. Iterating by
 * UTF-16 code UNIT (no `u` regex flag) rather than by code point is
 * intentional: it reproduces Python's own surrogate-pair escaping for
 * astral characters (e.g. an emoji becomes two `\uXXXX` escapes, matching
 * `json.dumps`'s output byte-for-byte) instead of emitting one escape per
 * code point. Boundary (0x7F and the 0x20-0x7E range) verified against a
 * live `python3 -c "import json; json.dumps(...)"` run. Only `main` below
 * needs this, so it lives here rather than in core. */
const NON_ASCII_UNIT_PATTERN = new RegExp(
  "[" + String.fromCharCode(0x7f) + "-" + String.fromCharCode(0xffff) + "]",
  "g",
);

function jsonDumpsAscii(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(NON_ASCII_UNIT_PATTERN, (ch: string) => {
    const hex = ch.charCodeAt(0).toString(16).padStart(4, "0");
    return String.fromCharCode(0x5c) + "u" + hex;
  });
}

/** Builds `main(argv)`, closing over the already-wired `ValidateSkillUseCase`
 * (real `lintSkill`, bound to the real fs/yaml adapters by
 * `composition/validate_skill.ts`). Plain dependency injection: `deps` is an
 * ordinary function parameter, not a service-locator or a slot this module
 * writes into. `composition/validate_skill.ts` calls `createMain(deps)`
 * exactly once, at wiring time, and exports the returned function as
 * `main`.
 *
 * `argv` excludes the bun executable and script path (the port's
 * entry-point convention), matching Python's own `argv[1:]` slice off
 * `sys.argv` (whose `[0]` is the script path). No `-h`/`--help` handling --
 * see the module doc comment. */
export function createMain(deps: ValidateSkillUseCase): (argv: string[]) => Promise<number> {
  return async function main(argv: string[]): Promise<number> {
    const args = argv.filter((a) => a !== "--json");
    const asJson = argv.includes("--json");
    if (args.length !== 1) {
      console.log("Usage: bun src/eval-skill/cli.ts validate-skill <path-to-skill-dir> [--json]");
      return 1;
    }

    const results = deps.lintSkill(args[0]!);
    const failed = results.some((r) => r.level === "FAIL");

    if (asJson) {
      console.log(jsonDumpsAscii(buildReport(results)));
    } else {
      for (const { level, message } of results) {
        console.log(`${level}: ${message}`);
      }
      console.log("");
      console.log(failed ? "Result: FAIL" : "Result: PASS");
    }

    return failed ? 1 : 0;
  };
}
