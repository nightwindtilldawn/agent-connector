// A dead parent PID cannot identify surviving grandchildren. Join a private Windows job
// before the client can spawn anything. The relay still has to descend from this child.
// Only the wrapper can report that the job contained just itself before its exit.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { stopTree, taskkillTree } from "./knowledge/process-tree.ts";

const DRAINED = 73;
const NOT_STARTED = 74;
const script = `
$ErrorActionPreference = 'Stop'
try {
  [Console]::Error.WriteLine('AC_GROK_JOB_START')
  Add-Type -Namespace Connector -Name Job -MemberDefinition @"
[DllImport("kernel32.dll")] public static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
[DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
[DllImport("kernel32.dll")] public static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] data, int size);
[DllImport("kernel32.dll")] public static extern bool QueryInformationJobObject(IntPtr job, int kind, [Out] byte[] data, int size, IntPtr length);
"@
  [Console]::Error.WriteLine('AC_GROK_JOB_LOADED')
  $job = [Connector.Job]::CreateJobObject([IntPtr]::Zero, [IntPtr]::Zero)
  # JOBOBJECT_EXTENDED_LIMIT_INFORMATION on Win64, KILL_ON_JOB_CLOSE. No breakaway.
  $limits = New-Object byte[] 144
  $limits[17] = 32
  if ([IntPtr]::Size -ne 8 -or !$job -or ![Connector.Job]::SetInformationJobObject($job, 9, $limits, $limits.Length) -or
      ![Connector.Job]::AssignProcessToJobObject($job, [Diagnostics.Process]::GetCurrentProcess().Handle)) { throw 'Job unavailable' }
  $info = New-Object Diagnostics.ProcessStartInfo
  $info.UseShellExecute = $false
  $info.FileName = $env:AC_GROK_PROGRAM
  $info.Arguments = $env:AC_GROK_ARGUMENTS
  $env:AC_GROK_PROGRAM = $env:AC_GROK_ARGUMENTS = $null
} catch { exit ${NOT_STARTED} }
try { $client = [Diagnostics.Process]::Start($info) } catch [System.ComponentModel.Win32Exception] { exit ${NOT_STARTED} }
[Console]::Error.WriteLine('AC_GROK_JOB_RUNNING')
$client.WaitForExit()
# ActiveProcesses in JOBOBJECT_BASIC_ACCOUNTING_INFORMATION. Wait for any orphaned
# helpers as well, even if their immediate parent disappeared before the client.
$counts = New-Object byte[] 48
while ($true) {
  if ([Connector.Job]::QueryInformationJobObject($job, 1, $counts, $counts.Length, [IntPtr]::Zero) -and
      [BitConverter]::ToUInt32($counts, 40) -eq 1) { exit ${DRAINED} }
  [Console]::Error.WriteLine('AC_GROK_DRAINING')
  Start-Sleep -Milliseconds 150
}
`;

interface Job {
  draining: boolean;
  killed?: boolean;
  phase: string;
}

const jobs = new WeakMap<ChildProcessWithoutNullStreams, Job>();
export function spawnGrokClient(program: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }) {
  // These are fixed switches, IDs and a socket filename. Never interpolate a path in shell code.
  if (args.some((arg) => /["\r\n]|\\$/.test(arg))) throw Error("Invalid Grok argument.");
  const shell = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // The shell must never consume the ACP input, including on a console-less host.
  const child = spawn(
    shell,
    [
      "-NoLogo",
      "-NoProfile",
      "-NonInteractive",
      "-InputFormat",
      "None",
      "-OutputFormat",
      "Text",
      "-EncodedCommand",
      Buffer.from(script, "utf16le").toString("base64"),
    ],
    {
      cwd: options.cwd,
      windowsHide: true,
      env: { ...options.env, AC_GROK_PROGRAM: program, AC_GROK_ARGUMENTS: args.map((a) => '"' + a + '"').join(" ") },
    },
  );
  const state: Job = { draining: false, phase: "starting Windows PowerShell" };
  jobs.set(child, state);
  // This signal can only withdraw availability. Never accept pipe data as proof of exit.
  child.stderr.on("data", (chunk) => {
    if (chunk.includes("AC_GROK_JOB_START")) state.phase = "loading job APIs";
    if (chunk.includes("AC_GROK_JOB_LOADED")) state.phase = "assigning the Windows job";
    if (chunk.includes("AC_GROK_JOB_RUNNING")) state.phase = "waiting for the ACP client";
    if (chunk.includes("AC_GROK_DRAINING")) {
      state.draining = true;
      child.stdout.destroy();
    }
  });
  return child;
}

export function grokStartPhase(child: ChildProcessWithoutNullStreams) {
  return jobs.get(child)?.phase;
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
