/** Use-case: `freeze_inputs`'s I/O orchestration — walking the input paths,
 * hashing files, writing the manifest (`write`), and re-verifying it against
 * the current file tree (`check`). Ported from the flat `freeze_inputs.ts`'s
 * `hashFile`/`isFile`/`isDir`/`iterFiles`/`walkFiles`/`buildManifest`/
 * `cmdWrite`/`cmdCheck` (behavior-pinned; do not "improve"), rewired onto
 * `FileSystemPort`/`EnvironmentPort` so this module never touches `node:fs`/
 * `process` directly — `composition/freeze_inputs.ts` binds the real
 * adapters.
 *
 * `cmdWrite`/`cmdCheck`'s `console` calls are NOT reproduced here: this
 * layer returns structured outcomes and
 * `adapters/primary/cli/commands/freeze_inputs.ts`'s `createMain(deps)`
 * does all the printing. That split is lossless:
 *   - the original `cmdWrite` has exactly one `console` call on each of its
 *     two exit paths (the early `ERROR:` on a bad input path, or the final
 *     `Wrote N file hash(es)...` on success) — `WriteResult`'s two variants
 *     carry exactly what each call needs.
 *   - the original `cmdCheck` loops over manifest lines printing one
 *     `OK`/`MISMATCH`/`MISSING` line at a time, and can stop mid-loop on a
 *     malformed line (`console.error` + return 2) *after* already having
 *     printed some number of those per-line results. `CheckOutcome`'s
 *     `lineOutcomes` array preserves that exact prefix — including the
 *     `"malformed"` variant, which carries the `lineOutcomes` printed
 *     *before* the malformed line was hit — so the primary adapter can
 *     replay the identical `console` call sequence.
 *
 * Purely a port-parameterized factory — no assignable/mutable slot lives
 * here (same shape as T4's `check_trace` use-case). */

import { join } from "node:path";
import type { EnvironmentPort } from "../ports/environment";
import type { FileSystemPort } from "../ports/file-system";
import { MANIFEST_NAME, normalizeEmptyPath, parseManifestLine, posixRelPath, splitLines } from "../../domain/freeze_inputs";

export interface FreezeInputsUseCaseDeps {
  fs: FileSystemPort;
  env: EnvironmentPort;
}

export type WriteResult =
  | { ok: false; message: string }
  | { ok: true; manifestPath: string; count: number };

export type CheckLineOutcome =
  | { kind: "ok"; relPath: string }
  | { kind: "mismatch"; relPath: string }
  | { kind: "missing"; relPath: string };

export type CheckOutcome =
  | { kind: "manifest-not-found"; manifestPath: string }
  | { kind: "malformed"; lineOutcomes: CheckLineOutcome[]; lineno: number; rawLine: string }
  | { kind: "completed"; lineOutcomes: CheckLineOutcome[]; allOk: boolean };

export interface FreezeInputsUseCase {
  /** Port of `hashFile`: sha256 hex digest of `path`, via the fs port's
   * streamed hashing capability. */
  hashFile(path: string): Promise<string>;
  /** Port of `cmdWrite`'s I/O: hash every file under each of `paths` and
   * write `<workspace>/input-hashes.sha256`. */
  writeManifest(workspace: string, paths: string[]): Promise<WriteResult>;
  /** Port of `cmdCheck`'s I/O: recompute each manifest entry's hash from the
   * current working directory. */
  checkManifest(workspace: string): Promise<CheckOutcome>;
}

