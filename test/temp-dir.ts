// A test's own folder in the temporary folder, gone when the test is.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Makes a folder whose name starts with `prefix`, by its real path (the temporary folder's own may be a short name).
 * It is removed when `scope` ends: pass a test's context, or `{ after }` from node:test for the whole file. Windows
 * keeps a folder while a program that just ended still holds it, so removal waits a little and tries again.
 */
export function tempDir(scope: { after(fn: () => void): void }, prefix: string): string {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), prefix));
  scope.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  return dir;
}
