/** Driven port: every filesystem capability the core needs, sync by design
 * (the flat scripts are sync throughout — artifact writes must stay
 * ordered) (one exception: `sha256File` is async — see its doc comment).
 * Method names deliberately mirror the `node:fs` sync functions
 * the flat scripts call today (`readFileSync`, `mkdirSync`, ...) rather than
 * inventing a new vocabulary: once a flat script's use-case extraction swaps
 * a bare `readFileSync(path, "utf-8")` call for `deps.fs.readFileSync(path,
 * "utf-8")`, the call site itself does not change shape.
 *
 * Trimmed to the subset actually exercised by `src/eval-skill/*.ts`
 * and `executors/*.ts` today (see task-1-report.md's inventory) — YAGNI;
 * later tasks add methods as they migrate a script that needs one. */

/** Minimal structural stand-in for `fs.Stats` — only the two predicates any
 * flat script actually calls on a `statSync(...)` result. */
export interface StatsLike {
  isFile(): boolean;
  isDirectory(): boolean;
}

/** Minimal structural stand-in for `fs.Dirent` — the fields read off
 * `readdirSync(dir, { withFileTypes: true })` entries today. */
export interface DirentLike {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

export interface FileSystemPort {
  /** `path` may be a file descriptor (e.g. `0` for stdin), matching
   * `generate_report.ts`'s `readFileSync(0, "utf-8")` for `--input -`. */
  readFileSync(path: string | number, encoding: "utf-8"): string;
  writeFileSync(path: string, data: string, encoding?: "utf-8"): void;
  /** `fs.appendFileSync` — creates the file when missing. Used by
   * `executeRun`'s `--stream` live event file, which grows one JSONL line
   * per event while the CLI is still running. */
  appendFileSync(path: string, data: string, encoding?: "utf-8"): void;
  mkdirSync(path: string, options?: { recursive?: boolean }): void;
  readdirSync(path: string): string[];
  readdirSync(path: string, options: { withFileTypes: true; recursive?: boolean }): DirentLike[];
  statSync(path: string): StatsLike;
  existsSync(path: string): boolean;
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  /** `fs.rmdirSync` — removes an empty directory only (used by
   * `injectCandidateSkill`'s best-effort root cleanup). */
  rmdirSync(path: string): void;
  /** `filter` mirrors `fs.cpSync`'s own per-entry predicate (return `true`
   * to keep an entry, `false` to skip it — skipping a directory skips its
   * whole subtree); `run_behavioral.ts`'s sandbox-population copy uses it
   * to exclude every packaged per-platform binary except the current
   * host's own.
   *
   * `copyOnWrite` asks the filesystem for a reflink (APFS/btrfs/XFS clone)
   * instead of duplicating bytes — a semantic request, not a node constant,
   * so `core/**` stays free of `node:fs`. It DEGRADES SILENTLY to a normal
   * copy where the filesystem can't clone, which is why it is safe to set
   * unconditionally: the result is always an independent copy, and a write
   * to either side never touches the other. On darwin/APFS `cpSync` already
   * clones without it (measured: 20 copies of a 153MB tree cost 4MB of
   * disk), so this mainly buys Linux the same behavior. */
  cpSync(
    src: string,
    dest: string,
    options?: { recursive?: boolean; dereference?: boolean; filter?: (src: string) => boolean; copyOnWrite?: boolean },
  ): void;
  copyFileSync(src: string, dest: string): void;
  renameSync(oldPath: string, newPath: string): void;
  /** Absolute, symlink-resolved form of the path (`fs.realpathSync`). */
  realpathSync(path: string): string;
  /** `fs.mkdtempSync(prefix)` — a fresh unique directory under `prefix`. */
  mkdtempSync(prefix: string): string;
  /** sha256 hex digest of a file's contents, computed by streaming (never
   * reading the whole file into memory at once — files may be large).
   * Mirrors `freeze_inputs.ts`'s original `hash_file` semantics exactly:
   * `node:crypto`'s sha256, lowercase hex digest, over the raw bytes (not
   * decoded as text). The one capability Task 1 deliberately deferred from
   * this port; added here by Task 5 (freeze_inputs) — the hashing
   * technology itself (streaming via `node:crypto`/`node:fs`) lives only in
   * the adapter, never in core. */
  sha256File(path: string): Promise<string>;
  /** Sync sha256 hex digest of a file's contents (whole-file read, NOT
   * streamed — unlike `sha256File`). Exists only for callers that must stay
   * synchronous end to end — `run_iteration.ts`'s `snapshotSkills()`, whose
   * write-once/failed-copy contract requires a synchronous throw all the
   * way to ITS caller (an `async` function's throw always becomes a
   * rejected Promise instead, even before any `await`). Used only to hash
   * packaged per-platform binaries for the `binaries.sha256` sidecar — at
   * most tens of MB, where reading the whole file at once is an acceptable
   * trade for staying sync. */
  sha256FileSync(path: string): string;
}
