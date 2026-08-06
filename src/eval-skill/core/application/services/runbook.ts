/** Core application service: runbook YAML loading + `SKILL.md` frontmatter
 * parsing. Ported from `utils.ts`'s `loadRunbook`/`parseSkillMd`, rewired
 * onto `FileSystemPort`/`YamlPort` so this file never touches `node:fs` or
 * `Bun.*` directly — the composition layer binds the real adapters.
 *
 * Behavior is preserved byte-for-byte relative to the original `utils.ts`,
 * including error message wording (tests pin these) and the "propagate the
 * underlying ENOENT unwrapped" contract for a missing file: neither this
 * module nor the `FileSystemPort` adapters catch/wrap read errors, so a
 * missing file's `Error` bubbles straight through. */

import { join } from "node:path";
import type { FileSystemPort } from "../ports/file-system";
import type { YamlPort } from "../ports/yaml";
import { pyRepr, pyTypeName } from "../../../shared/py";

export interface RunbookServiceDeps {
  fs: FileSystemPort;
  yaml: YamlPort;
}

const FRONTMATTER_PATTERN = /^---\n([\s\S]*?)\n---/;

export interface RunbookService {
  /** Parse a SKILL.md file, returning [name, description, full_content].
   * Port of `parse_skill_md`. `skillPath` is the skill's directory (the file
   * read is `<skillPath>/SKILL.md`), matching the py signature. A missing
   * file lets the underlying ENOENT `Error` propagate unwrapped, mirroring
   * py's unwrapped `FileNotFoundError`. */
  parseSkillMd(skillPath: string): [name: string, description: string, content: string];

  /** Load and validate a runbook YAML. Throws an Error unless
   * `schema_version === 2` and `executor === "cli"` (message names the
   * offending field). A missing file still throws the underlying ENOENT
   * `Error` (not wrapped) — callers that want a uniform error surface catch
   * that separately; existing callers relied on it propagating uncaught.
   *
   * Additionally validates the optional `matrix` field (Task M4 Requirement
   * 1) when present and non-null; a runbook that never declares `matrix`
   * (the common case) gets no new validation at all. Port of
   * `load_runbook`.
   *
   * Also validates `evals[]` when present and non-null (`validateEvals`) —
   * the payload every consumer of this service goes on to run, so the guard
   * belongs here rather than in any one command. An absent, null, or empty
   * `evals` stays legal: that is the freshly scaffolded shape. */
  loadRunbook(path: string): Record<string, unknown>;
}

/** Build a `RunbookService` bound to the given ports. */
export function createRunbookService(deps: RunbookServiceDeps): RunbookService {
  function parseSkillMd(skillPath: string): [name: string, description: string, content: string] {
    const content = deps.fs.readFileSync(join(skillPath, "SKILL.md"), "utf-8");

    const match = FRONTMATTER_PATTERN.exec(content);
    if (!match) {
      throw new Error("SKILL.md missing frontmatter (no --- delimited block)");
    }

    let frontmatter: unknown;
    try {
      frontmatter = deps.yaml.parse(match[1]!);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      throw new Error(`SKILL.md frontmatter is not valid YAML: ${message}`);
    }

    if (!isPlainObject(frontmatter)) {
      throw new Error("SKILL.md frontmatter must be a YAML mapping");
    }

    const nameRaw = frontmatter["name"];
    const descriptionRaw = frontmatter["description"];
    const name = typeof nameRaw === "string" ? nameRaw.trim() : "";
    const description = typeof descriptionRaw === "string" ? descriptionRaw.trim() : "";

    return [name, description, content];
  }

  function loadRunbook(path: string): Record<string, unknown> {
    const parsed = deps.yaml.parse(deps.fs.readFileSync(path, "utf-8"));

    if (isPyFalsy(parsed)) {
      throw new Error(`runbook ${path} is empty (no YAML document)`);
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`runbook ${path} must be a YAML mapping, not ${pyTypeName(parsed)}`);
    }

    if (parsed["schema_version"] !== 2) {
      throw new Error(`runbook ${path}: schema_version must be 2 (got ${pyRepr(parsed["schema_version"] ?? null)})`);
    }
    // One accept-list with a single else-throw, deliberately: split into
    // two reject-branches (one for bad strings, one for bad shapes) and a
    // MISSING executor matches neither, silently becoming legal.
    const executor = parsed["executor"];
    if (typeof executor !== "string" || !EXECUTOR_ALLOWED.has(executor)) {
      throw new Error(`runbook ${path}: executor must be 'cli' or 'subagent' (got ${pyRepr(executor ?? null)})`);
    }

    const matrix = parsed["matrix"];
    if (matrix !== undefined && matrix !== null) {
      validateMatrix(matrix, path);
    }

    const evals = parsed["evals"];
    if (evals !== undefined && evals !== null) {
      validateEvals(evals, `runbook ${path}`);
    }

    return parsed;
  }

  return { parseSkillMd, loadRunbook };
}

