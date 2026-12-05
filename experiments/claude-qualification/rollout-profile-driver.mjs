// Shared by synthetic qualification runs. No external provider or engine data directory is accepted.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { claudeReadArgs, isolatedClaudeEnvironment, pinnedClaudeExecutable, readRelay, readRelayArgs, readRelayConfig } from "../../src/knowledge/claude-read-launch.ts";
import { lookUpStartTimesAsync } from "../../src/live.ts";
import { bindLaunchedClaudeRelay } from "./controlled-launch-reference.mjs";
import { stopHarness } from "./fixture-harness.mjs";

/** onBound and onStopped are synchronous. onBound freezes the OS-observed direct peer before a single fixture prompt.
 * All event recipients are the calling experiment. No conversation output is logged by the driver. */
export async function runSyntheticReadProfile({ root, workspace, sessionId, dataDir, model, prompt, onBound, onInit, onEvent, onStopped }) {
  const temp = await realpath(tmpdir());
  if (await realpath(root) !== root || dirname(root) !== temp || !basename(root).startsWith("ac-rollout-profile-") ||
      await realpath(workspace) !== workspace || dirname(workspace) !== root ||
      await realpath(dataDir) !== dataDir || dirname(dataDir) !== root || workspace === dataDir) throw Error("Expected a disposable profile.");
  if (typeof prompt !== "string" || !prompt || prompt.length > 8192 || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(model.url) ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(model.token)) throw Error("Expected a synthetic loopback task.");
  const exe = await pinnedClaudeExecutable();
  for (const name of ["claude", "profile", "temp"]) await mkdir(join(root, name));
  const configDir = join(root, "claude");
  const mcp = join(root, "mcp.json");
  await writeFile(mcp, JSON.stringify(readRelayConfig(dataDir)), { flag: "wx" });
  const env = isolatedClaudeEnvironment(root, process.env.SystemRoot);
  env.ANTHROPIC_API_KEY = model.token;
  env.ANTHROPIC_BASE_URL = model.url;
  const child = spawn(exe, claudeReadArgs(sessionId, mcp), { cwd: workspace, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  const stopped = once(child, "close");
  child.stdin.on("error", () => {});
  let active = true;
  let timeout;
  const invalidate = () => {
    if (!active) return;
    active = false;
    onStopped?.();
  };
  child.once("exit", invalidate);
  const live = () => active && child.exitCode === null && child.signalCode === null && !child.killed;
  async function run() {
    await once(child, "spawn");
    const harnessStart = (await lookUpStartTimesAsync([child.pid]))?.get(child.pid)?.start;
    const expected = { sessionId, workspace, harnessStart, relayFile: readRelay, relayArgs: readRelayArgs, peers: [{ file: readRelay, args: readRelayArgs }] };
    const reference = await bindLaunchedClaudeRelay({ pid: child.pid }, expected);
    if (!live()) throw Error("Lost fixture child before prompt.");
    onBound({ pid: child.pid, configDir, reference, live });
    child.stdin.write(JSON.stringify({ type: "user", session_id: sessionId, parent_tool_use_id: null, message: { role: "user", content: prompt } }) + "\n");
    let bytes = 0, pending = "", initialized = false, result;
    child.stdout.setEncoding("utf8");
    for await (const chunk of child.stdout) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 512 * 1024) throw Error("Oversized fixture stream.");
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const event = JSON.parse(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        if (event.type === "system" && event.subtype === "init") {
          if (initialized || event.session_id !== sessionId) throw Error("Unexpected fixture session.");
          initialized = true;
          onInit?.(event);
        }
        onEvent?.(event);
        if (event.type === "result") {
          if (!initialized || result !== undefined || event.session_id !== sessionId || event.is_error || event.subtype !== "success" ||
            typeof event.result !== "string" || event.result.length > 32768) throw Error("Fixture task failed.");
          result = event.result;
          child.stdin.end();
        }
      }
    }
    if ((await stopped)[0] !== 0 || pending.trim() || result === undefined) throw Error("Incomplete fixture task.");
    return result;
  }
  try {
    return await Promise.race([run(), new Promise((_, reject) => { timeout = setTimeout(() => reject(Error("Profile trial timed out.")), 45000); })]);
  } finally {
    clearTimeout(timeout);
    try { invalidate(); } finally { await stopHarness(child, stopped); }
  }
}
