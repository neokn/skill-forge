#!/usr/bin/env bun
/** Generate and serve a review page for eval results.
 *
 * Port of `generate_review.py`. Reads the workspace directory, discovers
 * runs (directories with `outputs/`), embeds all output data into an HTML
 * page, and serves it via a tiny HTTP server (`Bun.serve` instead of
 * Python's `http.server`). Feedback auto-saves to `feedback.json` in the
 * workspace. Inline XLSX preview uses SheetJS from a CDN (via
 * `viewer.html`, unmodified — this port only replicates the Python side)
 * and therefore requires network access; the rest of the page works fully
 * offline.
 *
 * Usage:
 *     bun generate_review.ts <workspace-path> [--port PORT] [--skill-name NAME]
 *     bun generate_review.ts <workspace-path> --previous-workspace /path/to/old-workspace
 *
 * No dependencies beyond the Bun/Node runtime are required.
 */

import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
// Embedded (not read via readFileSync + import.meta.url) so the template
// survives `bun build --compile`: a compiled binary's filesystem is a
// virtual `/$bunfs/` image that does not contain sibling source files
// reached by a runtime string path, only assets pulled in through Bun's own
// bundler graph -- which a static `with { type: "text" }` import is, and a
// `readFileSync(join(dirname(fileURLToPath(import.meta.url)), ...))` call
// is not. Works unchanged in dev (bare `bun run`) too.
import viewerHtmlTemplate from "./viewer.html" with { type: "text" };

// ---------------------------------------------------------------------------
// Python-parity helpers (local to this file — generate_review.py imports
// nothing from any sibling module, so this port stays self-contained too,
// duplicating the small set of dict/truthiness/repr helpers other ported
// files also carry locally rather than sharing a cross-cutting runtime lib).
// ---------------------------------------------------------------------------

/** True for a plain JSON object (not an array, not null). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python's `type(x).__name__`, only as complete as this module's error
 * messages need. */
function pyTypeNameLite(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (Array.isArray(value)) return "list";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return "int";
  if (typeof value === "string") return "str";
  if (typeof value === "object") return "dict";
  return typeof value;
}

/** Python `dict.get(key, default)`: the default is only used when `key` is
 * ABSENT — a present key mapped to `null` is returned as `null`, never the
 * default. Throws (mirroring `AttributeError: '<type>' object has no
 * attribute 'get'`) when `obj` isn't a mapping — every metadata/grading/
 * feedback blob this module reads is untrusted JSON, and a value that turns
 * out to be a list/string/number where a dict was expected is a genuine
 * crash in the Python original too (the call site is inside a bare
 * `try/except (JSONDecodeError, OSError)` that does NOT list
 * `AttributeError`, so it propagates uncaught there as well). */
function pyGet(obj: unknown, key: string, dflt: unknown = null): unknown {
  if (!isPlainObject(obj)) {
    throw new TypeError(`'${pyTypeNameLite(obj)}' object has no attribute 'get'`);
  }
  return key in obj ? obj[key] : dflt;
}

/** Python subscript access `obj[key]`: throws `PyKeyError` (mirroring
 * `KeyError`) when the key is absent, and a plain `TypeError` (mirroring
 * `TypeError: ... is not subscriptable`) when `obj` isn't a mapping. */
function requireKey(obj: unknown, key: string): unknown {
  if (!isPlainObject(obj)) {
    throw new TypeError(`'${pyTypeNameLite(obj)}' object is not subscriptable`);
  }
  if (!(key in obj)) {
    throw new PyKeyError(key);
  }
  return obj[key];
}

/** Mirrors Python's `KeyError` — distinct from a generic `TypeError` so
 * call sites can catch exactly the exception classes Python's own
 * `except (..., KeyError)` clauses list, and let everything else (a
 * `TypeError`-shaped `AttributeError` stand-in) propagate uncaught. */
class PyKeyError extends Error {
  constructor(key: string) {
    super(`'${key}'`);
    this.name = "PyKeyError";
  }
}

/** Python iteration `for x in value`: throws (mirroring `TypeError: '<type>'
 * object is not iterable`) unless `value` is a list. */
function pyIterable(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new TypeError(`'${pyTypeNameLite(value)}' object is not iterable`);
  }
  return value;
}

/** Python truthiness: `None`, `False`, `0`, `""`, `[]`, `{}` are falsy;
 * everything else (including non-empty containers) is truthy. JS's own
 * falsiness disagrees on `{}`/`[]` (both truthy in JS) and on `[]` in
 * particular (Python's empty list is falsy) — this corrects for both. */
function truthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") {
    return false;
  }
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainObject(value)) return Object.keys(value).length > 0;
  return true;
}

/** Python's `repr()` for a plain string — used to render CLI error-message
 * values the same way argparse does (`invalid int value: 'abc'`). */
function pyReprStr(value: string): string {
  const hasSingle = value.includes("'");
  const hasDouble = value.includes('"');
  const quote = hasSingle && !hasDouble ? '"' : "'";
  let escaped = value.replace(/\\/g, "\\\\");
  escaped = quote === "'" ? escaped.replace(/'/g, "\\'") : escaped.replace(/"/g, '\\"');
  return `${quote}${escaped}${quote}`;
}

/** `statSync`, but folding pathlib's `_ignore_error` behavior in: Python's
 * `Path.exists()`/`Path.is_dir()`/`Path.is_file()` swallow ENOENT/ENOTDIR/
 * ELOOP/EBADF (a broken/missing path) and return `False`, but RE-RAISE any
 * other `OSError` — permission-denied in particular. A naive
 * `existsSync`-style "catch everything, return false" would silently skip
 * unreadable directories where the Python original crashes (verified
 * against a real permission-denied subtree in this repo's own sandbox —
 * see the report's investigation notes); this preserves that crash. */
function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "EBADF") {
      return null;
    }
    throw e;
  }
}

/** Port of `Path.exists()` (see `statOrNull`'s doc comment for the
 * ENOENT-vs-everything-else distinction this preserves). */
function pyExists(path: string): boolean {
  return statOrNull(path) !== null;
}

