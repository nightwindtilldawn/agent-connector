// A folder for the client's temporary files that belongs to one command. It is created new, under a name
// nothing else uses, and only that folder is ever removed. An existing folder is never touched.
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

export function makeScratch(root) {
  const path = mkdtempSync(join(root, "client-scratch-"));
  return {
    path,
    /** True when the folder is gone. A failure is reported, not hidden. */
    remove() {
      try {
        rmSync(path, { recursive: true, maxRetries: 5, retryDelay: 200 });
      } catch {}
      return !existsSync(path);
    },
  };
}
