/** `eval-skill init-runbook` — scaffolds a starter `runbooks/<id>.yaml` for
 * an existing skill (the eval side of the create-skill/eval-skill
 * "consumer mirror" bootstrap; see `skills/init-eval-infra/SKILL.md`, which
 * pairs this with `create-skill validate-mounts --fix`).
 *
 * A single composition-layer file, no domain/use-case/adapter split:
 * `src/eval-skill/ARCHITECTURE.md`'s dependency table lets `composition/**`
 * import `node:*` directly, and "a new command adds a composition module...
 * never a root file" names the module itself as the minimal contract — this
 * command's logic (path checks, a string template, one file write) has no
 * process-spawning or measurement pipeline to hide behind a port, unlike
 * its 13 siblings. */

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve as resolvePath } from "node:path";

/** A safe, single-segment name: no path separators, and not a `.`/`..`
 * traversal component. Used for both `skill_name` (read: `skills/<name>`)
 * and `--id` (write: `runbooks/<id>.yaml`) — the latter feeds a file path,
 * so it gets the same guard even though it's never resolved against an
 * existing directory. */
export function isValidName(name: string): boolean {
  if (name === "") return false;
  if (name.includes("/") || name.includes("\\")) return false;
  if (name === "." || name === "..") return false;
  return true;
}

const ALLOWED_TIERS = [0, 1, 2, 3];

/** Parses a comma-separated tier list (e.g. `"0,1"`), de-duped and sorted
 * ascending. Prints `[ERROR]`/`Allowed:` and returns `null` on an invalid or
 * empty entry, matching `parseResources`'s print-then-return-null
 * convention in `src/create-skill/init_skill.ts`. */
export function parseTiers(raw: string): number[] | null {
  const parts = raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");

  if (parts.length === 0) {
    console.log("[ERROR] No tiers provided.");
    return null;
  }

  const invalid: string[] = [];
  const valid = new Set<number>();
  for (const part of parts) {
    const n = Number(part);
    if (!/^[0-9]+$/.test(part) || !ALLOWED_TIERS.includes(n)) {
      if (!invalid.includes(part)) invalid.push(part);
      continue;
    }
    valid.add(n);
  }

  if (invalid.length > 0) {
    console.log(`[ERROR] Unknown tier(s): ${invalid.join(", ")}`);
    console.log(`   Allowed: ${ALLOWED_TIERS.join(", ")}`);
    return null;
  }

  return [...valid].sort((a, b) => a - b);
}

/** Builds the starter `runbooks/<id>.yaml` content: real values for `id`
 * and `target_skill`, fixed defaults for everything this command doesn't
 * expose as a flag (matching both existing runbooks in this repo --
 * `runbooks/create-skill.yaml`/`runbooks/eval-skill.yaml`), and `TODO`
 * placeholders for the eval content itself, which a scaffold can't
 * responsibly author. */
