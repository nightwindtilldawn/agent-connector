// Shared file identity and private staging for Windows native adapters.
import { createHash } from "node:crypto";
import { statSync, realpathSync } from "node:fs";
import { mkdtemp, rmdir } from "node:fs/promises";
import { hostname, release, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { diagnosticDirectoryId, directoryId } from "./messaging/project-consent.ts";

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
  return pin(path, directoryId(path));
}

export async function diagnosticPin(path: string, signal?: AbortSignal) {
  const id = await diagnosticDirectoryId(path, signal);
  signal?.throwIfAborted();
  if (directoryId(path, false) !== id) throw Error("Changed native directory.");
  return pin(path, id);
}

function pin(path: string, id: string | null) {
  if (!id || realpathSync.native(path) !== path) throw Error("Unqualified native directory.");
  return { id, current: () => directoryId(path, false) === id && realpathSync.native(path) === path };
}

// Pin the selected source before asynchronous qualification. A path that
// still exists may have lost precedence, or may name a different file.
export function pinInstallation(select: () => string | null | undefined) {
  const exe = select();
  if (!exe || realpathSync.native(exe) !== exe) throw Error("Unverified native selection.");
  const file = installationFileIdentity(exe);
  if (!file) throw Error("Unverified native image.");
  const parent = directoryPin(dirname(exe));
  const current = () => {
    try {
      return select() === exe && parent.current() && realpathSync.native(exe) === exe && installationFileIdentity(exe) === file;
    } catch {
      return false;
    }
  };
  // `directory`: the identity of the folder it is in, which `current` holds it to as well.
  return { exe, file, directory: parent.id, current };
}

export async function temporaryDirectory(prefix: string, signal?: AbortSignal) {
  const temp = realpathSync.native(tmpdir());
  const parent = await diagnosticPin(temp, signal);
  signal?.throwIfAborted();
  if (!parent.current()) throw Error("Changed temporary directory.");
  const path = await mkdtemp(join(temp, prefix));
  try {
    signal?.throwIfAborted();
    if (!parent.current()) throw Error("Changed temporary directory.");
    return { path, ...pin(path, directoryId(path, false)) };
  } catch (error) {
    // An unqualified path is never a recursive deletion target.
    if (parent.current()) await rmdir(path);
    throw error;
  }
}
