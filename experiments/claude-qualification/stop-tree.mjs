// Stops a timed-out qualification arm and its descendants. See compat-qualify.mjs.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Resolves with taskkill's exit status for `/T /F` on the tree, or -1 if it could not start. */
export function taskkillTree(pid) {
  return new Promise((resolve) => {
    const kill = spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    kill.once("error", () => resolve(-1));
    kill.once("close", (code) => resolve(code));
  });
}

/**
 * True only if taskkill reports the whole tree stopped and the root's exit is observed, both within one deadline.
 * A failed kill means descendants may still run, even if the root itself has exited.
 */
export async function stopTree(pid, closed, { kill = taskkillTree, deadlineMs = 15000 } = {}) {
  const expired = delay(deadlineMs, "expired", { ref: false });
  if ((await Promise.race([kill(pid), expired])) !== 0) return false;
  return (await Promise.race([closed.then(() => "closed"), expired])) === "closed";
}
