/** Use-case: `validate_skill`'s two filesystem-touching operations --
 * `checkForbiddenFiles` (independent existence probes plus a root directory
 * listing) and `lintSkill` (reads SKILL.md, parses its YAML frontmatter,
 * walks the skill directory, and dispatches to every pure check in
 * `core/domain/validate_skill.ts`). Ported from the flat `validate_skill.ts`
 * (behavior-pinned; do not "improve"), rewired onto `FileSystemPort`/
 * `YamlPort` so this module never touches `node:fs`/`Bun.YAML` directly --
 * `composition/validate_skill.ts` binds the real adapters.
 *
 * The private helpers below (`FORBIDDEN_ROOT_FILES_CASEFOLD`,
 * `ROOT_DOCUMENT_SUFFIXES`, `FRONTMATTER_PATTERN`, `isPlainObject`,
 * `suffixOf`, `errorMessage`, `isDirectory`/`isFile`, `walkFiles`/
 * `walkDirectories`) are each read by exactly one function in this module
 * and by nothing in `core/domain/validate_skill.ts`, so they live here
 * rather than being exported from domain "just in case" -- only
 * `compareStrings` is genuinely needed by both layers (this module's
 * casefold directory-entry sort, and domain's `comparePathParts`), so that
 * one alone is imported from domain instead of being redefined.
 *
 * Purely a port-parameterized factory -- no assignable/mutable slot lives
 * here (same shape as T4's `check_trace`/T6's `matrix_report` use-cases).
 * `adapters/primary/cli/commands/validate_skill.ts` needs this shape as a
 * *type* (`ValidateSkillUseCase`, defined here alongside the factory) but
 * receives the actual wired *instance* as an explicit parameter to its own
 * `createMain(deps)` factory -- composition builds the instance and passes
 * it in; core never gets written into from outside. */

import * as path from "node:path";
import type { FileSystemPort } from "../ports/file-system";
import type { YamlPort } from "../ports/yaml";
import {
  checkBody,
  checkFrontmatter,
  checkReferences,
  checkTodos,
  checkUnreferencedFiles,
  compareStrings,
  extractReferences,
  FORBIDDEN_ROOT_FILES,
  type LintResult,
  type SkillDirListing,
} from "../../domain/validate_skill";

// `.` without the 's' flag behaves like Python's default (non-DOTALL) `.`.
const FRONTMATTER_PATTERN = /^---\n([\s\S]*?)\n---\n?/;

const FORBIDDEN_ROOT_FILES_CASEFOLD = new Set(FORBIDDEN_ROOT_FILES.map((name) => name.toLowerCase()));
const ROOT_DOCUMENT_SUFFIXES = new Set([".md", ".markdown", ".rst", ".adoc"]);

export interface ValidateSkillUseCaseDeps {
  fs: FileSystemPort;
  yaml: YamlPort;
}

export interface ValidateSkillUseCase {
  /** Port of `check_forbidden_files`. Touches the filesystem directly
   * (kept impure, matching the constraints' file-I/O exemption from
   * `deps`-injected pure logic): `present` is checked via independent
   * `deps.fs.existsSync` calls exactly like Python's
   * `(skill_dir / f).exists()`, which runs regardless of whether the
   * directory listing below succeeds -- these are two different fs
   * operations in Python too (stat-by-name vs. readdir), so a directory
   * that denies listing but still permits stat-by-name would still surface
   * `present` entries in Python; collapsing `present` into the `entries`
   * list (as if it required a successful readdir) would silently diverge
   * from that. */
  checkForbiddenFiles(skillDir: string): LintResult[];
  /** Port of `lint_skill`. */
  lintSkill(skillDirInput: string): LintResult[];
}

