// Runs one of the owner's own commands in an engine's checkout: bounded in time and in what is kept of its output, and
// ended with everything it started. The command comes from the project's settings and nowhere else.
import { execFile, spawn } from "node:child_process";
import { gitEnv } from "./git.ts";

/** How much of the end of a command's output is kept. */
export const TAIL = 8_000;

export interface Ran {
  passed: boolean;
  /** Null: it was ended, or never began. */
  exit: number | null;
  ms: number;
  tail: string;
}
export type Runner = (command: string, options: { cwd: string; ms: number; signal: AbortSignal }) => Promise<Ran>;

export const runCommand: Runner = (command, { cwd, ms, signal }) =>
  new Promise((done) => {
    const began = performance.now();
    let tail = "";
    let ended = "";
    const child = spawn(command, {
      cwd,
      shell: true,
      windowsHide: true,
      detached: process.platform !== "win32", // a group of its own, so all of it can be ended
      env: { ...gitEnv(), CI: "true" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const hear = (data: Buffer) => {
      tail = (tail + data.toString("utf8")).slice(-TAIL);
    };
    child.stdout.on("data", hear);
    child.stderr.on("data", hear);
    const end = (why: string) => {
      if (ended || child.exitCode !== null || child.pid === undefined) return;
      ended = why;
      // Ending the shell alone would leave what it started running in a folder that is about to be removed.
      if (process.platform === "win32") execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }, () => {});
      else process.kill(-child.pid, "SIGKILL");
    };
    const stop = () => end("It was stopped.");
    const timer = setTimeout(() => end(`It was ended after ${Math.round(ms / 60_000)} minutes.`), ms);
    if (signal.aborted) stop();
    signal.addEventListener("abort", stop, { once: true });
    let settled = false;
    const finish = (exit: number | null, said = "") => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      const words = [tail.trimEnd(), ended || said].filter(Boolean).join("\n");
      done({ passed: exit === 0 && !ended, exit: ended ? null : exit, ms: Math.round(performance.now() - began), tail: words.slice(-TAIL) });
    };
    child.on("error", (error) => finish(null, error.message));
    child.on("close", (code) => finish(code));
  });
