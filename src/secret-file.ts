// A random key kept in a file in the data folder (the agent key, the workbench
// key). The folder inherits the user profile's permissions, which keeps other
// Windows accounts out but not processes running as the user
// (docs/stage-7-design.md §7.11). Written whole, so a reader never sees half.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const KEY = /^[0-9a-f]{48}$/;

/** The key in `path`, created when there's none (or it isn't one). */
export function ensureSecret(path: string): string {
  return readSecret(path) ?? rotateSecret(path);
}

/** The key in `path`, or null when there's none. */
export function readSecret(path: string): string | null {
  try {
    const key = readFileSync(path, "utf8").trim();
    return KEY.test(key) ? key : null;
  } catch {
    return null;
  }
}

/** Writes a new key to `path` and returns it. */
export function rotateSecret(path: string): string {
  const key = randomBytes(24).toString("hex");
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${key}\n`, { mode: 0o600 });
  renameSync(temp, path);
  return key;
}

/** Compares a presented key in constant time. */
export function keyMatches(presented: string | undefined, key: string): boolean {
  if (typeof presented !== "string" || presented.length !== key.length) return false;
  return timingSafeEqual(Buffer.from(presented), Buffer.from(key));
}
