#!/usr/bin/env bun
/** Skill Packager - Creates a distributable .skill file of a skill folder.
 * Port of `package_skill.py`.
 *
 * Usage:
 *   package_skill.ts <path/to/skill-folder> [output-directory]
 *
 * The `.skill` file is a standard ZIP archive (readable by `unzip` and
 * Python's `zipfile`). Bun ships no runtime zip-writer, so this module
 * builds one directly (local file headers + central directory + EOCD,
 * DEFLATE via `node:zlib`) rather than pulling in a dependency — see
 * "Deviations" in this task's report for the compatibility check
 * (round-tripped through both `unzip -l`/`-p` and Python's `zipfile`) and
 * the one deliberate simplification (no exact-mtime fidelity, since
 * packaging is a one-shot export, not a byte-for-byte zip clone). Unix
 * permission bits (exec vs non-exec) ARE carried into the central
 * directory's external file attributes, so packaged platform binaries stay
 * executable after unpacking.
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";

// Patterns to exclude when packaging skills.
export const EXCLUDE_DIRS = new Set(["__pycache__", "node_modules"]);
export const EXCLUDE_GLOBS = ["*.pyc"];
export const EXCLUDE_FILES = new Set([".DS_Store"]);
// Directories excluded only at the skill root (not when nested deeper).
export const ROOT_EXCLUDE_DIRS = new Set(["evals"]);

export const NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export const MAX_NAME_LENGTH = 64;
export const MAX_DESCRIPTION_LENGTH = 1024;
export const ALLOWED_PROPERTIES = new Set(["name", "description", "license", "allowed-tools", "metadata"]);

/** The exact binary-distribution platform matrix (`bun build --compile
 * --target=bun-<platform>` names). No other target is ever produced. */
export const PLATFORMS = ["darwin-arm64", "windows-x64"] as const;

/** Dev-built local platform binaries that must never leak into a packaged
 * `.skill` (they belong under a skill's `bin/`, produced by a previous local
 * `--platform` run, and are excluded from every walked entry regardless of
 * which platform is being packaged right now — see Step 4 of this task). Matches
 * e.g. `bin/eval-skill-darwin-arm64` or `bin/eval-skill-windows-x64.exe`.
 * `linux` stays in the pattern even though linux-x64 left the build matrix:
 * a stale pre-removal dev build sitting in `bin/` must still be excluded. */
const DEV_BINARY_PATTERN = /^bin\/.+-(darwin|linux|windows)-[a-z0-9_]+(\.exe)?$/;

/** Splits `--platform <value>|--platform=<value>` and `--entry
 * <value>|--entry=<value>` out of `argv`, leaving every other token (including
 * `-h`/`--help` and the skill-folder/output-directory positionals) untouched
 * and in order. `--platform all` expands to every entry in `PLATFORMS`; any
 * other value must be one of `PLATFORMS` exactly, or this throws. Consumed by
 * `main` before any of package_skill.py's original positional-argv logic
 * runs, so that logic sees an argv indistinguishable from today's when
 * neither flag is present (byte-identical no-flag behavior). */
export function parsePlatformArgs(argv: string[]): { positional: string[]; platforms: string[]; entry?: string } {
  const positional: string[] = [];
  let platforms: string[] = [];
  let entry: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--platform") {
      const value = argv[++i];
      if (value === undefined) {
        throw new Error("--platform requires a value");
      }
      platforms = resolvePlatformValue(value);
    } else if (arg.startsWith("--platform=")) {
      platforms = resolvePlatformValue(arg.slice("--platform=".length));
    } else if (arg === "--entry") {
      const value = argv[++i];
      if (value === undefined) {
        throw new Error("--entry requires a value");
      }
      entry = value;
    } else if (arg.startsWith("--entry=")) {
      entry = arg.slice("--entry=".length);
    } else {
      positional.push(arg);
    }
  }

  return { positional, platforms, entry };
}

function resolvePlatformValue(value: string): string[] {
  if (value === "all") {
    return [...PLATFORMS];
  }
  if (!(PLATFORMS as readonly string[]).includes(value)) {
    throw new Error(`Unknown --platform '${value}'. Expected one of: all, ${PLATFORMS.join(", ")}`);
  }
  return [value];
}

