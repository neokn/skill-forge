/** Domain: pure lint logic and constants for `validate_skill.ts`. Port of
 * the relevant half of `validate_skill.py` -- everything that touches only
 * its in-memory arguments (frontmatter objects, body text, a pre-gathered
 * `SkillDirListing`), never a file, `Bun.YAML`, or `console`. Moved
 * verbatim from the flat `validate_skill.ts` (behavior-pinned; do not
 * "improve").
 *
 * Tier 0 static lint for skills: every check function returns `LintResult[]`
 * -- {level, code, message} triples, `code` a stable machine-greppable id
 * (e.g. "link.missing") for regression-check tooling. The filesystem-facing
 * half (`checkForbiddenFiles`, `lintSkill`, and the directory-walk helpers
 * that gather a `SkillDirListing`) lives in
 * `core/application/use-cases/validate_skill.ts` instead -- see that
 * module's doc comment for exactly which private helpers below cross into
 * it (only `compareStrings`, which both a domain function
 * (`comparePathParts`) and the use-case's `checkForbiddenFiles` need, so it
 * is exported here as the single source; everything else that this file's
 * pure functions don't themselves call stays use-case-local instead of
 * being exported "just in case").
 */

// ---------------------------------------------------------------------------
// Constants (ports of the module-level constants in validate_skill.py)

export const MAX_SKILL_NAME_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 1024;
export const MAX_BODY_LINES = 500;
export const MAX_BODY_WORDS = 5000;

export const ALLOWED_PROPERTIES = new Set(["name", "description", "license", "allowed-tools", "metadata"]);

export const FORBIDDEN_ROOT_FILES = [
  "README.md",
  "INSTALLATION.md",
  "INSTALLATION_GUIDE.md",
  "CHANGELOG.md",
  "QUICK_REFERENCE.md",
] as const;

// UNREFERENCED_EXEMPT_FILES/DIRS are only read by checkUnreferencedFiles
// below, so they stay private here (unlike FORBIDDEN_ROOT_FILES_CASEFOLD/
// ROOT_DOCUMENT_SUFFIXES/FRONTMATTER_PATTERN, whose sole reader is the
// use-case's checkForbiddenFiles/lintSkill and which therefore live there
// instead, next to the code that uses them).
const UNREFERENCED_EXEMPT_FILES = new Set(["SKILL.md", "LICENSE.txt"]);
// "bin" holds committed per-platform CLI binaries (the § CLI resolution
// landing spot); SKILL.md only names them inside a fenced code block, which
// stripCodeFences drops, so without the exemption they would WARN forever.
const UNREFERENCED_EXEMPT_DIRS = new Set(["evals", "agents", "bin"]);

// `.` without the 's' flag behaves like Python's default (non-DOTALL) `.`;
// `[\s\S]` stands in for Python's `re.DOTALL` where the source pattern
// actually needs `.` to cross line boundaries (NUMBERED_STEPS_PATTERN only).
const NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const FIRST_SECOND_PERSON_PATTERN =
  /^(i|we)\s|\bi\s+(will|can|am|help)\b|\byou\s+(should|can|will|must|need)\b/i;