/** The two execution carriers a runbook may declare. `cli` is the hermetic
 * headless-CLI path; `subagent` is the fast in-harness path a scaffolded
 * runbook ships with, which quality-standards.md bars from closing a gate
 * (same treatment as `runs_per_configuration: 1`). Validated but never
 * normalized -- `loadRunbook` returns the parsed mapping verbatim. */
const EXECUTOR_ALLOWED = new Set(["cli", "subagent"]);
const MATRIX_ALLOWED_KEYS = new Set(["model", "effort", "cli"]);
const MATRIX_ALLOWED_CLI = new Set(["claude", "codex"]);
const EVAL_TYPE_ALLOWED = new Set(["behavioral", "pressure"]);
const EVAL_PRIORITY_ALLOWED = new Set(["P0", "P1", "P2"]);

/** schemas.md § eval-suite fields, enforced at load time for the `evals[]`
 * payload of BOTH carriers — a runbook (via `loadRunbook`) and the portable
 * `evals.json` (via `run-behavioral`'s `loadEvals`), which schemas.md
 * declares to have an identical field contract. `source` is the already
 * formatted subject of the message (`runbook <path>` / `eval set <path>`),
 * so one validator serves both without inventing a second wording.
 *
 * Why this exists: `evals[]` is the one hand-authored section that had no
 * load-time guard, so a wrong-typed field survived load and detonated
 * somewhere unrelated — a string `id` reached the arg parser as
 * `argument --eval-id: invalid int value`, an error naming the FLAG and
 * pointing away from the runbook that caused it. Structural errors belong
 * to the file that contains them, reported before any run starts.
 *
 * Required: `id` (unique integer), `eval_name`, `prompt`. Optional but
 * checked when present: `type`, `priority`, `files`. Deliberately unchecked:
 * `expected_output` and `expectations` (schemas.md allows the latter empty
 * "while drafting", and grading — not loading — is what needs them), and
 * unknown keys, since `EvalSpec` carries a deliberate index signature. */