/** The `bin/` entry name a compiled platform binary is injected under: `bin/
 * <skillName>-<platform>`, with `.exe` appended only for the windows target
 * (the naming SKILL.md's CLI-resolution preamble tells the agent to look
 * for). */
export function binaryEntryName(skillName: string, platform: string): string {
  return `bin/${skillName}-${platform}${platform.startsWith("windows") ? ".exe" : ""}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python `type(x).__name__` for the value shapes `validate_skill`'s error
 * messages surface (a frontmatter `name`/`description` of the wrong type). */
function pyTypeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  if (typeof value === "string") return "str";
  if (Array.isArray(value)) return "list";
  if (typeof value === "object") return "dict";
  return typeof value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `Path.resolve(strict=False)` equivalent: fully resolve every symlink that
 * actually exists, then lexically append whatever tail doesn't. See
 * `validate_mounts.ts`/`generate_openai_yaml.ts` for the shared rationale —
 * Node's `fs.realpathSync` throws the moment any component is missing,
 * unlike Python's `Path.resolve()`. */
function resolvePathLoose(inputPath: string): string {
  const abs = resolvePath(inputPath);
  const rootLen = abs.indexOf(sep) === 0 ? 1 : 0;
  const root = abs.slice(0, rootLen) || sep;
  const remaining = abs
    .slice(root.length)
    .split(sep)
    .filter((part) => part !== "");
  let current = root;
  let linkHops = 0;
  while (remaining.length > 0) {
    const next = remaining.shift()!;
    const candidate = current === root ? root + next : join(current, next);
    let isSymlink = false;
    try {
      isSymlink = lstatSync(candidate).isSymbolicLink();
    } catch {
      current = candidate;
      continue;
    }
    if (isSymlink) {
      linkHops++;
      if (linkHops > 100) {
        throw new Error(`ELOOP: too many symbolic links resolving '${inputPath}'`);
      }
      const target = readlinkSync(candidate);
      if (isAbsolute(target)) {
        const targetRootLen = target.indexOf(sep) === 0 ? 1 : 0;
        const targetRoot = target.slice(0, targetRootLen) || sep;
        const targetParts = target
          .slice(targetRoot.length)
          .split(sep)
          .filter((part) => part !== "");
        remaining.unshift(...targetParts);
        current = targetRoot;
      } else {
        remaining.unshift(...target.split(sep).filter((part) => part !== ""));
      }
      continue;
    }
    current = candidate;
  }
  return current;
}

/** Python `Path(path).resolve()` (strict=False): if the path already
 * exists, `realpathSync` resolves it in one call; otherwise fall back to
 * the component-by-component loose resolver for the not-yet-existing
 * tail. */
function resolveLikePython(inputPath: string): string {
  return existsSync(inputPath) ? realpathSync(inputPath) : resolvePathLoose(inputPath);
}

const FRONTMATTER_PATTERN = /^---\n([\s\S]*?)\n---/;

/** YAML 1.1 (PyYAML, py's parser) recognizes `yes`/`no`/`on`/`off` as
 * boolean scalars in addition to `true`/`false`; YAML 1.2 (`Bun.YAML`,
 * this port's parser) only recognizes `true`/`false` -- those extra words
 * round-trip as plain strings instead. Verified empirically:
 * `Bun.YAML.parse("name: yes").name` is the string `"yes"`, while
 * PyYAML's `yaml.safe_load("name: yes")["name"]` is the boolean `True`.
 * Left unhandled, an unquoted `name: yes`/`description: off` frontmatter
 * would pass this port's "must be a string" check (and potentially the
 * rest of validation) while the real script rejects it -- a verdict
 * flip, not just a message-text difference.
 *
 * PyYAML's bool resolver, unlike a case-*insensitive* match, only
 * recognizes exactly these 12 literal spellings -- all-lowercase,
 * all-uppercase, or leading-capital -- per its actual resolver regex
 * (`yes|Yes|YES|no|No|NO|on|On|ON|off|Off|OFF`); any other casing
 * (`yEs`, `nO`, `oFf`, ...) stays a plain string in PyYAML too. An
 * earlier version of this regex used `/^(?:yes|no|on|off)$/i` (fully
 * case-insensitive), which over-matched those other-cased spellings and
 * introduced a regression: `description: yEs` is a valid string in BOTH
 * yaml editions, but that broader regex reclassified it to a boolean
 * anyway, making this port reject a skill py accepts. `true`/`false`
 * don't need a matching list here: `Bun.YAML` already restricts them to
 * the same `true|True|TRUE|false|False|FALSE` set PyYAML does (verified
 * empirically), so those six spellings already converge without help. */
const YAML11_ONLY_BOOL = /^(?:yes|Yes|YES|no|No|NO|on|On|ON|off|Off|OFF)$/;

/** Reclassifies `value` (as already parsed by `Bun.YAML.parse`) back to a
 * boolean when the raw frontmatter source has `key` bound, on its own
 * line, to a bare (unquoted) scalar drawn from `YAML11_ONLY_BOOL` --
 * matching what PyYAML would have produced for that same source. A
 * *quoted* scalar (`name: "yes"`) is left alone: quoting forces a string
 * in both YAML editions, so there's no divergence to correct, and the
 * quote characters surviving in the raw line (but not in the parsed
 * value) is exactly what lets this tell the two cases apart without a
 * full YAML AST. Restricted to a same-line `key: scalar` shape, which is
 * how every real skill's frontmatter is written. */
function reclassifyYaml11Bool(rawFrontmatter: string, key: "name" | "description", value: unknown): unknown {
  if (typeof value !== "string" || !YAML11_ONLY_BOOL.test(value)) {
    return value;
  }
  const lineMatch = new RegExp(`^${key}:[ \\t]*(\\S.*?)[ \\t]*$`, "m").exec(rawFrontmatter);
  if (!lineMatch || lineMatch[1] !== value) {
    return value;
  }
  return /^(?:yes|on)$/i.test(value);
}

/** Packaging gate: the frontmatter/name/TODO subset of Tier 0 lint.
 *
 * eval-skill's validate_skill.py remains the full lint; this guard exists so
 * the packaging entry point alone can't ship an unfinished scaffold. Port of
 * `validate_skill`. */
export function validateSkill(skillPath: string): [boolean, string] {
  const skillMd = join(skillPath, "SKILL.md");
  if (!existsSync(skillMd)) {
    return [false, "SKILL.md not found"];
  }

  let content: string;
  try {
    content = readFileSync(skillMd, "utf-8");
  } catch (error) {
    return [false, `SKILL.md unreadable: ${errorMessage(error)}`];
  }
  if (!content.startsWith("---")) {
    return [false, "No YAML frontmatter found"];
  }

  const match = FRONTMATTER_PATTERN.exec(content);
  if (!match) {
    return [false, "Invalid frontmatter format"];
  }

  let frontmatter: unknown;
  try {
    frontmatter = Bun.YAML.parse(match[1]!);
  } catch (error) {
    return [false, `Invalid YAML in frontmatter: ${errorMessage(error)}`];
  }
  if (!isPlainObject(frontmatter)) {
    return [false, "Frontmatter must be a YAML dictionary"];
  }

  const unexpectedKeys = Object.keys(frontmatter)
    .filter((key) => !ALLOWED_PROPERTIES.has(key))
    .sort();
  if (unexpectedKeys.length > 0) {
    const allowed = [...ALLOWED_PROPERTIES].sort().join(", ");
    return [
      false,
      `Unexpected frontmatter key(s): ${unexpectedKeys.join(", ")}. Allowed properties are: ${allowed}`,
    ];
  }

  if (!("name" in frontmatter)) {
    return [false, "Missing 'name' in frontmatter"];
  }
  if (!("description" in frontmatter)) {
    return [false, "Missing 'description' in frontmatter"];
  }

  const nameRaw = reclassifyYaml11Bool(match[1]!, "name", frontmatter["name"]);
  if (typeof nameRaw !== "string") {
    return [false, `Name must be a string, got ${pyTypeName(nameRaw)}`];
  }
  const name = nameRaw.trim();
  if (!name) {
    return [false, "Name cannot be empty"];
  }
  if (!NAME_PATTERN.test(name)) {
    return [
      false,
      `Name '${name}' should be hyphen-case (lowercase letters and digits, single hyphens between words)`,
    ];
  }
  if (name.length > MAX_NAME_LENGTH) {
    return [false, `Name is too long (${name.length} characters). Maximum is ${MAX_NAME_LENGTH} characters.`];
  }
  const folderName = basename(resolveLikePython(skillPath));
  if (folderName !== name) {
    return [false, `Folder name '${folderName}' must match skill name '${name}'`];
  }

  const descriptionRaw = reclassifyYaml11Bool(match[1]!, "description", frontmatter["description"]);
  if (typeof descriptionRaw !== "string") {
    return [false, `Description must be a string, got ${pyTypeName(descriptionRaw)}`];
  }
  const description = descriptionRaw.trim();
  if (!description) {
    return [false, "Description cannot be empty"];
  }
  if (description.includes("<") || description.includes(">")) {
    return [false, "Description cannot contain angle brackets (< or >)"];
  }
  if (description.length > MAX_DESCRIPTION_LENGTH) {
    return [
      false,
      `Description is too long (${description.length} characters). Maximum is ${MAX_DESCRIPTION_LENGTH} characters.`,
    ];
  }

  if (content.includes("[TODO")) {
    return [false, "SKILL.md still contains [TODO scaffold placeholder(s) — finish the skill before packaging"];
  }

  return [true, "Skill is valid!"];
}

/** Minimal `fnmatch.translate`-equivalent for the glob shapes this module
 * actually declares (`*`, `?`) — no bracket-expression support, since
 * `EXCLUDE_GLOBS` only ever contains `"*.pyc"`. Case sensitivity mirrors
 * `fnmatch.fnmatch`'s `os.path.normcase`: case-sensitive on POSIX,
 * case-insensitive on Windows. */
function fnmatchSimple(name: string, pattern: string): boolean {
  let re = "";
  for (const ch of pattern) {
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  const flags = process.platform === "win32" ? "i" : "";
  return new RegExp(`^${re}$`, flags).test(name);
}

/** Port of `should_exclude`. `relParts` is the path, split into components,
 * relative to the skill folder's *parent* — so `relParts[0]` is the skill
 * folder name itself and `relParts[1]` (when present) is the first
 * subdir/file directly under it, matching py's `rel_path.parts`. */
export function shouldExclude(relParts: string[]): boolean {
  if (relParts.some((part) => EXCLUDE_DIRS.has(part))) {
    return true;
  }
  if (relParts.length > 1 && ROOT_EXCLUDE_DIRS.has(relParts[1]!)) {
    return true;
  }
  const name = relParts[relParts.length - 1]!;
  if (EXCLUDE_FILES.has(name)) {
    return true;
  }
  return EXCLUDE_GLOBS.some((pattern) => fnmatchSimple(name, pattern));
}

interface PackageEntry {
  absPath: string;
  relParts: string[];
  excluded: boolean;
  mode: number;
}

/** Unix permission bits (`st_mode & 0o777`) to carry into the zip: `0o755`
 * when any exec bit is set on `st.mode`, else `0o644`. Applied uniformly
 * (owner/group/other) rather than copying the exact source bits -- this is
 * a one-shot export for distribution, not a byte-identical permissions
 * clone, and a uniform 755/644 is what every packaged skill actually needs
 * (the platform binaries `--platform` injects need to run for whoever
 * unpacks them, not just the original owner). */
function modeFromStat(mode: number): number {
  return (mode & 0o111) !== 0 ? 0o755 : 0o644;
}

/** Port of the `skill_path.rglob('*')` file walk inside `package_skill`.
 * Every directory is walked regardless of exclusion status — py's rglob
 * enumerates the whole tree first and applies `should_exclude` per file
 * afterward, so a file deep inside an excluded directory (e.g.
 * `node_modules/leftpad/index.js`) still gets its own individual
 * Added/Skipped line, matching that behavior exactly. Traversal order is
 * sorted (deterministic) — py's rglob order is filesystem-dependent and
 * unspecified, so there is no single "correct" order to match; only the
 * final included-file set and byte contents are a real contract.
 *
 * Symlink handling mirrors `Path.rglob('*')` + `is_file()` exactly, verified
 * empirically against the real script (a symlinked directory is invisible
 * to it — this is NOT an oversight to "fix", it's the actual py behavior
 * being ported): a symlink to a regular file is included as a file (its
 * target's bytes); a symlink to a directory is never followed for
 * recursion and never listed at all (no Added/Skipped line either); a
 * broken symlink is likewise invisible. Only a real (non-symlink)
 * directory is ever recursed into. */
function collectPackageEntries(skillPath: string): PackageEntry[] {
  const skillFolderName = basename(skillPath);
  const results: PackageEntry[] = [];

  function walk(dir: string, parts: string[]): void {
    const names = readdirSync(dir).sort();
    for (const name of names) {
      const abs = join(dir, name);
      const nextParts = [...parts, name];
      let lst;
      try {
        lst = lstatSync(abs);
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        let target;
        try {
          target = statSync(abs); // follows the symlink
        } catch {
          continue; // broken symlink -- invisible, matching py
        }
        if (target.isFile()) {
          const relParts = [skillFolderName, ...nextParts];
          results.push({ absPath: abs, relParts, excluded: shouldExclude(relParts), mode: modeFromStat(target.mode) });
        }
        // A symlinked directory (or anything else) is never recursed into.
        continue;
      }
      if (lst.isDirectory()) {
        walk(abs, nextParts);
      } else if (lst.isFile()) {
        const relParts = [skillFolderName, ...nextParts];
        results.push({ absPath: abs, relParts, excluded: shouldExclude(relParts), mode: modeFromStat(lst.mode) });
      }
    }
  }

  walk(skillPath, []);
  return results;
}

interface ZipEntryInput {
  name: string; // arcname, forward-slash separated (zip's on-disk convention)
  data: Buffer;
  mtime: Date;
  mode: number; // unix permission bits (e.g. 0o755, 0o644) -- see PackageEntry.mode
}

function dosDateTime(mtime: Date): { time: number; date: number } {
  const year = Math.max(1980, mtime.getFullYear());
  const time = (mtime.getHours() << 11) | (mtime.getMinutes() << 5) | Math.floor(mtime.getSeconds() / 2);
  const date = ((year - 1980) << 9) | ((mtime.getMonth() + 1) << 5) | mtime.getDate();
  return { time, date };
}

function isAscii(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.codePointAt(i)! > 0x7f) return false;
  }
  return true;
}

/** Builds a standard (non-ZIP64) ZIP archive: local file headers + central
 * directory + end-of-central-directory record, DEFLATE-compressed via
 * `node:zlib`. Bun has no built-in zip writer and no runtime dependencies
 * are allowed, so this is a from-scratch minimal implementation — verified
 * (see task report) to round-trip through both `unzip` and Python's
 * `zipfile`. Carries unix permission bits into the central directory's
 * external file attributes (high 16 bits, `S_IFREG | mode`) with "version
 * made by" set to host 3 (Unix) so real-world unzip honors them; does NOT
 * carry exact mtimes (kept as a coarse DOS date/time, see `dosDateTime`) —
 * packaging is a one-shot export for distribution, not a byte-identical zip
 * clone, and the task's own comparison contract for round-trip tests is
 * "content listing and file bytes," not archive metadata. */
function buildZip(entries: ZipEntryInput[]): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf-8");
    const flag = isAscii(entry.name) ? 0 : 0x0800;
    const compressed = deflateRawSync(entry.data, { level: 6 });
    const crc = crc32(entry.data) >>> 0;
    const { time, date } = dosDateTime(entry.mtime);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); // version needed to extract (2.0, for DEFLATE)
    local.writeUInt16LE(flag, 6);
    local.writeUInt16LE(8, 8); // compression method: DEFLATE
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28); // extra field length
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(0x0314, 4); // version made by: low byte 20 (spec 2.0), high byte 3 (host: Unix)
    central.writeUInt16LE(20, 6); // version needed to extract
    central.writeUInt16LE(flag, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30); // extra field length
    central.writeUInt16LE(0, 32); // file comment length
    central.writeUInt16LE(0, 34); // disk number start
    central.writeUInt16LE(0, 36); // internal file attributes
    // external file attributes: high 16 bits are the unix st_mode
    // (S_IFREG | permission bits); low 16 bits (DOS attrs) stay 0.
    central.writeUInt32LE(((0o100000 | entry.mode) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42); // relative offset of local header
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralDirSize = centralParts.reduce((sum, buf) => sum + buf.length, 0);
  const centralDirOffset = offset;

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4); // disk number
  eocd.writeUInt16LE(0, 6); // disk with central directory
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(centralDirOffset, 16);
  eocd.writeUInt16LE(0, 20); // comment length

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

/**
 * Package a skill folder into a .skill file.
 *
 * Returns the path to the created .skill file, or `null` on error (matching
 * py's `Path | None` return). Port of `package_skill`.
 */
export function packageSkill(skillPathArg: string, outputDirArg?: string): string | null {
  const skillPath = resolveLikePython(skillPathArg);

  if (!existsSync(skillPath)) {
    console.log(`❌ Error: Skill folder not found: ${skillPath}`);
    return null;
  }
  if (!statSync(skillPath).isDirectory()) {
    console.log(`❌ Error: Path is not a directory: ${skillPath}`);
    return null;
  }

  const skillMd = join(skillPath, "SKILL.md");
  if (!existsSync(skillMd)) {
    console.log(`❌ Error: SKILL.md not found in ${skillPath}`);
    return null;
  }

  console.log("🔍 Validating skill...");
  const [valid, message] = validateSkill(skillPath);
  if (!valid) {
    console.log(`❌ Validation failed: ${message}`);
    console.log("   Please fix the validation errors before packaging.");
    return null;
  }
  console.log(`✅ ${message}\n`);

  const skillName = basename(skillPath);

  // NOTE: py performs the output-directory `mkdir` *outside* its try/except
  // (an mkdir failure there is an uncaught crash in py, exiting 1 with a
  // Python traceback on stderr). Folding it into the same try below keeps
  // this port's error path non-crashing while still exiting 1 — see this
  // task's report (Deviations) for the exact-message caveat that entails.
  try {
    let outputPath: string;
    if (outputDirArg) {
      outputPath = resolveLikePython(outputDirArg);
      mkdirSync(outputPath, { recursive: true });
    } else {
      outputPath = process.cwd();
    }

    const skillFilename = join(outputPath, `${skillName}.skill`);

    const entries = collectPackageEntries(skillPath);
    const zipEntries: ZipEntryInput[] = [];
    for (const entry of entries) {
      const displayName = entry.relParts.join(sep);
      if (entry.excluded) {
        console.log(`  Skipped: ${displayName}`);
        continue;
      }
      console.log(`  Added: ${displayName}`);
      zipEntries.push({
        name: entry.relParts.join("/"),
        data: readFileSync(entry.absPath),
        mtime: statSync(entry.absPath).mtime,
        mode: entry.mode,
      });
    }

    writeFileSync(skillFilename, buildZip(zipEntries));

    console.log(`\n✅ Successfully packaged skill to: ${skillFilename}`);
    return skillFilename;
  } catch (error) {
    console.log(`❌ Error creating .skill file: ${errorMessage(error)}`);
    return null;
  }
}

/** `git rev-parse --short HEAD`, run in the packaging process's own cwd (not
 * the skill folder being packaged -- the build info identifies which
 * skill-forge commit produced the binary, not the target skill's own repo,
 * which a consumer's skill folder typically isn't anyway). Falls back to
 * `"unknown"` on any failure (git missing, not a repo, detached weirdness)
 * rather than letting a build-info nicety crash packaging. */
function getGitCommit(): string {
  try {
    const r = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"]);
    if (r.exitCode === 0) {
      return r.stdout.toString().trim();
    }
  } catch {
    // git not installed, or some other spawn failure -- fall back below.
  }
  return "unknown";
}

interface CompileParams {
  platform: string;
  entry: string;
  outfile: string;
  buildInfo: string;
}

interface CompileOutcome {
  exitCode: number;
  stderr: string;
}

/** Compiles one platform's standalone binary. Extracted as an injectable
 * dependency (`main`'s `deps.compile`) specifically so tests can stub it: the
 * real implementation shells out to `bun build --compile`, which for the
 * darwin/windows *cross*-targets downloads that target's runtime over
 * the network on first use -- unacceptable inside a hermetic test suite. Only
 * the native-target integration test (Step 5) exercises this real function;
 * every other `--platform` test supplies a stub.
 *
 * The `--define` value is built with a SINGLE `JSON.stringify(buildInfo)`,
 * not a double one: `Bun.spawnSync` passes each argv element directly to
 * `execve` (no shell re-parsing in between), so the only thing that needs to
 * turn `buildInfo` into a valid JS string-literal *expression* is one
 * stringify -- e.g. `"fixture abc123 darwin-arm64"`. A second stringify
 * (`JSON.stringify(JSON.stringify(buildInfo))`) was tried and verified,
 * empirically, to be wrong here: it bakes an extra pair of literal quote
 * characters into the runtime value (`BUILD_INFO` ends up being the 30-byte
 * string `"fixture abc123 darwin-arm64"`, quotes included, not the clean
 * 28-byte string), which a real compiled binary's `--version` output would
 * then visibly show. See this task's report (Deviations) for the compile
 * transcript that caught this. */
function defaultCompile({ platform, entry, outfile, buildInfo }: CompileParams): CompileOutcome {
  const r = Bun.spawnSync([
    "bun",
    "build",
    "--compile",
    "--minify",
    `--target=bun-${platform}`,
    entry,
    "--outfile",
    outfile,
    "--define",
    `BUILD_INFO=${JSON.stringify(buildInfo)}`,
  ]);
  return { exitCode: r.exitCode ?? 1, stderr: r.stderr ? r.stderr.toString() : "" };
}

export type CompileFn = (params: CompileParams) => CompileOutcome;

/** `--platform <platform>` packaging: like `packageSkill`, but compiles a
 * standalone binary for `platform` (via `compile`) into a temp dir, injects
 * it at `binaryEntryName(skillName, platform)` (mode `0o755`), and excludes
 * any already-present dev-built local platform binary
 * (`DEV_BINARY_PATTERN`) from the walked entries so a previous local
 * `--platform` run's leftovers never leak into a fresh package. Writes
 * `<outputDir>/<skillName>-<platform>.skill` (never `<skillName>.skill` --
 * that name is reserved for the no-`--platform` path so the two never
 * collide on disk). */
function packageSkillForPlatform(
  skillPathArg: string,
  outputDirArg: string | undefined,
  platform: string,
  entryArg: string | undefined,
  compile: CompileFn,
): string | null {
  const skillPath = resolveLikePython(skillPathArg);

  if (!existsSync(skillPath)) {
    console.log(`❌ Error: Skill folder not found: ${skillPath}`);
    return null;
  }
  if (!statSync(skillPath).isDirectory()) {
    console.log(`❌ Error: Path is not a directory: ${skillPath}`);
    return null;
  }

  const skillMd = join(skillPath, "SKILL.md");
  if (!existsSync(skillMd)) {
    console.log(`❌ Error: SKILL.md not found in ${skillPath}`);
    return null;
  }

  console.log("🔍 Validating skill...");
  const [valid, message] = validateSkill(skillPath);
  if (!valid) {
    console.log(`❌ Validation failed: ${message}`);
    console.log("   Please fix the validation errors before packaging.");
    return null;
  }
  console.log(`✅ ${message}\n`);

  const skillName = basename(skillPath);
  const entry = entryArg ?? join(process.cwd(), "src", skillName, "cli.ts");
  if (!existsSync(entry)) {
    console.log(
      `❌ Error: entry point not found: ${entry} (pass --entry <path/to/cli.ts> for a skill outside this repo's src/ layout)`,
    );
    return null;
  }

  try {
    let outputPath: string;
    if (outputDirArg) {
      outputPath = resolveLikePython(outputDirArg);
      mkdirSync(outputPath, { recursive: true });
    } else {
      outputPath = process.cwd();
    }

    const skillFilename = join(outputPath, `${skillName}-${platform}.skill`);
    const buildInfo = `${skillName} ${getGitCommit()} ${platform}`;

    const tmpDir = mkdtempSync(join(tmpdir(), "package-skill-compile-"));
    try {
      const tmpBin = join(tmpDir, `bin${platform.startsWith("windows") ? ".exe" : ""}`);
      console.log(`🔨 Compiling ${platform} binary...`);
      const compiled = compile({ platform, entry, outfile: tmpBin, buildInfo });
      if (compiled.exitCode !== 0) {
        throw new Error(`bun build failed for ${platform}: ${compiled.stderr}`);
      }

      const entries = collectPackageEntries(skillPath);
      const zipEntries: ZipEntryInput[] = [];
      for (const pkgEntry of entries) {
        const displayName = pkgEntry.relParts.join(sep);
        const relToSkillRoot = pkgEntry.relParts.slice(1).join("/");
        if (pkgEntry.excluded || DEV_BINARY_PATTERN.test(relToSkillRoot)) {
          console.log(`  Skipped: ${displayName}`);
          continue;
        }
        console.log(`  Added: ${displayName}`);
        zipEntries.push({
          name: pkgEntry.relParts.join("/"),
          data: readFileSync(pkgEntry.absPath),
          mtime: statSync(pkgEntry.absPath).mtime,
          mode: pkgEntry.mode,
        });
      }

      const binaryArcname = `${skillName}/${binaryEntryName(skillName, platform)}`;
      console.log(`  Added: ${binaryArcname}`);
      zipEntries.push({
        name: binaryArcname,
        data: readFileSync(tmpBin),
        mtime: new Date(),
        mode: 0o755,
      });

      writeFileSync(skillFilename, buildZip(zipEntries));

      console.log(`\n✅ Successfully packaged skill to: ${skillFilename}`);
      return skillFilename;
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  } catch (error) {
    console.log(`❌ Error creating .skill file: ${errorMessage(error)}`);
    return null;
  }
}