/** Port of `Path.is_dir()`. */
function isDir(path: string): boolean {
  const st = statOrNull(path);
  return st !== null && st.isDirectory();
}

/** Port of `Path.is_file()`. */
function isFile(path: string): boolean {
  const st = statOrNull(path);
  return st !== null && st.isFile();
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

/** `Path.resolve(strict=False)` equivalent used for `workspace`,
 * `--previous-workspace`, and `--benchmark`: fully resolve every symlink
 * that actually exists (including chains), then lexically append whatever
 * tail component is missing, without erroring. Node's plain `path.resolve`
 * only normalizes (`.`/`..`/separators) and never follows symlinks at all,
 * which silently diverges from Python's `Path.resolve()` the moment any
 * path component is a symlink — notably `/tmp` itself on macOS, a real
 * symlink to `/private/tmp`, so pointing this tool at a `/tmp/...`
 * workspace (an extremely ordinary thing to do) makes Python print
 * `/private/tmp/...` in every "Workspace:"/"Error: ... is not a
 * directory" message while a plain `path.resolve` port would print
 * `/tmp/...` — a real, easily-triggered divergence, not a theoretical one.
 * `fs.realpathSync` resolves symlinks too but throws the instant any
 * component (or the final component itself) doesn't exist — wrong here,
 * since Python's `resolve(strict=False)` default must succeed even for a
 * nonexistent workspace path (the `is_dir()` check right after is what
 * decides the exit-1 "not a directory" error, not `resolve()` itself).
 * Walking one path component at a time and only falling back to literal
 * appending once a component doesn't exist reproduces Python's "resolve as
 * far as possible" behavior. Adapted from the same-shaped, already-reviewed
 * `resolvePathLoose` in `src/create-skill/validate_mounts.ts`
 * (kept as a local copy per this file's usual convention, since
 * `generate_review.py` imports nothing from any sibling module either). */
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

/** Python `str.strip() -> bool`-in-a-boolean-context idiom used by the
 * feedback-map filter (`r.get("feedback", "").strip()`); throws the same
 * `AttributeError`-equivalent Python would when the value isn't a string
 * (uncaught by the surrounding `except (JSONDecodeError, OSError,
 * KeyError)`, since `AttributeError` isn't in that tuple). */
function pyStripTruthy(value: unknown): boolean {
  if (typeof value !== "string") {
    throw new TypeError(`'${pyTypeNameLite(value)}' object has no attribute 'strip'`);
  }
  return value.trim() !== "";
}

// ---------------------------------------------------------------------------
// Python-compatible JSON serialization (`json.dumps(..., ensure_ascii=True)`)
// ---------------------------------------------------------------------------

/** Python's `json.dumps` string-escaping under the (default)
 * `ensure_ascii=True`: every code unit outside printable ASCII (`0x20`
 * through `0x7e`) is emitted as `\uXXXX` (surrogate pairs fall out
 * naturally since JS strings are already UTF-16 and this iterates code
 * units, exactly mirroring CPython's own surrogate-pair emission for
 * codepoints above `0xffff`). `JSON.stringify` never does this — it leaves
 * non-ASCII characters literal — so this is required for byte parity with
 * both the embedded-in-HTML blob and the `feedback.json` file the POST
 * handler writes. */
function pyJsonEncodeString(s: string): string {
  let out = '"';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    const code = s.charCodeAt(i);
    if (ch === '"') out += '\\"';
    else if (ch === "\\") out += "\\\\";
    else if (code === 0x08) out += "\\b";
    else if (code === 0x0c) out += "\\f";
    else if (code === 0x0a) out += "\\n";
    else if (code === 0x0d) out += "\\r";
    else if (code === 0x09) out += "\\t";
    else if (code < 0x20 || code > 0x7e) out += `\\u${code.toString(16).padStart(4, "0")}`;
    else out += ch;
  }
  return out + '"';
}

/** Python's `json.dumps` number formatting, for the value shapes this
 * module ever serializes (plain JS numbers reconstructed from
 * `JSON.parse`). Whether the *original* Python value was `int` or `float`
 * can't be recovered once it has round-tripped through JS's single
 * `number` type — a `1.0` becomes indistinguishable from `1` — this is the
 * same documented gap `generate_report.ts` carries for the same reason. */
function pyJsonNumber(value: number): string {
  return String(value);
}

/** Port of `json.dumps(value, indent=indent)` — compact mode (`indent`
 * omitted) uses Python's default `(", ", ": ")` separators; indent mode
 * uses `(",", ": ")` with the customary newline-per-level layout. Both
 * modes apply `ensure_ascii=True` escaping (see `pyJsonEncodeString`).
 * Object key order follows the input's own insertion order (matching
 * Python dict order) — safe here because every key this module serializes
 * is a named string, never a numeric-looking one that JS would reorder. */
export function pyJsonDumps(value: unknown, indent?: number): string {
  return encodeJsonValue(value, indent, 0);
}