export function buildRunbookYaml(id: string, skillName: string, tiers: number[]): string {
  const tiersLiteral = `[${tiers.join(", ")}]`;
  return `schema_version: 2
runbook: ${id}
target_skill: skills/${skillName}
tiers: ${tiersLiteral}
configurations: [with_skill, without_skill]
executor: subagent
# Iteration default, and the twin of runs_per_configuration below: the
# subagent carrier runs evals in-harness (fast, no per-run sandbox) instead
# of spawning a hermetic headless CLI per run. What it buys is turn speed;
# what it costs is isolation -- a subagent inherits this session's skill
# registry, so the with_skill arm carries harness advantages the baseline
# arm does not, and the measured lift is an upper bound rather than a clean
# delta. quality-standards.md bars it from closing a gate for exactly that
# reason. Switch to 'cli' before the ship gate.
runs_per_configuration: 1
# Iteration default. One run per configuration is a cheap "is this moving in
# the right direction" signal, and the reports stay honest about it: anything
# under 3 is stamped low_n in benchmark.json and warned about in the summary.
# Raise to 3 before the ship gate -- quality-standards.md's small-N rules
# require 3 runs per configuration before configurations are COMPARED, so the
# require_lift gate below carries no statistical force while this is 1.
gates:
  min_pass_rate: 0.8
  require_lift: true
result_root: result

# Tier 2/3 model x effort combos -- the runbook's ONLY declarative model/effort
# mechanism. Deliberately left commented out: with no matrix, runs take
# run-iteration's --model/--effort (or the CLI's own defaults), so an iteration
# measures whatever model you are authoring on. Uncomment to pin a fixed
# regression stratum once the skill is stable -- but note a matrix and a
# --model/--effort flag together is a usage error, so pinning here trades away
# the runtime override. Either way the real model/effort of every run is
# recorded in benchmark.json's metadata.executor_model / executor_effort.
# matrix:
#   - cli: claude
#     model: <model-id valid for that cli>
#     effort: <effort>

trigger_evals:
  - query: "TODO: a realistic user request that SHOULD trigger this skill"
    should_trigger: true
  - query: "TODO: a realistic user request that should NOT trigger this skill"
    should_trigger: false

# Tier 2/3 evals. WHAT to write: references/scenario-design.md. The FIELD
# CONTRACT below is references/schemas.md § eval-suite fields, and it is
# enforced at load time -- a wrong-typed field fails the next command that
# reads this file, naming evals[N].<field>, before any run starts.
#   id            required, UNIQUE INTEGER (this is what --eval-id selects; a
#                 slug here is the single most common authoring mistake)
#   eval_name     required slug -- also the run's workspace directory name
#   type          behavioral (Tier 2) | pressure (Tier 3)
#   prompt        required; the task the executor receives, and the ONLY part
#                 of this entry it ever sees (expectations stay blind to it)
#   priority      optional P0 | P1 | P2
#   expected_output  human-readable description of success
#   expectations  verifiable assertions; may stay empty while drafting, but
#                 grading needs them
#   files         optional fixture paths, e.g. runbooks/fixtures/sample.pdf
# Delete this block and uncomment the skeleton once you author the first eval;
# widen tiers above to [0, 1, 2, 3] at the same time.
evals: []
# evals:
#   - id: 1
#     eval_name: TODO-descriptive-slug
#     type: behavioral
#     priority: P1
#     prompt: >-
#       TODO: the user's request, verbatim as they would type it
#     expected_output: >-
#       TODO: what a good response looks like
#     expectations:
#       - "TODO: a checkable assertion about the output"
`;
}

const PROG = "init_runbook.ts";
const USAGE_LINE = `usage: ${PROG} [-h] [--id ID] [--repo-root REPO_ROOT] [--tiers TIERS] [--force]
                       skill_name`;
const HELP_TEXT = `${USAGE_LINE}

Scaffold a starter runbooks/<id>.yaml for an existing skill.

positional arguments:
  skill_name             Name of an existing skill under skills/

options:
  -h, --help              show this help message and exit
  --id ID                 Runbook id / output filename stem (default: skill_name)
  --repo-root REPO_ROOT    Repo root containing skills/ and runbooks/ (default: .)
  --tiers TIERS           Comma-separated tier list (default: 0,1)
  --force                 Overwrite an existing runbooks/<id>.yaml`;

const VALUE_FLAGS = new Set(["--id", "--repo-root", "--tiers"]);
const STORE_TRUE_FLAGS = new Set(["--force"]);

/** Python `repr()` for a plain string -- see `init_skill.ts`'s identical
 * helper; only as complete as the `--force: ignored explicit argument`
 * message needs. */
