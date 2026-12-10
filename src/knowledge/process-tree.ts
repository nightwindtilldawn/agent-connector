// Stops a child process and its descendants on Windows, failing closed. Used by the Codex task launcher and by the
// compatibility runner for timed-out arms.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Resolves with taskkill's exit status for `/T /F` on the tree, or -1 if it could not start. */
export function taskkillTree(pid: number): Promise<number> {
  return new Promise((resolve) => {
    const kill = spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    kill.once("error", () => resolve(-1));
    kill.once("close", (code) => resolve(code ?? -1));
  });
}

export interface StopTreeOptions {
  kill?: (pid: number) => Promise<number>;
  deadlineMs?: number;
}

/**
 * True only if taskkill reports the whole tree stopped and the root's exit is observed, both within one deadline.
 * A failed kill means descendants may still run, even if the root itself has already exited.
 */
export async function stopTree(pid: number, closed: Promise<unknown>, { kill = taskkillTree, deadlineMs = 15000 }: StopTreeOptions = {}) {
  const expired = delay(deadlineMs, "expired", { ref: false });
  if ((await Promise.race([kill(pid), expired])) !== 0) return false;
  return (await Promise.race([closed.then(() => "closed"), expired])) === "closed";
}
