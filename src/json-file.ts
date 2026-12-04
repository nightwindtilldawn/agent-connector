// A JSON record kept in the data folder, written so a crash never leaves half a
// file: the whole text goes to a temporary file beside it, is flushed to disk,
// then renamed over the old one (the same pattern as secret-file.ts and the
// installers, in one place). A file that exists but can't be read as JSON is
// moved aside, never overwritten, so its contents stay recoverable.
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { dirname } from "node:path";

export type JsonRead = { state: "missing" } | { state: "ok"; value: unknown } | { state: "corrupt"; movedTo: string | null; error: string };

/** Reads `path`: missing, its JSON, or corrupt (then moved to `<path>.corrupt-<time>` when possible). */
export function readJsonFile(path: string, now = Date.now()): JsonRead {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { state: "missing" };
    return { state: "corrupt", movedTo: null, error: `couldn't be read (${(e as Error).message})` };
  }
  try {
    return { state: "ok", value: JSON.parse(text) };
  } catch (e) {
    const aside = `${path}.corrupt-${now}`;
    try {
      renameSync(path, aside);
      return { state: "corrupt", movedTo: aside, error: `wasn't valid JSON (${(e as Error).message})` };
    } catch {
      return { state: "corrupt", movedTo: null, error: `wasn't valid JSON (${(e as Error).message})` };
    }
  }
}

/** Writes `value` to `path` whole: temporary file, flush, rename. Throws when it can't; the old file then stays as it was. */
export function writeJsonFile(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  let fd: number | undefined;
  try {
    fd = openSync(temp, "w", 0o600);
    writeSync(fd, JSON.stringify(value));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(temp, path);
  } catch (e) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {} // already failing
    }
    rmSync(temp, { force: true });
    throw e;
  }
}
