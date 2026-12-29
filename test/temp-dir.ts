// A test's own folder in the temporary folder, gone when the test is.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Makes a folder whose name starts with `prefix`, by its real path (the temporary folder's own may be a short name).
 * It is removed when `scope` ends: pass a test's context, or `{ after }` from node:test for the whole file. Windows
 * keeps a folder while a program that just ended still holds it, so removal waits a little and tries again. It does so
 * itself: Node's own `maxRetries` doesn't wait in `rmSync` here (measured with Node 24.19).
 */
export function tempDir(scope: { after(fn: () => void): void }, prefix: string): string {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), prefix));
  scope.after(() => {
    for (let tries = 1; ; tries++)
      try {
        return rmSync(dir, { recursive: true, force: true });
      } catch (error) {
        if (tries === 20) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      }
  });
  return dir;
}