/** Build a `ValidateSkillUseCase` bound to the given ports. */
export function createValidateSkillUseCase(deps: ValidateSkillUseCaseDeps): ValidateSkillUseCase {
  function isDirectory(p: string): boolean {
    try {
      return deps.fs.statSync(p).isDirectory();
    } catch {
      return false;
    }
  }

  function isFile(p: string): boolean {
    try {
      return deps.fs.statSync(p).isFile();
    } catch {
      return false;
    }
  }

  function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
  }

  /** pathlib suffix: text from the last "." when it is neither the first
   * nor the last character of the name. */
  function suffixOf(name: string): string {
    const i = name.lastIndexOf(".");
    return i > 0 && i < name.length - 1 ? name.slice(i) : "";
  }

  function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  function checkForbiddenFiles(skillDir: string): LintResult[] {
    const results: LintResult[] = [];
    const present = FORBIDDEN_ROOT_FILES.filter((name) => deps.fs.existsSync(path.join(skillDir, name)));

    let entries: { name: string; isFile: boolean }[];
    try {
      const names = deps.fs.readdirSync(skillDir);
      entries = names
        .map((name) => ({ name, isFile: isFile(path.join(skillDir, name)) }))
        // Python: sorted(iterdir, key=lambda e: e.name.casefold()) -- stable
        // casefold sort; toLowerCase() stands in for Unicode casefold.
        .sort((a, b) => compareStrings(a.name.toLowerCase(), b.name.toLowerCase()));
    } catch (error) {
      results.push({
        level: "FAIL",
        code: "root.unreadable",
        message: `could not inspect skill root: ${errorMessage(error)}`,
      });
      entries = [];
    }

    const extraneous: string[] = [];
    for (const entry of entries) {
      if (entry.name === "SKILL.md" || !entry.isFile) continue;
      if (FORBIDDEN_ROOT_FILES_CASEFOLD.has(entry.name.toLowerCase())) continue;
      if (ROOT_DOCUMENT_SUFFIXES.has(suffixOf(entry.name).toLowerCase())) {
        extraneous.push(entry.name);
      }
    }

    if (present.length > 0) {
      results.push({
        level: "FAIL",
        code: "root.forbidden_file",
        message: `forbidden auxiliary file(s) in skill root: ${present.join(", ")}`,
      });
    } else {
      results.push({
        level: "PASS",
        code: "root.no_forbidden_files",
        message: "no forbidden auxiliary files in skill root",
      });
    }

    if (extraneous.length > 0) {
      results.push({
        level: "WARN",
        code: "root.extraneous_doc",
        message:
          `root-level document(s) besides SKILL.md found: ${[...extraneous].sort().join(", ")}. ` +
          "Fold essential details into SKILL.md or references/.",
      });
    }
    return results;
  }

  /** Recursively list every regular file under `root`, as POSIX-relative
   * paths (dotfiles/`__pycache__` included -- exemptions are the callers'
   * job, matching Python's `rglob("*")` which likewise doesn't exclude
   * them). */
  function walkFiles(root: string): string[] {
    const result: string[] = [];
    const walk = (dir: string, rel: string): void => {
      for (const name of deps.fs.readdirSync(dir)) {
        const absolute = path.join(dir, name);
        const relPath = rel ? `${rel}/${name}` : name;
        let stat;
        try {
          stat = deps.fs.statSync(absolute);
        } catch {
          continue;
        }
        if (stat.isDirectory()) {
          walk(absolute, relPath);
        } else if (stat.isFile()) {
          result.push(relPath);
        }
      }
    };
    walk(root, "");
    return result;
  }

  /** Recursively list every directory under `root`, as POSIX-relative
   * paths. */
  function walkDirectories(root: string): string[] {
    const result: string[] = [];
    const walk = (dir: string, rel: string): void => {
      for (const name of deps.fs.readdirSync(dir)) {
        const absolute = path.join(dir, name);
        if (!isDirectory(absolute)) continue;
        const relPath = rel ? `${rel}/${name}` : name;
        result.push(relPath);
        walk(absolute, relPath);
      }
    };
    walk(root, "");
    return result;
  }

  function lintSkill(skillDirInput: string): LintResult[] {
    const results: LintResult[] = [];

    if (!isDirectory(skillDirInput)) {
      results.push({
        level: "FAIL",
        code: "skill.not_found",
        message: `skill directory not found: ${skillDirInput}`,
      });
      return results;
    }

    const skillMdPath = path.join(skillDirInput, "SKILL.md");
    if (!isFile(skillMdPath)) {
      results.push({
        level: "FAIL",
        code: "skill_md.not_file",
        message: "SKILL.md not found (or is not a regular file)",
      });
      return results;
    }

    let content: string;
    try {
      content = deps.fs.readFileSync(skillMdPath, "utf-8");
    } catch (error) {
      // Python also catches UnicodeError here; unreachable through the real
      // filesystem in Node, whose utf-8 decode never throws (lossy
      // replacement instead of raising), same documented gap as elsewhere
      // in this port (e.g. eval-cli's validate-skill use case).
      results.push({
        level: "FAIL",
        code: "skill_md.unreadable",
        message: `SKILL.md unreadable: ${errorMessage(error)}`,
      });
      return results;
    }

    let frontmatter: Record<string, unknown> | null = null;
    let body = content;

    const match = FRONTMATTER_PATTERN.exec(content);
    if (!match) {
      results.push({
        level: "FAIL",
        code: "frontmatter.missing",
        message: "frontmatter: no --- delimited YAML frontmatter block found",
      });
    } else {
      body = content.slice(match[0]!.length);
      try {
        const parsed: unknown = deps.yaml.parse(match[1]!);
        if (!isPlainObject(parsed)) {
          results.push({
            level: "FAIL",
            code: "frontmatter.not_dict",
            message: "frontmatter: must be a YAML dictionary",
          });
        } else {
          results.push({ level: "PASS", code: "frontmatter.parses", message: "frontmatter parses as YAML" });
          frontmatter = parsed;
        }
      } catch (error) {
        results.push({
          level: "FAIL",
          code: "frontmatter.invalid_yaml",
          message: `frontmatter: invalid YAML: ${errorMessage(error)}`,
        });
      }
    }

    if (frontmatter !== null) {
      const dirName = path.basename(deps.fs.realpathSync(skillDirInput));
      results.push(...checkFrontmatter(dirName, frontmatter));
    }

    results.push(...checkBody(body));
    results.push(...checkTodos(content));

    const refs = extractReferences(body);
    const listing: SkillDirListing = { files: walkFiles(skillDirInput), directories: walkDirectories(skillDirInput) };
    const { results: refResults, referencedPaths } = checkReferences(refs, listing);
    results.push(...refResults);

    results.push(...checkForbiddenFiles(skillDirInput));
    results.push(...checkUnreferencedFiles(listing.files, referencedPaths));

    return results;
  }

  return { checkForbiddenFiles, lintSkill };
}