const USAGE_TEXT = `Usage: create-skill package-skill <path/to/skill-folder> [output-directory] [--platform <platform>|all] [--entry <path/to/cli.ts>]

Example:
  create-skill package-skill skills/public/my-skill
  create-skill package-skill skills/public/my-skill ./dist
  create-skill package-skill skills/public/my-skill --platform all
  create-skill package-skill skills/public/my-skill --platform darwin-arm64 --entry src/my-skill/cli.ts`;

/** Port of `main`. `argv` excludes the bun executable and script path
 * (`argv[0]` here corresponds to py's `sys.argv[1]`).
 *
 * py's `main` does not use argparse at all — it indexes `sys.argv`
 * directly — so this deliberately does NOT follow this repo's usual
 * argparse-emulation rules: `-h`/`--help` is recognized only as the FIRST
 * argument (not anywhere on the command line, matching py's
 * `sys.argv[1] in ("-h", "--help")` check verbatim), and any arguments past
 * the second are silently ignored rather than rejected as "unrecognized".
 *
 * `--platform`/`--entry` are a layer on top of that untouched positional
 * logic: `parsePlatformArgs` strips them out of `argv` FIRST, so the
 * remaining `positional` array is byte-identical to today's `argv` whenever
 * neither flag is present, and every existing py-parity behavior above
 * continues to apply to it unchanged. `deps.compile` is only ever supplied by
 * tests (to avoid real `bun build --compile` network/time cost); the real
 * entry point below always uses the default. */
export async function main(argv: string[], deps: { compile?: CompileFn } = {}): Promise<number> {
  const compile = deps.compile ?? defaultCompile;

  let parsed: { positional: string[]; platforms: string[]; entry?: string };
  try {
    parsed = parsePlatformArgs(argv);
  } catch (error) {
    console.log(`❌ Error: ${errorMessage(error)}`);
    return 1;
  }
  const { positional, platforms, entry } = parsed;

  if (positional.length === 0 || positional[0] === "-h" || positional[0] === "--help") {
    console.log(USAGE_TEXT);
    return positional.length === 0 ? 1 : 0;
  }

  const skillPath = positional[0]!;
  const outputDir = positional.length > 1 ? positional[1] : undefined;

  console.log(`📦 Packaging skill: ${skillPath}`);
  if (outputDir) {
    console.log(`   Output directory: ${outputDir}`);
  }
  console.log();

  if (platforms.length === 0) {
    const result = packageSkill(skillPath, outputDir);
    return result ? 0 : 1;
  }

  for (const platform of platforms) {
    const result = packageSkillForPlatform(skillPath, outputDir, platform, entry, compile);
    if (!result) {
      return 1;
    }
  }
  return 0;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
