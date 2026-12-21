// Shared file identity and private staging for Windows native adapters.
import { createHash } from "node:crypto";
import { statSync, realpathSync } from "node:fs";
import { mkdtemp, rmdir } from "node:fs/promises";
import { hostname, release, tmpdir } from "node:os";
import { join } from "node:path";
import { directoryId } from "./messaging/project-consent.ts";

// Scope evidence to this host and installed file, including a replacement at
// the same path. The staged copy still needs its own digest verification.
export function installationFileIdentity(path: string, expectedSize?: bigint) {
  if (process.platform !== "win32" || process.arch !== "x64" || !/^[a-z]:[\\/]/i.test(path)) return;
  try {
    const file = statSync(path, { bigint: true });
    if (!file.isFile() || !file.ino || (expectedSize !== undefined && file.size !== expectedSize)) return;
    return createHash("sha256")
      .update(JSON.stringify([hostname(), release(), String(file.dev), String(file.ino), String(file.birthtimeNs), String(file.mtimeNs)]))
      .digest("hex");
  } catch {
    return;
  }
}

export function directoryPin(path: string) {
  const id = directoryId(path);
  if (!id || realpathSync.native(path) !== path) throw Error("Unqualified native directory.");
  return { id, current: () => directoryId(path, false) === id && realpathSync.native(path) === path };
}

export async function temporaryDirectory(prefix: string) {
  const path = await mkdtemp(join(realpathSync.native(tmpdir()), prefix));
  try {
    return { path, ...directoryPin(path) };
  } catch (error) {
    // An unqualified path is never a recursive deletion target.
    await rmdir(path);
    throw error;
  }
}
