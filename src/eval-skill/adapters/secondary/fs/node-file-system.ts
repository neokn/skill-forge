/** Secondary adapter: FileSystemPort on `node:fs` (sync, except
 * `sha256File`'s streamed read). */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import type { DirentLike, FileSystemPort, StatsLike } from "../../../core/application/ports/file-system";

/** 1 MiB — files hashed by `sha256File` may be large; never read a whole
 * file at once. Moved verbatim from the flat `freeze_inputs.ts`'s
 * `_CHUNK_SIZE` (behavior-pinned; do not "improve"). */
const HASH_STREAM_CHUNK_SIZE = 1 << 20;

export class NodeFileSystem implements FileSystemPort {
  readFileSync(path: string | number, encoding: "utf-8"): string {
    return fs.readFileSync(path as fs.PathOrFileDescriptor, encoding);
  }

  writeFileSync(path: string, data: string, encoding: "utf-8" = "utf-8"): void {
    fs.writeFileSync(path, data, encoding);
  }

  appendFileSync(path: string, data: string, encoding: "utf-8" = "utf-8"): void {
    fs.appendFileSync(path, data, encoding);
  }

  mkdirSync(path: string, options?: { recursive?: boolean }): void {
    fs.mkdirSync(path, options);
  }

  readdirSync(path: string): string[];
  readdirSync(path: string, options: { withFileTypes: true; recursive?: boolean }): DirentLike[];
  readdirSync(
    path: string,
    options?: { withFileTypes?: boolean; recursive?: boolean },
  ): string[] | DirentLike[] {
    if (options?.withFileTypes) {
      return fs.readdirSync(path, { withFileTypes: true, recursive: options.recursive });
    }
    return fs.readdirSync(path);
  }

  statSync(path: string): StatsLike {
    return fs.statSync(path);
  }

  existsSync(path: string): boolean {
    return fs.existsSync(path);
  }

  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void {
    fs.rmSync(path, options);
  }

  rmdirSync(path: string): void {
    fs.rmdirSync(path);
  }

  cpSync(
    src: string,
    dest: string,
    options?: { recursive?: boolean; dereference?: boolean; filter?: (src: string) => boolean; copyOnWrite?: boolean },
  ): void {
    const { copyOnWrite, ...rest } = options ?? {};
    // COPYFILE_FICLONE (not _FORCE): "reflink if you can, plain copy if you
    // can't" -- never an error on a filesystem without clone support.
    fs.cpSync(src, dest, copyOnWrite ? { ...rest, mode: fs.constants.COPYFILE_FICLONE } : rest);
  }

  copyFileSync(src: string, dest: string): void {
    fs.copyFileSync(src, dest);
  }

  renameSync(oldPath: string, newPath: string): void {
    fs.renameSync(oldPath, newPath);
  }

  realpathSync(path: string): string {
    return fs.realpathSync(path);
  }

  mkdtempSync(prefix: string): string {
    return fs.mkdtempSync(prefix);
  }

  /** Moved verbatim from the flat `freeze_inputs.ts`'s `hashFile`
   * (behavior-pinned; do not "improve"): sha256 hex digest of `path`,
   * streamed in chunks (bytes, not text). */
  async sha256File(path: string): Promise<string> {
    return await new Promise<string>((resolve, reject) => {
      const hash = createHash("sha256");
      const stream = fs.createReadStream(path, { highWaterMark: HASH_STREAM_CHUNK_SIZE });
      stream.on("data", (chunk) => hash.update(chunk));
      stream.on("end", () => resolve(hash.digest("hex")));
      stream.on("error", reject);
    });
  }

  sha256FileSync(path: string): string {
    return createHash("sha256").update(fs.readFileSync(path)).digest("hex");
  }
}

/** Stateless — a single shared instance is the port composition roots wire. */
export const nodeFileSystem: FileSystemPort = new NodeFileSystem();
