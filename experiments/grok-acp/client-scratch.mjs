// A folder for the client's temporary files that belongs to one command. It is created new, under a name
// nothing else uses, and only that folder is ever removed. An existing folder is never touched.
// Also the one place that starts the client, always by the full path that was verified.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";

/** Starts `client` and waits for it. A start that fails is an answer, not an exception: { code: null, error }. */
export function runClient(client, args, options) {
  // A relative path would mean another file once the working folder differs from the one it was checked in.
  if (!isAbsolute(client)) throw Error("The client path must be absolute.");
  return new Promise((done) => {
    const child = spawn(client, args, options);
    child.once("error", (error) => done({ code: null, error }));
    child.once("exit", (code) => done({ code }));
  });
}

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
