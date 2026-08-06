#!/usr/bin/env bun
/** Validate repository-scoped skill discovery mounts for Codex and Claude
 * Code. Port of `validate_mounts.py`.
 *
 * Checks that every skill in the canonical skills directory is exposed
 * through each platform discovery root (`.claude/skills/`, `.agents/skills/`)
 * as a relative, repo-internal directory symlink resolving to the canonical
 * source, and that the resolved SKILL.md content matches the canonical
 * hash.
 */
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync } from "node:fs";
import { isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";

export const DISCOVERY_ROOTS = [".agents/skills", ".claude/skills"];

/** A leaked Tier 1 trigger injection's directory name: the candidate skill's
 * own name plus `-skill-<8 lowercase hex>` (the uuid needle the event scan
 * matched on). Anchored and hex-exact on purpose -- a looser pattern would
 * flag a real skill whose name merely ends in `-skill`. */
const LEAKED_INJECTION_RE = /-skill-[0-9a-f]{8}$/;

export interface Finding {
  code: string;
  path: string;
  message: string;
}

export interface ValidationReport {
  repo_root: string;
  skills_dir: string;
  skills: string[];
  valid: boolean;
  error_count: number;
  findings: Finding[];
}

export interface FixAction {
  created: string;
  target: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** True if lstat succeeds on `path` at all -- exists as a regular
 * file/dir, OR as a symlink (even a broken one whose target is missing).
 * Combines py's `entry.is_symlink() or entry.exists()`: the only way both
 * of those are false is when `lstat` itself finds nothing there. */
function existsAtAll(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** `Path.resolve(strict=False)` equivalent: fully resolve every symlink
 * that actually exists (including chains), then lexically append whatever
 * tail component is missing, without erroring. Node's `fs.realpathSync`
 * throws the instant any component (or a broken symlink's target) is
 * missing; walking one path component at a time and only falling back to
 * literal appending once `lstat` fails reproduces Python's "resolve as far
 * as possible" behavior -- this script's entire job is validating
 * symlinks, including intentionally-broken ones, so this can't be skipped
 * in favor of a strict realpath. */
function resolvePathLoose(inputPath: string): string {
  const abs = resolvePath(inputPath);
  const root = abs.slice(0, 1) === sep ? sep : abs.slice(0, abs.indexOf(sep) + 1);
  const remaining = abs
    .slice(root.length)
    .split(sep)
    .filter((part) => part !== "");
  let current = root;
  let linkHops = 0;
  while (remaining.length > 0) {
    const next = remaining.shift()!;
    const candidate = current === root ? root + next : join(current, next);
    if (!isSymlink(candidate)) {
      current = candidate;
      continue;
    }
    linkHops++;
    if (linkHops > 100) {
      throw new Error(`ELOOP: too many symbolic links resolving '${inputPath}'`);
    }
    const target = readlinkSync(candidate);
    if (isAbsolute(target)) {
      const targetRoot = target.slice(0, 1) === sep ? sep : target.slice(0, target.indexOf(sep) + 1);
      const targetParts = target
        .slice(targetRoot.length)
        .split(sep)
        .filter((part) => part !== "");
      remaining.unshift(...targetParts);
      current = targetRoot;
    } else {
      remaining.unshift(...target.split(sep).filter((part) => part !== ""));
    }
  }
  return current;
}

export function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** True if `p` (both already-resolved absolute paths) is `root` itself or
 * nested inside it. Port of `is_within` (`Path.relative_to`'s success/
 * failure), implemented on path *segments* (not a string prefix test) so a
 * sibling like `/a/bc` is never mistaken for being inside `/a/b`. */
export function isWithin(p: string, root: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const FRONTMATTER_PATTERN = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

/** Port of `frontmatter_name`. Unlike `generate_openai_yaml.ts`'s
 * `readFrontmatterName`, this does NOT catch read/parse errors itself --
 * py's `frontmatter_name` doesn't either, leaving the try/except to its
 * caller (`validate_repo`'s `canonical.frontmatter_unreadable` branch), so
 * a bad read or invalid YAML propagates as a thrown Error here too. */
export function frontmatterName(skillMdPath: string): string | null {
  const content = readFileSync(skillMdPath, "utf-8");
  const match = FRONTMATTER_PATTERN.exec(content);
  if (!match) {
    return null;
  }
  const data: unknown = Bun.YAML.parse(match[1]!);
  if (!isPlainObject(data)) {
    return null;
  }
  const nameRaw = data["name"];
  if (typeof nameRaw !== "string") {
    return null;
  }
  return nameRaw.trim();
}

/** Port of `discover_skills`: every direct subdirectory of the canonical
 * skills dir that holds a SKILL.md, sorted by name. */
export function discoverSkills(skillsDir: string): string[] {
  if (!isDirectory(skillsDir)) {
    return [];
  }
  return readdirSync(skillsDir)
    .filter(
      (name) => !name.startsWith(".") && isDirectory(join(skillsDir, name)) && isFile(join(skillsDir, name, "SKILL.md")),
    )
    .sort();
}

/** Port of `validate_repo`. `skillNames`, when given (non-empty), is used
 * verbatim and in the given order (no sort, no dedup) -- matching py's
 * `names = skill_names if skill_names else discover_skills(skills_dir)`. */
export function validateRepo(repoRootInput: string, skillsDirName: string, skillNames: string[] | null): ValidationReport {
  const repoRoot = resolvePathLoose(repoRootInput);
  const skillsDir = join(repoRoot, skillsDirName);
  const findings: Finding[] = [];

  function add(code: string, path: string, message: string): void {
    findings.push({ code, path, message });
  }

  const names = skillNames && skillNames.length > 0 ? skillNames : discoverSkills(skillsDir);
  if (names.length === 0) {
    add("canonical.no_skills", skillsDir, "No skill directories with a SKILL.md found in the canonical skills dir.");
  }

  for (const skillName of names) {
    const canonical = resolvePathLoose(join(skillsDir, skillName));
    const canonicalSkillMd = join(canonical, "SKILL.md");
    if (!isFile(canonicalSkillMd)) {
      add("canonical.missing", canonicalSkillMd, "Canonical skill must contain SKILL.md.");
      continue;
    }

    let declaredName: string | null = null;
    try {
      declaredName = frontmatterName(canonicalSkillMd);
    } catch (error) {
      declaredName = null;
      add("canonical.frontmatter_unreadable", canonicalSkillMd, `Could not parse SKILL.md frontmatter: ${error}`);
    }
    if (declaredName !== null && declaredName !== skillName) {
      add("canonical.name_mismatch", canonicalSkillMd, `Frontmatter name must be '${skillName}', got ${pyStrRepr(declaredName)}.`);
    } else if (
      declaredName === null &&
      !findings.some((f) => f.code === "canonical.frontmatter_unreadable" && f.path === canonicalSkillMd)
    ) {
      add("canonical.frontmatter_invalid", canonicalSkillMd, "SKILL.md must start with YAML frontmatter containing a string name.");
    }

    const canonicalHash = sha256(canonicalSkillMd);
    const resolvedTargets: string[] = [];
    for (const discoveryRoot of DISCOVERY_ROOTS) {
      const entry = join(repoRoot, discoveryRoot, skillName);
      if (!isSymlink(entry)) {
        add("discovery.not_symlink", entry, "Repository discovery entry must be a relative directory symlink.");
        continue;
      }

      const rawTarget = readlinkSync(entry);
      if (isAbsolute(rawTarget)) {
        add("discovery.absolute_symlink", entry, `Symlink target must be relative, got ${pyStrRepr(rawTarget)}.`);
      }

      const resolved = resolvePathLoose(entry);
      resolvedTargets.push(resolved);
      if (!isWithin(resolved, repoRoot)) {
        add("discovery.escapes_repo", entry, `Symlink resolves outside the repository: ${resolved}.`);
        continue;
      }
      if (resolved !== canonical) {
        add("discovery.wrong_target", entry, `Symlink resolves to ${resolved}, expected ${canonical}.`);
        continue;
      }

      const linkedSkillMd = join(resolved, "SKILL.md");
      if (!isFile(linkedSkillMd)) {
        add("discovery.skill_missing", entry, "Resolved discovery directory does not contain SKILL.md.");
      } else if (sha256(linkedSkillMd) !== canonicalHash) {
        add("discovery.hash_mismatch", entry, "Resolved SKILL.md does not match the canonical source hash.");
      }
    }

    if (resolvedTargets.length === DISCOVERY_ROOTS.length && new Set(resolvedTargets).size !== 1) {
      add("discovery.targets_diverge", skillName, "Codex and Claude discovery entries must resolve to the same directory.");
    }
  }

  // Leaked eval injections. Tier 1 used to mount its candidate straight into
  // a live discovery root and remove it in a `finally`; a run killed first
  // (a backgrounded harness reaped at end-of-turn was enough) left the
  // directory behind. Injection is now confined to a throwaway sandbox, so
  // nothing new can appear here -- but older leftovers are still live,
  // discoverable skills whose description is character-identical to the
  // candidate they were measuring, which silently deflates the trigger rate
  // of every later run in the same repo. Reported, never deleted: this is a
  // validator.
  //
  // Deliberately narrow. A discovery root legitimately holds entries that
  // are not under the canonical skills dir at all -- a consumer following
  // this repo's layout may mount skills from a marketplace or a plugin --
  // so only the injection's exact fingerprint is flagged, and only when the
  // entry is a real directory (never a symlink: those are the legitimate
  // mounts). `discoverSkills` is the reference set rather than `names`,
  // which `--skill` narrows.
  const canonicalNames = new Set(discoverSkills(skillsDir));
  for (const root of DISCOVERY_ROOTS) {
    const rootPath = join(repoRoot, root);
    if (!isDirectory(rootPath)) continue;
    for (const name of readdirSync(rootPath).sort()) {
      if (name.startsWith(".")) continue; // .DS_Store and friends are not mounts
      if (canonicalNames.has(name)) continue;
      if (!LEAKED_INJECTION_RE.test(name)) continue;
      const entry = join(rootPath, name);
      if (isSymlink(entry) || !isDirectory(entry)) continue;
      add(
        "discovery.leaked_injection",
        entry,
        "Leftover Tier 1 trigger injection: a live, discoverable skill that competes with real candidates. Remove it.",
      );
    }
  }

  return {
    repo_root: repoRoot,
    skills_dir: skillsDir,
    skills: names,
    valid: findings.length === 0,
    error_count: findings.length,
    findings,
  };
}

/** Port of `fix_mounts`. Creates missing discovery symlinks (relative,
 * repo-internal). Existing entries -- even broken ones -- are never
 * touched: creation is safe to automate, repair needs a human reading the
 * validation findings. */
export function fixMounts(repoRootInput: string, skillsDirName: string, skillNames: string[] | null): FixAction[] {
  const repoRoot = resolvePathLoose(repoRootInput);
  const skillsDir = join(repoRoot, skillsDirName);
  const actions: FixAction[] = [];
  const names = skillNames && skillNames.length > 0 ? skillNames : discoverSkills(skillsDir);
  for (const skillName of names) {
    const canonical = join(skillsDir, skillName);
    if (!isFile(join(canonical, "SKILL.md"))) {
      continue;
    }
    for (const discoveryRoot of DISCOVERY_ROOTS) {
      const rootDir = join(repoRoot, discoveryRoot);
      const entry = join(rootDir, skillName);
      if (existsAtAll(entry)) {
        continue;
      }
      mkdirSync(rootDir, { recursive: true });
      const target = relative(rootDir, canonical);
      symlinkSync(target, entry, "dir");
      actions.push({ created: entry, target });
    }
  }
  return actions;
}

/** Python `repr()` for a plain string -- the only shape this module's
 * `!r}` error-message interpolations ever see (a frontmatter `name` value
 * or a raw symlink target). Not a general-purpose repr. */
function pyStrRepr(value: string): string {
  const hasSingle = value.includes("'");
  const hasDouble = value.includes('"');
  const quote = hasSingle && !hasDouble ? '"' : "'";
  let escaped = value.replace(/\\/g, "\\\\");
  escaped = quote === "'" ? escaped.replace(/'/g, "\\'") : escaped.replace(/"/g, '\\"');
  escaped = escaped.replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
  return `${quote}${escaped}${quote}`;
}

/** Deep-sorts every plain object's keys (recursing into arrays/objects) --
 * `JSON.stringify` has no `sort_keys` equivalent, so this pre-sorts before
 * stringifying to reproduce py's `json.dumps(..., sort_keys=True)`. */
function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysDeep);
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = sortKeysDeep(value[key]);
    }
    return out;
  }
  return value;
}

const PROG = "validate_mounts.ts";
const USAGE_LINE = `usage: ${PROG} [-h] [--repo-root REPO_ROOT] [--skills-dir SKILLS_DIR] [--skill SKILL] [--json] [--fix]`;
const HELP_TEXT = `${USAGE_LINE}

Validate repo-local Codex and Claude skill discovery mounts.

options:
  -h, --help            show this help message and exit
  --repo-root REPO_ROOT
                        Repository root (default: current directory)
  --skills-dir SKILLS_DIR
                        Canonical skills directory relative to the repo root
                        (default: skills)
  --skill SKILL         Validate only this skill (repeatable; default:
                        every skill in the skills dir)
  --json                Emit JSON
  --fix                 Create missing relative symlinks before validating
`;

const VALUE_FLAGS = new Set(["--repo-root", "--skills-dir", "--skill"]);
const STORE_TRUE_FLAGS = new Set(["--json", "--fix"]);

/** Port of `main`. `argv` excludes the bun executable and script path. See
 * `generate_openai_yaml.ts`'s `main` for the shared CLI-parsing rationale
 * (constraint 16: a value token starting with `-` always hits "expected
 * one argument", never gets silently consumed). */
export async function main(argv: string[]): Promise<number> {
  let repoRoot = ".";
  let skillsDirName = "skills";
  const skills: string[] = [];
  let json = false;
  let fix = false;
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
      if (arg === "--repo-root") repoRoot = next;
      else if (arg === "--skills-dir") skillsDirName = next;
      else skills.push(next);
      i++;
      continue;
    }
    if (STORE_TRUE_FLAGS.has(arg)) {
      if (arg === "--json") json = true;
      else fix = true;
      continue;
    }
    const eqIdx = arg.startsWith("--") ? arg.indexOf("=") : -1;
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx);
      const value = arg.slice(eqIdx + 1);
      if (VALUE_FLAGS.has(flag)) {
        if (flag === "--repo-root") repoRoot = value;
        else if (flag === "--skills-dir") skillsDirName = value;
        else skills.push(value);
        continue;
      }
      if (STORE_TRUE_FLAGS.has(flag)) {
        console.error(USAGE_LINE);
        console.error(`${PROG}: error: argument ${flag}: ignored explicit argument ${pyStrRepr(value)}`);
        return 2;
      }
    }
    extras.push(arg);
  }

  if (extras.length > 0) {
    console.error(USAGE_LINE);
    console.error(`${PROG}: error: unrecognized arguments: ${extras.join(" ")}`);
    return 2;
  }

  const skillNames = skills.length > 0 ? skills : null;

  if (fix) {
    for (const action of fixMounts(repoRoot, skillsDirName, skillNames)) {
      console.log(`CREATED ${action.created} -> ${action.target}`);
    }
  }

  const report = validateRepo(repoRoot, skillsDirName, skillNames);
  if (json) {
    console.log(JSON.stringify(sortKeysDeep(report), null, 2));
  } else if (report.valid) {
    console.log(`OK: Codex and Claude discovery mounts share the canonical skills (${report.skills.join(", ")})`);
  } else {
    for (const finding of report.findings) {
      console.log(`ERROR [${finding.code}] ${finding.path}: ${finding.message}`);
    }
    console.log(`Summary: ${report.error_count} error(s)`);
  }
  return report.valid ? 0 : 1;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
