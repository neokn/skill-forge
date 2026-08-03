/** Domain: pure manifest-format logic for `freeze_inputs.ts`. Port of the
 * relevant half of `freeze_inputs.py` — everything that touches only its
 * in-memory arguments, never a file, a subprocess, or `console`. Moved
 * verbatim from the flat `freeze_inputs.ts` (behavior-pinned; do not
 * "improve").
 *
 * This is the `input-hashes.sha256` manifest format's single source of
 * truth: the column layout (`parseManifestLine`), the path convention
 * (`posixRelPath`), and the line-splitting rule (`splitLines`) a
 * `shasum -c`-compatible manifest must follow — both `write` and `check`
 * (in `core/application/use-cases/freeze_inputs.ts`) build on these same
 * functions, so the artifact stays byte-identical between the two.
 */

import { relative, sep } from "node:path";

/** Name of the manifest file this tool writes/reads, always directly under
 * `--workspace`. */
export const MANIFEST_NAME = "input-hashes.sha256";

/** sha256 hex digest length — fixes the manifest column width that
 * `parseManifestLine` parses against. */
const HASH_HEX_LEN = 64;

/** POSIX-relative-to-`base` form of `path` (forward slashes even on
 * Windows) — the `shasum -c`-compatible manifest-entry path convention. */
export function posixRelPath(path: string, base: string): string {
  return relative(base, path).split(sep).join("/");
}

/** Node's `fs` functions reject `""` outright (ENOENT); Python's `Path("")`
 * is equivalent to `Path(".")` for every operation used here (mkdir, join,
 * is_file). Normalizing keeps an (unlikely but valid, e.g. `--workspace=`)
 * empty `--workspace` behaving like Python — writing/reading the manifest in
 * the current directory — instead of crashing with an uncaught ENOENT. */
export function normalizeEmptyPath(path: string): string {
  return path === "" ? "." : path;
}

/** Split "<64-hex-char digest><two spaces><path>"; null when malformed. */
export function parseManifestLine(line: string): [string, string] | null {
  if (line.length <= HASH_HEX_LEN + 2 || line.slice(HASH_HEX_LEN, HASH_HEX_LEN + 2) !== "  ") {
    return null;
  }
  return [line.slice(0, HASH_HEX_LEN), line.slice(HASH_HEX_LEN + 2)];
}

/** Line-split matching Python's `str.splitlines()` closely enough for a
 * manifest file: splits on CRLF, a bare CR, or a bare LF (unlike a plain
 * `.split("\n")`, which would leave a trailing CR glued onto the path on a
 * CRLF-terminated line, corrupting `relPath` and turning a valid entry into
 * a false MISSING). Doesn't chase every exotic Unicode line-break
 * `splitlines()` also recognizes (vertical tab, file/group/record
 * separators, NEL, LINE/PARAGRAPH SEPARATOR); a manifest this tool itself
 * writes never contains those. */
export function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/);
}