export function validateEvals(evals: unknown, source: string): void {
  if (!Array.isArray(evals)) {
    throw new Error(`${source}: evals must be a list (got ${pyTypeName(evals)})`);
  }

  const seenIds = new Map<number, number>();
  evals.forEach((entry, idx) => {
    const at = `${source}: evals[${idx}]`;
    if (!isPlainObject(entry)) {
      throw new Error(`${at} must be a mapping (got ${pyTypeName(entry)})`);
    }

    // Integer, not merely number-like: `--eval-id` selects a run by this
    // value and only parses integers, so a float or a slug is unreachable
    // by the very command the eval exists to feed.
    const id = entry["id"];
    if (typeof id !== "number" || !Number.isInteger(id)) {
      throw new Error(`${at}.id must be an integer (got ${pyRepr(id ?? null)})`);
    }
    const priorIdx = seenIds.get(id);
    if (priorIdx !== undefined) {
      throw new Error(`${at}.id is a duplicate of evals[${priorIdx}].id (${pyRepr(id)}); ids must be unique`);
    }
    seenIds.set(id, idx);

    // eval_name doubles as the run's workspace directory name, so an empty
    // one would silently collapse two evals into one directory.
    for (const field of ["eval_name", "prompt"] as const) {
      const value = entry[field];
      if (typeof value !== "string" || value.trim() === "") {
        throw new Error(`${at}.${field} must be a non-empty string (got ${pyRepr(value ?? null)})`);
      }
    }

    const type = entry["type"];
    if (type !== undefined && type !== null && !EVAL_TYPE_ALLOWED.has(type as string)) {
      throw new Error(
        `${at}.type must be ${pyRepr([...EVAL_TYPE_ALLOWED])} (got ${pyRepr(type)})`,
      );
    }

    const priority = entry["priority"];
    if (priority !== undefined && priority !== null && !EVAL_PRIORITY_ALLOWED.has(priority as string)) {
      throw new Error(
        `${at}.priority must be ${pyRepr([...EVAL_PRIORITY_ALLOWED])} (got ${pyRepr(priority)})`,
      );
    }

    const files = entry["files"];
    if (files !== undefined && files !== null) {
      if (!Array.isArray(files)) {
        throw new Error(`${at}.files must be a list (got ${pyTypeName(files)})`);
      }
      files.forEach((file, fileIdx) => {
        if (typeof file !== "string") {
          throw new Error(`${at}.files[${fileIdx}] must be a string (got ${pyTypeName(file)})`);
        }
      });
    }
  });
}

/** Task M4 Requirement 1: `matrix`, when present (non-null), must be a
 * non-empty list of mappings; each mapping may only use the keys `model`,
 * `effort`, `cli`; `cli` (when given) must be "claude" or "codex";
 * `model`/`effort` (when given) must be strings. Every violation throws an
 * Error naming the offending entry (by index) or field. Port of
 * `_validate_matrix`. */
function validateMatrix(matrix: unknown, path: string): void {
  if (!Array.isArray(matrix) || matrix.length === 0) {
    throw new Error(`runbook ${path}: matrix must be a non-empty list (got ${pyRepr(matrix)})`);
  }
  matrix.forEach((entry, idx) => {
    if (!isPlainObject(entry)) {
      throw new Error(`runbook ${path}: matrix[${idx}] must be a mapping (got ${pyTypeName(entry)})`);
    }
    const unknownKeys = Object.keys(entry)
      .filter((key) => !MATRIX_ALLOWED_KEYS.has(key))
      .sort();
    if (unknownKeys.length > 0) {
      throw new Error(
        `runbook ${path}: matrix[${idx}] has unknown key(s) ${pyRepr(unknownKeys)}; ` +
          `allowed keys are ${pyRepr([...MATRIX_ALLOWED_KEYS].sort())}`,
      );
    }
    const cliValue = entry["cli"];
    if (cliValue !== undefined && cliValue !== null && !MATRIX_ALLOWED_CLI.has(cliValue as string)) {
      throw new Error(`runbook ${path}: matrix[${idx}].cli must be 'claude' or 'codex' (got ${pyRepr(cliValue)})`);
    }
    for (const field of ["model", "effort"] as const) {
      const value = entry[field];
      if (value !== undefined && value !== null && typeof value !== "string") {
        throw new Error(
          `runbook ${path}: matrix[${idx}].${field} must be a string or null (got ${pyTypeName(value)})`,
        );
      }
    }
  });
}

/** True for a plain YAML mapping (JS object, not an array, not null). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python truthiness for values that can come back from `yaml.safe_load`:
 * None, `False`, `0`, `""`, `[]`, `{}` are all falsy; everything else
 * (including non-empty containers) is truthy. JS's own falsiness disagrees
 * on `{}` and `[]` (both truthy in JS), so `load_runbook`'s `if not runbook`
 * check needs this instead of a bare `!parsed`. */
function isPyFalsy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") {
    return true;
  }
  if (Array.isArray(value)) {
    return value.length === 0;
  }
  if (typeof value === "object") {
    return Object.keys(value).length === 0;
  }
  return false;
}