/** Build a `FreezeInputsUseCase` bound to the given ports. */
export function createFreezeInputsUseCase(deps: FreezeInputsUseCaseDeps): FreezeInputsUseCase {
  function hashFile(path: string): Promise<string> {
    return deps.fs.sha256File(path);
  }

  function isFile(path: string): boolean {
    try {
      return deps.fs.statSync(path).isFile();
    } catch {
      return false;
    }
  }

  function isDir(path: string): boolean {
    try {
      return deps.fs.statSync(path).isDirectory();
    } catch {
      return false;
    }
  }

  /** Every file under `root`: itself if it's a file, else a recursive walk
   * skipping `__pycache__` directories and `*.pyc` files. Throws when `root`
   * is neither a file nor a directory. */
  function iterFiles(root: string): string[] {
    if (isFile(root)) {
      return [root];
    }
    if (!isDir(root)) {
      throw new Error(`path not found: ${root}`);
    }
    const results: string[] = [];
    walkFiles(root, results);
    return results;
  }

  function walkFiles(dir: string, results: string[]): void {
    for (const entry of deps.fs.readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        // Python's `os.walk` runs with its default `followlinks=False` and
        // classifies each entry via `DirEntry.is_dir()`, which follows
        // symlinks: a symlink resolving to a real directory lands in
        // `dirnames` and is never descended into (files inside it are
        // absent from the manifest); a symlink resolving to a real file
        // lands in `filenames` and is hashed like any other file. A
        // *dangling* symlink makes `is_dir()` raise `OSError`, which
        // `os.walk` swallows by treating the entry as not-a-directory — so
        // it is (mis)classified as a file, ends up in `filenames`, and
        // later crashes `hash_file` with an uncaught `FileNotFoundError`
        // (non-zero exit) instead of being silently dropped from the
        // manifest. Mirroring that exactly: exclude a symlink here only
        // when it verifiably resolves to a directory (`isDir`, via
        // `statSync`, which follows symlinks); anything else — a real file
        // *or* a broken target — is left in `results` so `hashFile` either
        // succeeds or fails loudly later. Either way it is never recursed
        // into — matching `followlinks=False` and incidentally making a
        // symlink cycle impossible to loop on (`os.walk` has the same
        // immunity).
        if (!isDir(full) && !entry.name.endsWith(".pyc")) {
          results.push(full);
        }
        continue;
      }
      if (entry.isDirectory()) {
        if (entry.name !== "__pycache__") {
          walkFiles(full, results);
        }
      } else if (entry.isFile() && !entry.name.endsWith(".pyc")) {
        results.push(full);
      }
    }
  }

  /** Map POSIX-relative-to-`base` path -> absolute path, across all inputs.
   *
   * A `Map` keyed by the relative path gives deterministic, duplicate-free
   * output once sorted by key, regardless of directory-walk traversal order
   * or the order `paths` were given in. */
  function buildManifest(paths: string[], base: string): Map<string, string> {
    const files = new Map<string, string>();
    for (const raw of paths) {
      for (const filePath of iterFiles(raw)) {
        files.set(posixRelPath(filePath, base), filePath);
      }
    }
    return files;
  }

  async function writeManifest(workspace: string, paths: string[]): Promise<WriteResult> {
    const ws = normalizeEmptyPath(workspace);
    const cwd = deps.env.currentWorkingDirectory();
    let files: Map<string, string>;
    try {
      files = buildManifest(paths, cwd);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, message };
    }

    deps.fs.mkdirSync(ws, { recursive: true });
    const manifestPath = join(ws, MANIFEST_NAME);
    const relPaths = [...files.keys()].sort();
    const lines: string[] = [];
    for (const rel of relPaths) {
      const hash = await hashFile(files.get(rel)!);
      lines.push(`${hash}  ${rel}`);
    }
    deps.fs.writeFileSync(manifestPath, lines.join("\n") + (lines.length > 0 ? "\n" : ""), "utf-8");
    return { ok: true, manifestPath, count: lines.length };
  }

  async function checkManifest(workspace: string): Promise<CheckOutcome> {
    const ws = normalizeEmptyPath(workspace);
    const manifestPath = join(ws, MANIFEST_NAME);
    if (!isFile(manifestPath)) {
      return { kind: "manifest-not-found", manifestPath };
    }

    const cwd = deps.env.currentWorkingDirectory();
    let allOk = true;
    const lineOutcomes: CheckLineOutcome[] = [];
    const rawLines = splitLines(deps.fs.readFileSync(manifestPath, "utf-8"));
    for (let i = 0; i < rawLines.length; i++) {
      const rawLine = rawLines[i]!;
      const lineno = i + 1;
      if (rawLine.trim() === "") {
        continue;
      }
      const parsed = parseManifestLine(rawLine);
      if (parsed === null) {
        return { kind: "malformed", lineOutcomes, lineno, rawLine };
      }
      const [expectedHash, relPath] = parsed;
      const target = join(cwd, relPath);
      if (!isFile(target)) {
        lineOutcomes.push({ kind: "missing", relPath });
        allOk = false;
      } else if ((await hashFile(target)) === expectedHash) {
        lineOutcomes.push({ kind: "ok", relPath });
      } else {
        lineOutcomes.push({ kind: "mismatch", relPath });
        allOk = false;
      }
    }
    return { kind: "completed", lineOutcomes, allOk };
  }

  return { hashFile, writeManifest, checkManifest };
}