function encodeJsonValue(value: unknown, indent: number | undefined, level: number): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return pyJsonNumber(value);
  if (typeof value === "string") return pyJsonEncodeString(value);
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    if (indent === undefined) {
      return `[${value.map((v) => encodeJsonValue(v, indent, level)).join(", ")}]`;
    }
    const pad = " ".repeat(indent * (level + 1));
    const closePad = " ".repeat(indent * level);
    const items = value.map((v) => pad + encodeJsonValue(v, indent, level + 1));
    return `[\n${items.join(",\n")}\n${closePad}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return "{}";
  if (indent === undefined) {
    return `{${entries
      .map(([k, v]) => `${pyJsonEncodeString(k)}: ${encodeJsonValue(v, indent, level)}`)
      .join(", ")}}`;
  }
  const pad = " ".repeat(indent * (level + 1));
  const closePad = " ".repeat(indent * level);
  const items = entries.map(
    ([k, v]) => `${pad}${pyJsonEncodeString(k)}: ${encodeJsonValue(v, indent, level + 1)}`,
  );
  return `{\n${items.join(",\n")}\n${closePad}}`;
}

// ---------------------------------------------------------------------------
// Constants (ported verbatim from generate_review.py)
// ---------------------------------------------------------------------------

/** Files to exclude from output listings. */
const METADATA_FILES = new Set(["transcript.md", "user_notes.md", "metrics.json"]);

/** Extensions rendered as inline text. */
const TEXT_EXTENSIONS = new Set([
  ".txt", ".md", ".json", ".csv", ".py", ".js", ".ts", ".tsx", ".jsx",
  ".yaml", ".yml", ".xml", ".html", ".css", ".sh", ".rb", ".go", ".rs",
  ".java", ".c", ".cpp", ".h", ".hpp", ".sql", ".r", ".toml",
]);

/** Extensions rendered as inline images. */
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp"]);

/** MIME type overrides for common types. */
const MIME_OVERRIDES: Record<string, string> = {
  ".svg": "image/svg+xml",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** A curated subset of Python's `mimetypes.guess_type()` table, sourced
 * from an actual `mimetypes` dump on this repo's dev box (see the report's
 * investigation notes for the exact command). `mimetypes` is itself
 * OS/Python-version-dependent (it merges in `/etc/mime.types` on POSIX and
 * the Windows registry on Windows, and its built-in defaults have drifted
 * across Python versions) — a fully faithful, deterministic port isn't
 * possible even in principle, so this covers the extensions that actually
 * reach a "mime" field in this module's output: `IMAGE_EXTENSIONS` (`.svg`
 * is handled by `MIME_OVERRIDES` above) and `.pdf`, plus a bounded set of
 * common non-text artifact extensions likely to show up as eval outputs.
 * Anything not listed here falls back to "application/octet-stream" — the
 * same fallback Python's own `get_mime_type` uses when `mimetypes` itself
 * doesn't know the extension (true for a surprising number of them, e.g.
 * `.sqlite`, `.parquet`, `.ipynb`, `.dylib` all come back `None` from
 * `mimetypes.guess_type` on this box too). */
const MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".bmp": "image/bmp",
  ".tiff": "image/tiff",
  ".tif": "image/tiff",
  ".ico": "image/x-icon",
  ".zip": "application/zip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".log": "text/plain",
  ".exe": "application/x-msdownload",
  ".dll": "application/x-msdownload",
  ".msi": "application/x-msdownload",
  ".wasm": "application/wasm",
  ".mp4": "video/mp4",
  ".avi": "video/x-msvideo",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mp3": "audio/mpeg",
  ".wav": "audio/x-wav",
  ".flac": "audio/x-flac",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4a-latm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".doc": "application/msword",
  ".xls": "application/vnd.ms-excel",
  ".ppt": "application/vnd.ms-powerpoint",
  ".rtf": "application/rtf",
  ".epub": "application/epub+zip",
  ".apk": "application/vnd.android.package-archive",
  ".iso": "application/x-iso9660-image",
  ".jar": "application/java-archive",
  ".class": "application/java-vm",
  ".dmg": "application/x-apple-diskimage",
  ".deb": "application/x-debian-package",
};

/** Port of `get_mime_type`. Note: `path.suffix`/`extname` only ever looks
 * at the LAST extension — Python's `mimetypes.guess_type` additionally
 * special-cases compound suffixes like `.tar.gz` (stripping a recognized
 * encoding suffix and guessing the base type underneath, e.g. yielding
 * `application/x-tar` rather than a `.gz`-keyed lookup). That compound-
 * suffix logic is out of scope here — deliberately not replicated, since
 * `MIME_OVERRIDES`/`MIME_TYPES` are both keyed on the single trailing
 * extension only, same as this function's `ext` variable. */
export function getMimeType(path: string): string {
  const ext = extname(path).toLowerCase();
  if (ext in MIME_OVERRIDES) return MIME_OVERRIDES[ext]!;
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

// ---------------------------------------------------------------------------
// Run discovery
// ---------------------------------------------------------------------------

export interface OutputFile {
  name: string;
  type: "text" | "image" | "pdf" | "xlsx" | "binary" | "error";
  content?: string;
  mime?: string;
  data_uri?: string;
  data_b64?: string;
}

export interface Run {
  id: string;
  prompt: string;
  eval_id: unknown;
  outputs: OutputFile[];
  grading: unknown;
}

const SKIP_DIRS = new Set(["node_modules", ".git", "__pycache__", "skill", "inputs"]);

/** Python tuple-comparison semantics for the `eval_id` component of
 * `find_runs`'s sort key. Reproduces a real (if obscure) Python 3 crash:
 * `(None, id)` and `(3, id)` tuples are NOT comparable — `list.sort()`
 * raises `TypeError: '<' not supported between instances of 'int' and
 * 'NoneType'` the moment it needs to compare a `None` eval_id against a
 * numeric one. This is reachable with data actually in this repo: running
 * against a workspace that mixes runs discovered via nested
 * `eval_metadata.json` files (numeric `eval_id`) with runs discovered
 * where no `eval_metadata.json` exists anywhere up the chain (`eval_id`
 * stays `None`) crashes the real `generate_review.py` today — verified by
 * running it against `result/eval-skill` (mixes `iteration-1`/`iteration-2`
 * subtrees that have per-eval metadata with a `harness-failures` subtree
 * that has none) during this port's investigation. Per the project's
 * "crash parity" convention this is reproduced rather than silently fixed;
 * see the report's Concerns section. */
function pyCompareEvalId(a: unknown, b: unknown): number {
  if (a === null && b === null) return 0;
  if (typeof a === "number" && typeof b === "number") return a === b ? 0 : a < b ? -1 : 1;
  const [aName, bName] = [pyTypeNameLite(a), pyTypeNameLite(b)];
  throw new TypeError(`'<' not supported between instances of '${bName}' and '${aName}'`);
}

/** Recursively find directories that contain an `outputs/` subdirectory.
 * Port of `find_runs`. */
export function findRuns(workspace: string): Run[] {
  const runs: Run[] = [];
  findRunsRecursive(workspace, workspace, runs);
  runs.sort((a, b) => {
    // `r.get("eval_id", float("inf"))`: the key is always present on a
    // built run dict (set to `null` when no metadata was found), so the
    // `inf` default is dead code in the Python original too — carried
    // here only as a comment, not live behavior.
    const c = pyCompareEvalId(a.eval_id, b.eval_id);
    if (c !== 0) return c;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return runs;
}

function findRunsRecursive(root: string, current: string, runs: Run[]): void {
  if (!isDir(current)) return;

  const outputsDir = join(current, "outputs");
  if (isDir(outputsDir)) {
    const run = buildRun(root, current);
    if (run) runs.push(run);
    return;
  }

  const children = readdirSync(current).sort();
  for (const name of children) {
    const childPath = join(current, name);
    if (isDir(childPath) && !SKIP_DIRS.has(name)) {
      findRunsRecursive(root, childPath, runs);
    }
  }
}

const EVAL_PROMPT_RE = /## Eval Prompt\n\n([\s\S]*?)(?=\n##|$)/;

/** Build a run dict with prompt, outputs, and grading data. Port of
 * `build_run`. */
export function buildRun(root: string, runDir: string): Run | null {
  let prompt = "";
  let evalId: unknown = null;

  // Find the nearest eval_metadata.json between the run and workspace root.
  const metadataCandidates: string[] = [];
  {
    let current = runDir;
    while (true) {
      metadataCandidates.push(join(current, "eval_metadata.json"));
      if (current === root) break;
      const parent = dirname(current);
      if (parent === current) break; // filesystem root guard (defensive only)
      current = parent;
    }
  }
  for (const candidate of metadataCandidates) {
    if (pyExists(candidate)) {
      let metadata: unknown;
      let parsedOk = false;
      try {
        metadata = JSON.parse(readFileSync(candidate, "utf-8"));
        parsedOk = true;
      } catch {
        // matches `except (json.JSONDecodeError, OSError): pass`
        parsedOk = false;
      }
      if (parsedOk) {
        // Deliberately NOT inside the try above (matching Python: these
        // `.get()` calls run inside the same try/except textually, but
        // AttributeError isn't in the caught tuple, so a non-dict metadata
        // blob crashes here exactly as it would in the original).
        const p = pyGet(metadata, "prompt", "");
        prompt = typeof p === "string" ? p : String(p ?? "");
        evalId = pyGet(metadata, "eval_id", null);
      }
      if (truthy(prompt)) break;
    }
  }

  // Fall back to transcript.md
  if (!truthy(prompt)) {
    for (const candidate of [join(runDir, "transcript.md"), join(runDir, "outputs", "transcript.md")]) {
      if (pyExists(candidate)) {
        try {
          const text = readFileSync(candidate, "utf-8");
          const match = EVAL_PROMPT_RE.exec(text);
          if (match) prompt = match[1]!.trim();
        } catch {
          // matches `except OSError: pass`
        }
        if (truthy(prompt)) break;
      }
    }
  }

  if (!truthy(prompt)) prompt = "(No prompt found)";

  // `str(Path(run_dir).relative_to(root))`: pathlib stringifies a
  // relative-to-itself path as "." (never ""), which matters when the
  // workspace argument points directly at a single run dir (root === runDir).
  // Node's `path.relative` returns "" for that same case, so the empty
  // string is folded back to "." to match.
  const runId = (relative(root, runDir) || ".").replaceAll("/", "-").replaceAll("\\", "-");

  // Collect output files
  const outputsDir = join(runDir, "outputs");
  const outputFiles: OutputFile[] = [];
  if (isDir(outputsDir)) {
    const names = readdirSync(outputsDir).sort();
    for (const name of names) {
      const filePath = join(outputsDir, name);
      if (isFile(filePath) && !METADATA_FILES.has(name)) {
        outputFiles.push(embedFile(filePath));
      }
    }
  }

  // Load grading if present
  let grading: unknown = null;
  for (const candidate of [join(runDir, "grading.json"), join(dirname(runDir), "grading.json")]) {
    if (pyExists(candidate)) {
      try {
        grading = JSON.parse(readFileSync(candidate, "utf-8"));
      } catch {
        // matches `except (json.JSONDecodeError, OSError): pass` — grading
        // keeps whatever value it already held (NOT reset to null here).
      }
      if (truthy(grading)) break;
    }
  }

  return { id: runId, prompt, eval_id: evalId, outputs: outputFiles, grading };
}

/** Read a file and return an embedded representation. Port of
 * `embed_file`. Text is decoded as UTF-8 with `errors="replace"` semantics
 * (invalid byte sequences become U+FFFD) via `TextDecoder`'s default
 * non-fatal mode — matching Python's `read_text(errors="replace")` under
 * the near-universal assumption both sides run under a UTF-8 locale (this
 * module never sets an explicit encoding on either side). */
export function embedFile(path: string): OutputFile {
  const ext = extname(path).toLowerCase();
  const mime = getMimeType(path);
  const name = basename(path);

  if (TEXT_EXTENSIONS.has(ext)) {
    let content: string;
    try {
      content = new TextDecoder("utf-8", { fatal: false }).decode(readFileSync(path));
    } catch {
      content = "(Error reading file)";
    }
    return { name, type: "text", content };
  }

  if (IMAGE_EXTENSIONS.has(ext)) {
    let b64: string;
    try {
      b64 = readFileSync(path).toString("base64");
    } catch {
      return { name, type: "error", content: "(Error reading file)" };
    }
    return { name, type: "image", mime, data_uri: `data:${mime};base64,${b64}` };
  }

  if (ext === ".pdf") {
    let b64: string;
    try {
      b64 = readFileSync(path).toString("base64");
    } catch {
      return { name, type: "error", content: "(Error reading file)" };
    }
    return { name, type: "pdf", data_uri: `data:${mime};base64,${b64}` };
  }

  if (ext === ".xlsx") {
    let b64: string;
    try {
      b64 = readFileSync(path).toString("base64");
    } catch {
      return { name, type: "error", content: "(Error reading file)" };
    }
    return { name, type: "xlsx", data_b64: b64 };
  }

  // Binary / unknown — base64 download link
  let b64: string;
  try {
    b64 = readFileSync(path).toString("base64");
  } catch {
    return { name, type: "error", content: "(Error reading file)" };
  }
  return { name, type: "binary", mime, data_uri: `data:${mime};base64,${b64}` };
}

// ---------------------------------------------------------------------------
// Previous-iteration loading
// ---------------------------------------------------------------------------

export interface PreviousEntry {
  feedback: string;
  outputs: OutputFile[];
}

/** Load previous iteration's feedback and outputs. Port of
 * `load_previous_iteration`. Returns a map of `run_id -> {feedback, outputs}`. */
export function loadPreviousIteration(workspace: string): Record<string, PreviousEntry> {
  const result: Record<string, PreviousEntry> = {};

  // Load feedback
  let feedbackMap: Record<string, string> = {};
  const feedbackPath = join(workspace, "feedback.json");
  if (pyExists(feedbackPath)) {
    try {
      const data = JSON.parse(readFileSync(feedbackPath, "utf-8"));
      // `data.get("reviews", [])` — throws (AttributeError-equivalent,
      // uncaught below) if `data` isn't a dict; matches Python exactly.
      const reviews = pyIterable(pyGet(data, "reviews", []));
      const map: Record<string, string> = {};
      for (const r of reviews) {
        // Python evaluates the filter BEFORE the key/value subscripts —
        // an entry that fails the filter never risks a KeyError on
        // "run_id"/"feedback" at all.
        if (!pyStripTruthy(pyGet(r, "feedback", ""))) continue;
        const runId = requireKey(r, "run_id");
        const feedbackVal = requireKey(r, "feedback");
        map[String(runId)] = String(feedbackVal);
      }
      // Only commits once the whole comprehension succeeds — matches
      // Python: `feedback_map = {...}` never partially assigns if the
      // right-hand side raises partway through.
      feedbackMap = map;
    } catch (e) {
      if (e instanceof SyntaxError || e instanceof PyKeyError || isNodeFsError(e)) {
        // matches `except (JSONDecodeError, OSError, KeyError): pass` —
        // feedbackMap keeps its pre-try value ({}).
      } else {
        throw e;
      }
    }
  }

  // Load runs (to get outputs)
  const prevRuns = findRuns(workspace);
  for (const run of prevRuns) {
    result[run.id] = {
      feedback: feedbackMap[run.id] ?? "",
      outputs: run.outputs,
    };
  }

  // Also add feedback for run_ids that had feedback but no matching run
  for (const [runId, fb] of Object.entries(feedbackMap)) {
    if (!(runId in result)) {
      result[runId] = { feedback: fb, outputs: [] };
    }
  }

  return result;
}

function isNodeFsError(e: unknown): boolean {
  return (
    e instanceof Error &&
    typeof (e as NodeJS.ErrnoException).code === "string" &&
    (e as NodeJS.ErrnoException).code!.startsWith("E")
  );
}

// ---------------------------------------------------------------------------
// HTML generation
// ---------------------------------------------------------------------------

/** Generate the complete standalone HTML page with embedded data. Port of
 * `generate_html`. */
export function generateHtml(
  runs: Run[],
  skillName: string,
  previous?: Record<string, PreviousEntry> | null,
  benchmark?: unknown,
): string {
  const template = viewerHtmlTemplate;

  const previousFeedback: Record<string, string> = {};
  const previousOutputs: Record<string, OutputFile[]> = {};
  if (previous) {
    for (const [runId, data] of Object.entries(previous)) {
      if (truthy(data.feedback)) previousFeedback[runId] = data.feedback;
      if (truthy(data.outputs)) previousOutputs[runId] = data.outputs;
    }
  }

  const embedded: Record<string, unknown> = {
    skill_name: skillName,
    runs,
    previous_feedback: previousFeedback,
    previous_outputs: previousOutputs,
  };
  if (truthy(benchmark)) {
    embedded["benchmark"] = benchmark;
  }

  // Escape </script>-breaking sequences; valid JSON string escapes, JS
  // parses fine.
  const dataJson = pyJsonDumps(embedded)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");

  return template.replace("/*__EMBEDDED_DATA__*/", `const EMBEDDED_DATA = ${dataJson};`);
}

// ---------------------------------------------------------------------------
// HTTP server (Bun.serve, zero dependencies)
// ---------------------------------------------------------------------------

export interface ServerContext {
  workspace: string;
  skillName: string;
  feedbackPath: string;
  previous: Record<string, PreviousEntry>;
  benchmarkPath: string | null;
}

/** Port of `BaseHTTPRequestHandler.handle_one_request`'s method dispatch:
 * `mname = "do_" + self.command; if not hasattr(self, mname): send_error(501,
 * "Unsupported method (%r)" % self.command)`. `ReviewHandler` only defines
 * `do_GET`/`do_POST` — every other method (verified against a real running
 * `python3 generate_review.py` server for DELETE, PUT, and HEAD, on both `/`
 * and `/api/feedback`) gets 501, unconditionally, before any path routing
 * even runs. A 404 is reserved for a GET/POST whose *path* doesn't match any
 * route (`ReviewHandler.do_GET`/`do_POST`'s own trailing `else:
 * self.send_error(404)`). The body below reproduces `http.server`'s actual
 * `DEFAULT_ERROR_MESSAGE` template and this box's real Python 3.9 output
 * (`str(HTTPStatus.NOT_IMPLEMENTED)` renders as `"HTTPStatus.NOT_IMPLEMENTED"`
 * pre-3.11; that enum `str()` formatting changed in 3.11, so this is
 * necessarily a snapshot of one Python version's rendering, not a portable
 * constant — nothing pins it either way, since no pytest covers this file). */
function unsupportedMethodResponse(method: string): Response {
  const body = `<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01//EN"
        "http://www.w3.org/TR/html4/strict.dtd">
