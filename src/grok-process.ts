// This launcher alone owns a kill-on-close Windows job. A raw PID or an
// arbitrary child exit cannot establish that its descendants have stopped.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { hostname, release } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

// Scope evidence to this host and installed file, including a replacement at
// the same path. The staged copy still needs its own digest verification.
export function grokFileIdentity(path: string, expectedSize?: bigint) {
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

// Compile the checked-in helper in the private launch directory, never in the
// project or profile. No shell handles protocol input or model arguments.
export async function prepareGrokJob(dir: string, clientSource = fileURLToPath(new URL("./grok-container.cs", import.meta.url)), env?: NodeJS.ProcessEnv) {
  const helper = join(dir, "grok-job.exe");
  const compiler = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const source = fileURLToPath(new URL("./grok-job.cs", import.meta.url));
  await promisify(execFile)(compiler, ["/nologo", "/noconfig", "/reference:System.dll", "/platform:x64", "/out:" + helper, source, clientSource], {
    windowsHide: true,
    cwd: dir,
    env,
    timeout: 10000,
  });
  return helper;
}

const jobs = new WeakMap<ChildProcessWithoutNullStreams, Promise<void>>();
export function spawnGrokClient(helper: string, program: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }, profile?: string) {
  // These are fixed switches, IDs and a socket filename. Never interpolate a path in shell code.
  if (args.some((arg) => /["\r\n]|\\$/.test(arg))) throw Error("Invalid Grok argument.");
  const child = spawn(helper, [...(profile ? [profile] : []), program, args.map((a) => '"' + a + '"').join(" ")], { ...options, windowsHide: true });
  jobs.set(child, new Promise<void>((resolve) => child.once("close", () => resolve())));
  child.stderr.resume();
  return child;
}

export async function removeGrokProfile(helper: string, profile: string) {
  await promisify(execFile)(helper, [profile], { windowsHide: true, timeout: 10000 });
}

/** Only grok-job.exe owns the non-inheritable job handle, and membership precedes
 * launch. Its exit closes the job even on a crash. Wait for close (exit and stdio),
 * never the return value of kill or a snapshot of rapidly changing child PIDs. */
export async function stopManagedGrokChild(child: ChildProcessWithoutNullStreams) {
  const closed = jobs.get(child);
  if (!closed) throw Error("Cannot confirm shutdown of a process outside the managed Grok job.");
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    // Use the original process handle. An exit racing the signal is also safe.
    child.kill();
  }
  if (!(await Promise.race([closed.then(() => true), delay(3500, false, { ref: false })]))) {
    throw Error("Could not confirm managed Grok process-tree shutdown. Its temporary directory was retained.");
  }
}