const NUMBERED_STEPS_PATTERN = /\b1[.)]\s[\s\S]{0,120}?\b2[.)]\s|\bstep\s+1\b/i;
const MARKDOWN_LINK_PATTERN = /\[[^\]]*\]\(([^)\s]+)\)/g;
const BACKTICK_PATTERN = /`([^`\n]+)`/g;
const PATH_TOKEN_PATTERN = /^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+\/?$/;
const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})/;
const TOKEN_STRIP_CHARS = "\"',;:!?()<>";

export type LintLevel = "PASS" | "WARN" | "FAIL";

export interface LintResult {
  level: LintLevel;
  code: string;
  message: string;
}

/** Pure model of the skill directory's filesystem shape, gathered once by
 * the use-case's `lintSkill` and handed to the pure reference/unreferenced-
 * file checks below. */
export interface SkillDirListing {
  /** POSIX-relative paths of every regular file under the root, recursive
   * (dotfiles and `__pycache__` included -- Python's `rglob("*")` doesn't
   * exclude them either; the exemptions are applied by the checks). */
  files: string[];
  /** POSIX-relative paths of every directory under the root, recursive. */
  directories: string[];
}

export interface LintReport {
  checks: { code: string; level: LintLevel; message: string }[];
  error_count: number;
  result: "PASS" | "FAIL";
  valid: boolean;
  warning_count: number;
}

// ---------------------------------------------------------------------------
// strip_code_fences / normalize_ref / extract_references

/** Blank out fenced code blocks, line-for-line, so line numbers stay stable.
 * Inline code spans are left intact: BACKTICK_PATTERN needs them to find
 * `path/to/script.py`-style references in prose. Port of
 * `strip_code_fences`. */
export function stripCodeFences(body: string): string {
  const retained: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  for (const line of body.split("\n")) {
    const fenceMatch = FENCE_PATTERN.exec(line);
    if (fenceChar === null && fenceMatch) {
      const fence = fenceMatch[1]!;
      fenceChar = fence[0]!;
      fenceLen = fence.length;
      retained.push("");
      continue;
    }
    if (fenceChar !== null) {
      const closing = new RegExp(`^ {0,3}[${fenceChar}]{${fenceLen},}\\s*$`);
      if (closing.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      retained.push("");
      continue;
    }
    retained.push(line);
  }
  return retained.join("\n");
}

/** Port of `normalize_ref`. */
export function normalizeRef(ref: string): string {
  while (ref.startsWith("./")) ref = ref.slice(2);
  return ref;
}

/** All local file references in the body: markdown link targets plus
 * `path/like-this.py` tokens in inline code. Fenced code blocks are stripped
 * first so teaching examples never produce false "missing file" FAILs.
 * Returns a sorted, deduplicated list. Port of `extract_references`. */
export function extractReferences(body: string): string[] {
  const fenceStripped = stripCodeFences(body);
  const refs = new Set<string>();
  for (const match of fenceStripped.matchAll(MARKDOWN_LINK_PATTERN)) {
    const target = match[1]!.split("#")[0]!;
    if (!target || target.includes("://") || target.startsWith("mailto:") || target.startsWith("/")) {
      continue;
    }
    refs.add(normalizeRef(target));
  }
  for (const match of fenceStripped.matchAll(BACKTICK_PATTERN)) {
    for (const rawToken of match[1]!.split(/\s+/)) {
      const token = stripChars(rawToken, TOKEN_STRIP_CHARS);
      if (token.includes("://") || token.startsWith("/")) continue;
      if (!PATH_TOKEN_PATTERN.test(token)) continue;
      const lastSegment = token.replace(/\/+$/, "").split("/").pop()!;
      if (!token.endsWith("/") && !lastSegment.includes(".")) continue;
      refs.add(normalizeRef(token));
    }
  }
  refs.delete("");
  return [...refs].sort();
}

// ---------------------------------------------------------------------------
// check_frontmatter

/** Port of `check_frontmatter`. `dirName` is the RESOLVED skill directory's
 * basename (Python: `skill_dir.resolve().name`), computed once by the
 * use-case's `lintSkill` and passed in so this stays a pure function. */
export function checkFrontmatter(dirName: string, frontmatter: Record<string, unknown>): LintResult[] {
  const results: LintResult[] = [];

  const unexpectedKeys = Object.keys(frontmatter)
    .filter((key) => !ALLOWED_PROPERTIES.has(key))
    .sort();
  if (unexpectedKeys.length > 0) {
    results.push({
      level: "FAIL",
      code: "frontmatter.unexpected_key",
      message:
        `frontmatter: unexpected key(s): ${unexpectedKeys.join(", ")}. ` +
        `Allowed properties are: ${[...ALLOWED_PROPERTIES].sort().join(", ")}`,
    });
  } else {
    results.push({
      level: "PASS",
      code: "frontmatter.keys_ok",
      message: "frontmatter: only allowed keys present",
    });
  }

  const rawName = frontmatter["name"];
  if (typeof rawName !== "string" || rawName.trim() === "") {
    results.push({ level: "FAIL", code: "name.missing", message: "frontmatter: missing or empty 'name'" });
  } else {
    const name = rawName.trim();
    let nameOk = true;
    if (!NAME_PATTERN.test(name)) {
      results.push({
        level: "FAIL",
        code: "name.bad_format",
        message: `name '${name}' must be hyphen-case (lowercase letters, digits, single hyphens)`,
      });
      nameOk = false;
    }
    const nameLength = codePointLength(name);
    if (nameLength > MAX_SKILL_NAME_LENGTH) {
      results.push({
        level: "FAIL",
        code: "name.too_long",
        message: `name is too long (${nameLength} characters). Maximum is ${MAX_SKILL_NAME_LENGTH} characters.`,
      });
      nameOk = false;
    }
    if (name !== dirName) {
      results.push({
        level: "FAIL",
        code: "name.mismatch",
        message: `name '${name}' does not match skill directory name '${dirName}'`,
      });
      nameOk = false;
    }
    if (nameOk) {
      results.push({
        level: "PASS",
        code: "name.ok",
        message: `name '${name}' is valid and matches the directory`,
      });
    }
  }

  const rawDescription = frontmatter["description"];
  if (typeof rawDescription !== "string" || rawDescription.trim() === "") {
    results.push({
      level: "FAIL",
      code: "description.missing",
      message: "frontmatter: missing or empty 'description'",
    });
    return results;
  }

  const description = rawDescription.trim();
  let descriptionOk = true;
  const descriptionLength = codePointLength(description);
  if (descriptionLength > MAX_DESCRIPTION_LENGTH) {
    results.push({
      level: "FAIL",
      code: "description.too_long",
      message:
        `description is too long (${descriptionLength} characters). ` +
        `Maximum is ${MAX_DESCRIPTION_LENGTH} characters.`,
    });
    descriptionOk = false;
  }
  if (description.includes("<") || description.includes(">")) {
    results.push({
      level: "FAIL",
      code: "description.angle_brackets",
      message: "description cannot contain angle brackets (< or >)",
    });
    descriptionOk = false;
  }
  if (descriptionOk) {
    results.push({
      level: "PASS",
      code: "description.ok",
      message: "description is non-empty and within limits",
    });
  }

  if (FIRST_SECOND_PERSON_PATTERN.test(description)) {
    results.push({
      level: "WARN",
      code: "description.person",
      message:
        "description appears to be written in first/second person; " +
        "describe what the skill does and when to use it in third person",
    });
  }
  if (NUMBERED_STEPS_PATTERN.test(description)) {
    results.push({
      level: "WARN",
      code: "description.numbered_steps",
      message:
        "description contains a numbered step sequence; it must say what/when, " +
        "never summarize the procedure",
    });
  }
  return results;
}

// ---------------------------------------------------------------------------
// check_body / check_todos

/** Port of `check_body`. */
export function checkBody(body: string): LintResult[] {
  const results: LintResult[] = [];
  const lineCount = body.split("\n").length;
  const wordCount = body.split(/\s+/).filter((word) => word !== "").length;
  if (lineCount > MAX_BODY_LINES) {
    results.push({
      level: "FAIL",
      code: "body.too_long_lines",
      message: `body is too long (${lineCount} lines). Maximum is ${MAX_BODY_LINES} lines.`,
    });
  } else {
    results.push({ level: "PASS", code: "body.lines_ok", message: `body length OK (${lineCount} lines)` });
  }
  if (wordCount >= MAX_BODY_WORDS) {
    results.push({
      level: "FAIL",
      code: "body.too_long_words",
      message: `body is too long (${wordCount} words). Must be under ${MAX_BODY_WORDS} words.`,
    });
  } else {
    results.push({
      level: "PASS",
      code: "body.words_ok",
      message: `body word count OK (${wordCount} words)`,
    });
  }
  return results;
}

/** Port of `check_todos`. `content` is the FULL SKILL.md text (frontmatter
 * included), matching Python's own call with `content`, not `body`. */
export function checkTodos(content: string): LintResult[] {
  if (!content.includes("[TODO")) {
    return [{ level: "PASS", code: "todo.none", message: "no leftover [TODO markers" }];
  }
  const todoLines = content
    .split("\n")
    .flatMap((line, index) => (line.includes("[TODO") ? [String(index + 1)] : []));
  return [
    {
      level: "FAIL",
      code: "todo.leftover",
      message: `SKILL.md contains leftover [TODO marker(s) on line(s): ${todoLines.join(", ")}`,
    },
  ];
}

// ---------------------------------------------------------------------------
// check_references

/** Reference existence/containment rules. `refs` is expected deduplicated
 * (extractReferences output). Pure: `listing` is gathered once by the
 * use-case's `lintSkill`. Port of `check_references`. */
export function checkReferences(
  refs: readonly string[],
  listing: SkillDirListing,
): { results: LintResult[]; referencedPaths: Set<string> } {
  const results: LintResult[] = [];
  const fileSet = new Set(listing.files);
  const dirSet = new Set(listing.directories);
  const referencedPaths = new Set<string>();
  const missing: string[] = [];
  const escapesRoot: string[] = [];

  for (const ref of [...refs].sort()) {
    // PurePosixPath(ref.rstrip("/")).parts: drop empty and "." segments,
    // but do NOT collapse ".." here -- Python's nested-WARN check counts
    // this RAW parts length, before any ".." resolution.
    const rawParts = ref
      .replace(/\/+$/, "")
      .split("/")
      .filter((part) => part !== "" && part !== ".");
    const resolvedParts = resolveLexically(rawParts);
    if (resolvedParts === null) {
      escapesRoot.push(ref);
      continue;
    }
    const relPath = resolvedParts.join("/");
    const exists = relPath === "" || fileSet.has(relPath) || dirSet.has(relPath);
    if (!exists) {
      missing.push(ref);
      continue;
    }
    referencedPaths.add(relPath);
    if (rawParts.length > 2) {
      results.push({
        level: "WARN",
        code: "link.nested",
        message: `referenced file '${ref}' is nested more than one directory level below the skill root`,
      });
    }
  }

  if (escapesRoot.length > 0) {
    results.push({
      level: "FAIL",
      code: "link.escapes_root",
      message:
        "referenced file(s) escape the skill root (skills must be self-contained): " +
        escapesRoot.join(", "),
    });
  }
  if (missing.length > 0) {
    results.push({
      level: "FAIL",
      code: "link.missing",
      message: `referenced file(s) do not exist: ${missing.join(", ")}`,
    });
  }
  if (escapesRoot.length === 0 && missing.length === 0) {
    results.push({
      level: "PASS",
      code: "link.ok",
      message: `all ${refs.length} referenced file(s) exist`,
    });
  }
  return { results, referencedPaths };
}

// ---------------------------------------------------------------------------
// check_unreferenced_files

/** Port of `check_unreferenced_files`. Pure: `files` is gathered once by the
 * use-case's `lintSkill` (Python: a fresh `skill_dir.rglob("*")`). `files`
 * need not be pre-sorted -- this sorts by path-parts tuple, matching
 * Python's `sorted()` over `Path` objects (which compares part-by-part, NOT
 * the same as a flat string sort: `"a/z.md"` sorts before `"a-b/c.md"` in
 * Python because `"a"` < `"a-b"` component-wise, while a plain string sort
 * would put `"a-b/..."` first since `-` (0x2D) sorts before `/` (0x2F)). */
export function checkUnreferencedFiles(
  files: readonly string[],
  referencedPaths: ReadonlySet<string>,
): LintResult[] {
  const unreferenced: string[] = [];
  for (const rel of [...files].sort(comparePathParts)) {
    const parts = rel.split("/");
    if (parts.some((part) => part.startsWith(".") || part === "__pycache__")) continue;
    if (parts[parts.length - 1] === "__init__.py") continue;
    if (UNREFERENCED_EXEMPT_DIRS.has(parts[0]!)) continue;
    if (UNREFERENCED_EXEMPT_FILES.has(rel)) continue;
    if (referencedPaths.has(rel)) continue;
    if (ancestorsOf(parts).some((ancestor) => referencedPaths.has(ancestor))) continue;
    unreferenced.push(rel);
  }
  if (unreferenced.length === 0) return [];
  return [
    {
      level: "WARN",
      code: "unreferenced.file",
      message: `file(s) never referenced by SKILL.md: ${unreferenced.join(", ")}`,
    },
  ];
}

// ---------------------------------------------------------------------------
// build_report

/** Port of `build_report`. Key insertion order is alphabetical so
 * `JSON.stringify` reproduces Python's `json.dumps(..., sort_keys=True)`. */
export function buildReport(results: readonly LintResult[]): LintReport {
  const errorCount = results.filter((r) => r.level === "FAIL").length;
  const warningCount = results.filter((r) => r.level === "WARN").length;
  return {
    checks: results.map(({ code, level, message }) => ({ code, level, message })),
    error_count: errorCount,
    result: errorCount > 0 ? "FAIL" : "PASS",
    valid: errorCount === 0,
    warning_count: warningCount,
  };
}

// ---------------------------------------------------------------------------
// small shared helpers

/** Python len() counts code points, not UTF-16 units. Only checkFrontmatter
 * (above) needs this. */
function codePointLength(value: string): number {
  return [...value].length;
}

/** Ordinal string comparison. Exported: both `comparePathParts` below (a
 * domain function) and the use-case's `checkForbiddenFiles` (its casefold
 * directory-entry sort) need the exact same comparator -- single source, no
 * second copy. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Python's `sorted()` over `Path` objects compares part-by-part (tuple
 * comparison), not as a flat string. See `checkUnreferencedFiles`'s doc
 * comment for why this matters. Only that function needs this. */
function comparePathParts(a: string, b: string): number {
  const partsA = a.split("/");
  const partsB = b.split("/");
  const len = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const cmp = compareStrings(partsA[i]!, partsB[i]!);
    if (cmp !== 0) return cmp;
  }
  return partsA.length - partsB.length;
}

/** Lexical stand-in for Python's `Path.resolve()` + `relative_to(root)`:
 * apply ".." segments against an initially-empty stack (representing the
 * skill root); `null` when a ".." would climb above the root. Symlinks are
 * not resolved (no real skill content relies on them; see the module doc
 * comment). Only `checkReferences` needs this. */
function resolveLexically(parts: readonly string[]): string[] | null {
  const stack: string[] = [];
  for (const part of parts) {
    if (part === "..") {
      if (stack.length === 0) return null;
      stack.pop();
    } else {
      stack.push(part);
    }
  }
  return stack;
}

/** Ancestor directories of `parts`, root-relative, including the skill root
 * itself (represented as ""). Excludes `parts` itself. Only
 * `checkUnreferencedFiles` needs this. */
function ancestorsOf(parts: readonly string[]): string[] {
  const ancestors: string[] = [""];
  for (let i = 1; i < parts.length; i++) {
    ancestors.push(parts.slice(0, i).join("/"));
  }
  return ancestors;
}

/** Python str.strip(chars): remove any of `chars` from both ends. Only
 * `extractReferences` needs this. */
function stripChars(value: string, chars: string): string {
  let start = 0;
  let end = value.length;
  while (start < end && chars.includes(value[start]!)) start += 1;
  while (end > start && chars.includes(value[end - 1]!)) end -= 1;
  return value.slice(start, end);
}
