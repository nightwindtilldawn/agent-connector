// A dead parent PID cannot identify surviving grandchildren. Join a private Windows job
// before the client can spawn anything. The relay still has to descend from this child.
// Only the wrapper can report that the job contained just itself before its exit.
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stopTree, taskkillTree } from "./knowledge/process-tree.ts";

const DRAINED = 73;
const NOT_STARTED = 74;
// Compile the checked-in helper in the private launch directory, never in the
// project or profile. No shell handles protocol input or model arguments.
export async function prepareGrokJob(dir: string) {
  const helper = join(dir, "grok-job.exe");
  const compiler = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  const source = fileURLToPath(new URL("./grok-job.cs", import.meta.url));
  await promisify(execFile)(compiler, ["/nologo", "/noconfig", "/reference:System.dll", "/platform:x64", "/out:" + helper, source], {
    windowsHide: true,
    cwd: dir,
    timeout: 10000,
  });
  return helper;
}

interface Job {
  draining: boolean;
  killed?: boolean;
}

const jobs = new WeakMap<ChildProcessWithoutNullStreams, Job>();
export function spawnGrokClient(helper: string, program: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  // These are fixed switches, IDs and a socket filename. Never interpolate a path in shell code.
  if (args.some((arg) => /["\r\n]|\\$/.test(arg))) throw Error("Invalid Grok argument.");
  const child = spawn(helper, [program, args.map((a) => '"' + a + '"').join(" ")], { ...options, windowsHide: true });
  const state: Job = { draining: false };
  jobs.set(child, state);
  // This signal can only withdraw availability. Never accept pipe data as proof of exit.
  child.stderr.on("data", (chunk) => {
    if (chunk.includes("AC_GROK_DRAINING")) {
      state.draining = true;
      child.stdout.destroy();
    }
  });
  return child;
}

export async function stopManagedGrokChild(child: ChildProcessWithoutNullStreams, closed: Promise<unknown>) {
  const job = jobs.get(child);
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const deadline = Date.now() + 3500;
  if (child.pid && !exited() && !job?.draining && !job?.killed) {
    const stopped = await stopTree(child.pid, closed, {
      deadlineMs: 3500,
      async kill(pid) {
        const result = await taskkillTree(pid);
        // A slow close can outlast this attempt. Keep successful tree evidence
        // so a retry can finish waiting without targeting an exited PID.
        if (result === 0 && job) job.killed = true;
        return result;
      },
    });
    if (stopped) return;
  }
  if (
    job &&
    (await Promise.race([closed.then(() => true), delay(Math.max(0, deadline - Date.now()), false, { ref: false })])) &&
    (job.killed || child.exitCode === DRAINED || child.exitCode === NOT_STARTED || !child.pid)
  )
    return;
  if (!job && exited()) throw Error("Managed Grok exited before its process tree could be confirmed. Its temporary directory was retained.");
  throw Error("Could not confirm managed Grok process-tree shutdown. Its temporary directory was retained.");
}