function pyStrRepr(value: string): string {
  const hasSingle = value.includes("'");
  const hasDouble = value.includes('"');
  const quote = hasSingle && !hasDouble ? '"' : "'";
  let escaped = value.replace(/\\/g, "\\\\");
  escaped = quote === "'" ? escaped.replace(/'/g, "\\'") : escaped.replace(/"/g, '\\"');
  escaped = escaped.replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
  return `${quote}${escaped}${quote}`;
}

export async function main(argv: string[]): Promise<number> {
  let skillNameArg: string | undefined;
  let idArg: string | undefined;
  let repoRootArg = ".";
  let tiersArg = "0,1";
  let force = false;
  const extras: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      console.log(HELP_TEXT);
      return 0;
    }
    if (VALUE_FLAGS.has(arg)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("-")) {
        console.error(USAGE_LINE);
        console.error(`${PROG}: error: argument ${arg}: expected one argument`);
        return 2;
      }
      if (arg === "--id") idArg = next;
      else if (arg === "--repo-root") repoRootArg = next;
      else tiersArg = next;
      i++;
      continue;
    }
    if (STORE_TRUE_FLAGS.has(arg)) {
      force = true;
      continue;
    }
    const eqIdx = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx);
      const value = arg.slice(eqIdx + 1);
      if (VALUE_FLAGS.has(flag)) {
        if (flag === "--id") idArg = value;
        else if (flag === "--repo-root") repoRootArg = value;
        else tiersArg = value;
        continue;
      }
      if (STORE_TRUE_FLAGS.has(flag)) {
        console.error(USAGE_LINE);
        console.error(`${PROG}: error: argument ${flag}: ignored explicit argument ${pyStrRepr(value)}`);
        return 2;
      }
    }
    if (arg.startsWith("-") && arg !== "-") {
      extras.push(arg);
      continue;
    }
    if (skillNameArg === undefined) {
      skillNameArg = arg;
    } else {
      extras.push(arg);
    }
  }

  if (skillNameArg === undefined) {
    console.error(USAGE_LINE);
    console.error(`${PROG}: error: the following arguments are required: skill_name`);
    return 2;
  }
  if (extras.length > 0) {
    console.error(USAGE_LINE);
    console.error(`${PROG}: error: unrecognized arguments: ${extras.join(" ")}`);
    return 2;
  }

  const skillName = skillNameArg;
  if (!isValidName(skillName)) {
    console.log(`[ERROR] Invalid skill_name '${skillName}': must be a single path segment, not '.'/'..'.`);
    return 1;
  }

  const id = idArg ?? skillName;
  if (!isValidName(id)) {
    console.log(`[ERROR] Invalid --id '${id}': must be a single path segment, not '.'/'..'.`);
    return 1;
  }

  const tiers = parseTiers(tiersArg);
  if (tiers === null) {
    return 1;
  }

  const repoRoot = resolvePath(repoRootArg);
  const skillMdPath = join(repoRoot, "skills", skillName, "SKILL.md");
  if (!existsSync(skillMdPath)) {
    console.log(`[ERROR] skills/${skillName}/SKILL.md not found under ${repoRoot}.`);
    console.log("   Run `create-skill init-skill` first to create the skill itself.");
    return 1;
  }

  const runbooksDir = join(repoRoot, "runbooks");
  const outPath = join(runbooksDir, `${id}.yaml`);
  if (existsSync(outPath) && !force) {
    console.log(`[ERROR] runbooks/${id}.yaml already exists. Use --force to overwrite.`);
    return 1;
  }

  mkdirSync(runbooksDir, { recursive: true });
  writeFileSync(outPath, buildRunbookYaml(id, skillName, tiers), "utf-8");

  console.log(`[OK] Created runbooks/${id}.yaml`);
  console.log("\nNext steps:");
  console.log("1. Fill in trigger_evals[] with real should/should-not-trigger queries");
  console.log("2. Author evals[] (Tier 2/3) per references/scenario-design.md, then widen tiers");
  console.log("3. Run the runbook per eval-skill's SKILL.md § Runbooks");

  return 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