<html>
    <head>
        <meta http-equiv="Content-Type" content="text/html;charset=utf-8">
        <title>Error response</title>
    </head>
    <body>
        <h1>Error response</h1>
        <p>Error code: 501</p>
        <p>Message: Unsupported method (${pyReprStr(method)}).</p>
        <p>Error code explanation: HTTPStatus.NOT_IMPLEMENTED - Server does not support this operation.</p>
    </body>
</html>
`;
  return new Response(body, {
    status: 501,
    statusText: `Unsupported method (${pyReprStr(method)})`,
    headers: { "Content-Type": "text/html;charset=utf-8" },
  });
}

/** Handle one HTTP request. Port of `ReviewHandler.do_GET`/`do_POST`, plus
 * the 501 method-dispatch fallback described in `unsupportedMethodResponse`.
 * Regenerates the HTML on each `/` request so refreshing the browser picks
 * up new eval outputs without restarting the server — same as the Python
 * handler's doc comment describes.
 *
 * The 404 response body (unmatched path on a supported method) is NOT a
 * port of `BaseHTTPRequestHandler.send_error`'s default HTML error page —
 * nothing in the Python source pins that page's exact bytes (no pytest
 * covers this file at all), and it is pure server plumbing never surfaced
 * to a CLI contract, so a minimal empty 404 body is used instead. See the
 * report's Deviations section. (The 501 case above gets the fuller
 * treatment because the coordinator's fix-round-1 review asked for it
 * specifically and it was cheap to get right once verified against a real
 * server.) */
export async function handleRequest(ctx: ServerContext, req: Request): Promise<Response> {
  if (req.method !== "GET" && req.method !== "POST") {
    return unsupportedMethodResponse(req.method);
  }

  const url = new URL(req.url);

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const runs = findRuns(ctx.workspace);
    let benchmark: unknown = null;
    if (ctx.benchmarkPath !== null && pyExists(ctx.benchmarkPath)) {
      try {
        benchmark = JSON.parse(readFileSync(ctx.benchmarkPath, "utf-8"));
      } catch {
        // matches `except (json.JSONDecodeError, OSError): pass`
      }
    }
    const html = generateHtml(runs, ctx.skillName, ctx.previous, benchmark);
    return new Response(html, {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }

  if (req.method === "GET" && url.pathname === "/api/feedback") {
    const data = pyExists(ctx.feedbackPath) ? readFileSync(ctx.feedbackPath) : Buffer.from("{}");
    return new Response(data, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (req.method === "POST" && url.pathname === "/api/feedback") {
    const body = await req.text();
    try {
      const data = JSON.parse(body);
      if (!isPlainObject(data) || !("reviews" in data)) {
        throw new Error("Expected JSON object with 'reviews' key");
      }
      writeFileSync(ctx.feedbackPath, `${pyJsonDumps(data, 2)}\n`, "utf-8");
      return new Response('{"ok":true}', {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    } catch (e) {
      // Python's except tuple here is (JSONDecodeError, OSError, ValueError)
      // — but those are the only exception types reachable through this
      // block in the first place (JSON.parse, our own thrown Error, or a
      // write failure), so catching broadly is equivalent in practice.
      const message = e instanceof Error ? e.message : String(e);
      return new Response(pyJsonDumps({ error: message }), {
        status: 500,
        headers: { "Content-Type": "application/json" },
      });
    }
  }

  return new Response(null, { status: 404 });
}

/** Injectable side effects: subprocess spawning, killing, and opening a
 * browser. Tests override these instead of monkeypatching, per this port's
 * "deps" convention; restore the originals afterward. */
export const deps = {
  /** Kill any process listening on the given port. Port of `_kill_port`.
   * Best-effort throughout, matching the Python original: a missing `lsof`,
   * a timed-out `lsof`, or a PID that can't be signaled are all silently
   * ignored, never surfaced as an error to the caller. */
  killPort: async (port: number): Promise<void> => {
    const lsofPath = Bun.which("lsof");
    if (lsofPath === null) {
      process.stderr.write("Note: lsof not found, cannot check if port is in use\n");
      return;
    }
    const TIMED_OUT = Symbol("lsof-timeout");
    let stdout: string;
    try {
      const proc = Bun.spawn([lsofPath, "-ti", `:${port}`], { stdout: "pipe", stderr: "ignore" });
      const result = await Promise.race([
        new Response(proc.stdout).text(),
        new Promise<typeof TIMED_OUT>((resolve) => setTimeout(() => resolve(TIMED_OUT), 5000)),
      ]);
      if (result === TIMED_OUT) {
        try {
          proc.kill();
        } catch {
          // best effort
        }
        return; // matches `except subprocess.TimeoutExpired: pass`
      }
      stdout = result;
      await proc.exited;
    } catch {
      return;
    }
    const trimmed = stdout.trim();
    if (trimmed) {
      for (const rawPid of trimmed.split("\n")) {
        const pidStr = rawPid.trim();
        if (!pidStr) continue;
        if (!/^\s*[+-]?\d+\s*$/.test(pidStr)) continue; // matches `except ValueError: pass`
        try {
          process.kill(Number(pidStr), "SIGTERM");
        } catch {
          // matches `except ProcessLookupError: pass`
        }
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
    }
  },

  /** Open the viewer in the default browser. Port of `webbrowser.open`,
   * narrowed to this project's three supported platforms. Best-effort: a
   * missing opener binary is swallowed, matching `webbrowser.open`'s own
   * tolerant failure (it returns `False` rather than raising). */
  openBrowser: (url: string): void => {
    try {
      if (process.platform === "darwin") {
        Bun.spawn(["open", url], { stdout: "ignore", stderr: "ignore" });
      } else if (process.platform === "win32") {
        Bun.spawn(["cmd", "/c", "start", "", url], { stdout: "ignore", stderr: "ignore" });
      } else {
        Bun.spawn(["xdg-open", url], { stdout: "ignore", stderr: "ignore" });
      }
    } catch {
      // best-effort
    }
  },
};

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const PROG = "generate_review.ts";
const USAGE = `usage: ${PROG} [-h] [--port PORT] [--skill-name SKILL_NAME]
                      [--previous-workspace PREVIOUS_WORKSPACE]
                      [--benchmark BENCHMARK] [--static STATIC]
                      [--kill-port] [--open]
                      workspace`;
const HELP_TEXT = `${USAGE}

Generate and serve eval review

positional arguments:
  workspace             Path to workspace directory

options:
  -h, --help            show this help message and exit
  --port PORT, -p PORT  Server port (default: 3117)
  --skill-name SKILL_NAME, -n SKILL_NAME
                        Skill name for header
  --previous-workspace PREVIOUS_WORKSPACE
                        Path to previous iteration's workspace (shows old
                        outputs and feedback as context)
  --benchmark BENCHMARK
                        Path to benchmark.json to show in the Benchmark tab
  --static STATIC, -s STATIC
                        Write standalone HTML to this path instead of starting
                        a server
  --kill-port           If the port is in use, terminate the process listening
                        on it
  --open                Open the viewer in the default browser after starting
                        the server
`;

/** argparse's negative-number carve-out: a token matching `^-\d+$` or
 * `^-\d*\.\d+$` is treated as a plain value, never as "looks like another
 * option" — even when consumed as a value for a `type=str` flag — as long
 * as no option string in the parser itself looks like a negative number
 * (true here: `-h`/`-p`/`-n`/`-s` are all letters). Verified against real
 * argparse during this port's investigation (`--skill-name -5` parses to
 * `skill_name='-5'`, NOT an "expected one argument" error). */
const NEGATIVE_NUMBER_RE = /^-\d+$|^-\d*\.\d+$/;

/** True when `token` would make argparse treat it as "another option"
 * rather than as a value being consumed by the previous flag — the
 * `_parse_optional` rule: starts with a prefix char, isn't bare `-`, isn't
 * a negative number (given this parser has no negative-number-shaped
 * option strings), and contains no space. */
function looksLikeOption(token: string): boolean {
  if (!token.startsWith("-")) return false;
  if (token.length === 1) return false;
  if (NEGATIVE_NUMBER_RE.test(token)) return false;
  if (token.includes(" ")) return false;
  return true;
}

/** Python `int()` semantics: optional surrounding whitespace, optional
 * sign, digits only — rejects `"5.0"`, `"1e1"`, `"0x5"`, and `""`, all of
 * which `Number()` would happily accept. */
function parsePyInt(value: string): number | null {
  if (!/^\s*[+-]?\d+\s*$/.test(value)) return null;
  return Number(value.trim());
}

/** Port of `generate_review.py`'s `main()`. See the module doc comment for
 * usage; flags: positional `workspace`; `--port`/`-p` (int, default 3117);
 * `--skill-name`/`-n`; `--previous-workspace` (long only); `--benchmark`
 * (long only); `--static`/`-s`; `--kill-port` (flag); `--open` (flag).
 *
 * Argument errors mirror argparse: missing/duplicate positional, an
 * unrecognized flag, a value-flag missing its value (or whose next token
 * looks like another flag), an out-of-`int()`-grammar `--port`, or an
 * explicit `=value` on a boolean flag all print a usage+error message to
 * stderr and return exit code 2 (see the report for the real-argparse
 * transcripts this was checked against). Unrecognized-flags/extra-
 * positionals are collected and reported together at the end, exactly like
 * argparse's `parse_known_args` + leftover check — NOT fail-fast on the
 * first bad token (verified: `--port abc --bogus` reports the `--port`
 * type error, not the `--bogus` one, regardless of which comes first).
 *
 * The live-server path never returns until SIGINT (mirroring Python's
 * `server.serve_forever()` inside a `try/except KeyboardInterrupt`) — the
 * entry point below does `process.exit(await main(...))`, so an early
 * return here would tear the server down immediately after starting it. */
export async function main(argv: string[]): Promise<number> {
  let port = 3117;
  let skillNameArg: string | null = null;
  let previousWorkspaceArg: string | null = null;
  let benchmarkArg: string | null = null;
  let staticArg: string | null = null;
  let killPort = false;
  let openFlag = false;
  const positionals: string[] = [];
  const unrecognized: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;

    if (arg === "-h" || arg === "--help") {
      process.stdout.write(HELP_TEXT);
      return 0;
    } else if (arg === "--port" || arg === "-p") {
      const value = argv[i + 1];
      if (value === undefined || looksLikeOption(value)) {
        process.stderr.write(`${USAGE}\n${PROG}: error: argument --port/-p: expected one argument\n`);
        return 2;
      }
      i++;
      const parsed = parsePyInt(value);
      if (parsed === null) {
        process.stderr.write(
          `${USAGE}\n${PROG}: error: argument --port/-p: invalid int value: ${pyReprStr(value)}\n`,
        );
        return 2;
      }
      port = parsed;
    } else if (arg.startsWith("--port=")) {
      const value = arg.slice("--port=".length);
      const parsed = parsePyInt(value);
      if (parsed === null) {
        process.stderr.write(
          `${USAGE}\n${PROG}: error: argument --port/-p: invalid int value: ${pyReprStr(value)}\n`,
        );
        return 2;
      }
      port = parsed;
    } else if (arg.startsWith("-p") && arg.length > 2 && arg[1] !== "-") {
      const value = arg.slice(2);
      const parsed = parsePyInt(value);
      if (parsed === null) {
        process.stderr.write(
          `${USAGE}\n${PROG}: error: argument --port/-p: invalid int value: ${pyReprStr(value)}\n`,
        );
        return 2;
      }
      port = parsed;
    } else if (arg === "--skill-name" || arg === "-n") {
      const value = argv[i + 1];
      if (value === undefined || looksLikeOption(value)) {
        process.stderr.write(`${USAGE}\n${PROG}: error: argument --skill-name/-n: expected one argument\n`);
        return 2;
      }
      i++;
      skillNameArg = value;
    } else if (arg.startsWith("--skill-name=")) {
      skillNameArg = arg.slice("--skill-name=".length);
    } else if (arg.startsWith("-n") && arg.length > 2 && arg[1] !== "-") {
      skillNameArg = arg.slice(2);
    } else if (arg === "--previous-workspace") {
      const value = argv[i + 1];
      if (value === undefined || looksLikeOption(value)) {
        process.stderr.write(`${USAGE}\n${PROG}: error: argument --previous-workspace: expected one argument\n`);
        return 2;
      }
      i++;
      previousWorkspaceArg = value;
    } else if (arg.startsWith("--previous-workspace=")) {
      previousWorkspaceArg = arg.slice("--previous-workspace=".length);
    } else if (arg === "--benchmark") {
      const value = argv[i + 1];
      if (value === undefined || looksLikeOption(value)) {
        process.stderr.write(`${USAGE}\n${PROG}: error: argument --benchmark: expected one argument\n`);
        return 2;
      }
      i++;
      benchmarkArg = value;
    } else if (arg.startsWith("--benchmark=")) {
      benchmarkArg = arg.slice("--benchmark=".length);
    } else if (arg === "--static" || arg === "-s") {
      const value = argv[i + 1];
      if (value === undefined || looksLikeOption(value)) {
        process.stderr.write(`${USAGE}\n${PROG}: error: argument --static/-s: expected one argument\n`);
        return 2;
      }
      i++;
      staticArg = value;
    } else if (arg.startsWith("--static=")) {
      staticArg = arg.slice("--static=".length);
    } else if (arg.startsWith("-s") && arg.length > 2 && arg[1] !== "-") {
      staticArg = arg.slice(2);
    } else if (arg === "--kill-port") {
      killPort = true;
    } else if (arg.startsWith("--kill-port=")) {
      const value = arg.slice("--kill-port=".length);
      process.stderr.write(
        `${USAGE}\n${PROG}: error: argument --kill-port: ignored explicit argument ${pyReprStr(value)}\n`,
      );
      return 2;
    } else if (arg === "--open") {
      openFlag = true;
    } else if (arg.startsWith("--open=")) {
      const value = arg.slice("--open=".length);
      process.stderr.write(
        `${USAGE}\n${PROG}: error: argument --open: ignored explicit argument ${pyReprStr(value)}\n`,
      );
      return 2;
    } else if (arg === "-") {
      // A bare "-" is NOT option-like to argparse (len == 1) — treat as a
      // plain positional token, same as any other non-flag value.
      if (positionals.length === 0) positionals.push(arg);
      else unrecognized.push(arg);
    } else if (arg.startsWith("-") && arg.length > 1 && !NEGATIVE_NUMBER_RE.test(arg)) {
      unrecognized.push(arg);
    } else if (positionals.length === 0) {
      positionals.push(arg);
    } else {
      unrecognized.push(arg);
    }
  }

  if (positionals.length === 0) {
    process.stderr.write(`${USAGE}\n${PROG}: error: the following arguments are required: workspace\n`);
    return 2;
  }
  if (unrecognized.length > 0) {
    process.stderr.write(`${USAGE}\n${PROG}: error: unrecognized arguments: ${unrecognized.join(" ")}\n`);
    return 2;
  }

  const workspace = resolvePathLoose(positionals[0]!);
  if (!isDir(workspace)) {
    process.stderr.write(`Error: ${workspace} is not a directory\n`);
    return 1;
  }

  const runs = findRuns(workspace);
  if (runs.length === 0) {
    process.stderr.write(`No runs found in ${workspace}\n`);
    return 1;
  }

  const skillName = truthy(skillNameArg) ? skillNameArg! : basename(workspace).replaceAll("-workspace", "");
  const feedbackPath = join(workspace, "feedback.json");

  let previous: Record<string, PreviousEntry> = {};
  if (previousWorkspaceArg !== null) {
    previous = loadPreviousIteration(resolvePathLoose(previousWorkspaceArg));
  }

  const benchmarkPath = benchmarkArg !== null ? resolvePathLoose(benchmarkArg) : null;
  let benchmark: unknown = null;
  if (benchmarkPath !== null && pyExists(benchmarkPath)) {
    try {
      benchmark = JSON.parse(readFileSync(benchmarkPath, "utf-8"));
    } catch {
      // matches `except (json.JSONDecodeError, OSError): pass`
    }
  }

  if (staticArg !== null) {
    const html = generateHtml(runs, skillName, previous, benchmark);
    mkdirSync(dirname(staticArg), { recursive: true });
    writeFileSync(staticArg, html, "utf-8");
    console.log(`\n  Static viewer written to: ${staticArg}\n`);
    return 0;
  }

  const context: ServerContext = { workspace, skillName, feedbackPath, previous, benchmarkPath };
  let server: ReturnType<typeof Bun.serve>;
  let actualPort = port;
  if (killPort) {
    await deps.killPort(port);
  }
  try {
    server = Bun.serve({ port, hostname: "127.0.0.1", fetch: (req) => handleRequest(context, req) });
  } catch {
    if (!killPort) {
      process.stderr.write(
        `Error: port ${port} is already in use. Choose another port with --port <other>, or pass --kill-port to terminate the process using it.\n`,
      );
      return 1;
    }
    // Port still in use after kill attempt — find a free one.
    server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => handleRequest(context, req) });
    actualPort = server.port ?? actualPort;
  }

  const url = `http://localhost:${actualPort}`;
  console.log(`\n  Eval Viewer`);
  console.log(`  ─────────────────────────────────`);
  console.log(`  URL:       ${url}`);
  console.log(`  Workspace: ${workspace}`);
  console.log(`  Feedback:  ${feedbackPath}`);
  if (truthy(previous)) {
    console.log(`  Previous:  ${previousWorkspaceArg} (${Object.keys(previous).length} runs)`);
  }
  if (benchmarkPath !== null) {
    console.log(`  Benchmark: ${benchmarkPath}`);
  }
  console.log(`\n  Press Ctrl+C to stop.\n`);

  if (openFlag) {
    deps.openBrowser(url);
  }

  return await new Promise<number>((resolve) => {
    const onSigint = () => {
      process.stdout.write("\nStopped.\n");
      try {
        server.stop();
      } finally {
        process.off("SIGINT", onSigint);
        resolve(0);
      }
    };
    process.on("SIGINT", onSigint);
  });
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
