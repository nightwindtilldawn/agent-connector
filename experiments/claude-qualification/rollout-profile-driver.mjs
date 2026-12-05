// Loopback qualification and a separate opt-in subscription smoke share the bounded native child.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeReadArgs, isolatedClaudeEnvironment, pinnedClaudeExecutable, readRelay, readRelayArgs, readRelayConfig } from "../../src/knowledge/claude-read-launch.ts";
import { lookUpStartTimesAsync } from "../../src/live.ts";
import { bindLaunchedClaudeRelay } from "./controlled-launch-reference.mjs";
import { stopHarness } from "./fixture-harness.mjs";
import { dedicatedConfigDir, requirePersonalSubscription, SmokeRefusal, subscriptionReadSettings } from "./subscription-preflight.mjs";

/** onBound and onStopped are synchronous. onBound freezes the OS-observed direct peer before a single fixture prompt.
 * All event recipients are the calling experiment. No conversation output is logged by the driver. */
export function runSyntheticReadProfile(options) {
  return runReadProfile(options, false);
}

// Only a fixed generated task can enter the external transport. No key, prompt, URL, profile
// path, model choice or user project can be provided through the opt-in command.
export function runSubscriptionSmokeRead({ root, workspace, sessionId, dataDir, onBound, onInit, onEvent, onStopped }) {
  if (process.argv.length !== 3 || process.argv[1] !== fileURLToPath(new URL("./subscription-smoke.mjs", import.meta.url)) ||
      process.argv[2] !== "--run-subscription-smoke") throw new SmokeRefusal("Explicit subscription smoke opt-in required.");
  const prompt = "Use memory_search once with query 'disposable fixture'. Pass the returned revision and digest to memory_get_source once. Reply with only its complete quote.";
  return runReadProfile({ root, workspace, sessionId, dataDir, prompt, onBound, onInit, onEvent, onStopped, subscriptionFlags: true }, true);
}

async function runReadProfile({ root, workspace, sessionId, dataDir, model, prompt, onBound, onInit, onEvent, onStopped, subscriptionFlags = false, prepareSyntheticConfig, omitVerbs = false }, genuine) {
  const temp = await realpath(tmpdir());
  if (await realpath(root) !== root || dirname(root) !== temp || !basename(root).startsWith("ac-rollout-profile-") ||
      await realpath(workspace) !== workspace || dirname(workspace) !== root ||
      await realpath(dataDir) !== dataDir || dirname(dataDir) !== root || workspace === dataDir) throw Error("Expected a disposable profile.");
  if (typeof prompt !== "string" || !prompt || prompt.length > 8192) throw Error("Expected one bounded task.");
  if (!genuine && (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(model.url) ||
      !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(model.token))) throw Error("Expected a synthetic loopback task.");
  const exe = await pinnedClaudeExecutable();
  for (const name of ["claude", "profile", "temp"]) await mkdir(join(root, name));
  const configDir = genuine ? await dedicatedConfigDir() : join(root, "claude");
  const mcp = join(root, "mcp.json");
  await writeFile(mcp, JSON.stringify(readRelayConfig(dataDir)), { flag: "wx" });
  const env = isolatedClaudeEnvironment(root, process.env.SystemRoot);
  if (genuine) env.CLAUDE_CONFIG_DIR = configDir;
  else {
    env.ANTHROPIC_API_KEY = model.token;
    env.ANTHROPIC_BASE_URL = model.url;
  }
  const args = claudeReadArgs(sessionId, mcp);
  const pluginChange = omitVerbs ? { enabledPlugins: { "cc-plugin-verbs@builtin": false } } : {};
  if (subscriptionFlags) {
    // Safe mode did not yield a designated relay before the pre-prompt deadline on the pinned build.
    const bare = args.indexOf("--bare");
    if (bare < 0) throw Error("Baseline launch changed.");
    const settings = join(root, "subscription-settings.json");
    await writeFile(settings, JSON.stringify(subscriptionReadSettings(genuine, omitVerbs)), { flag: "wx" });
    args.splice(bare, 1, "--system-prompt-snapshot", "off", "--settings", settings);
    env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
    await prepareSyntheticConfig?.(configDir);
  } else if (omitVerbs) args.unshift("--settings", JSON.stringify(pluginChange));
  if (genuine) {
    await requirePersonalSubscription(exe, env, workspace);
    args[args.indexOf("--max-turns") + 1] = "3";
  }
  const child = spawn(exe, args, { cwd: workspace, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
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
        if (genuine && event.type === "rate_limit_event" && (event.rate_limit_info?.isUsingOverage === true || event.rate_limit_info?.status === "rejected"))
          throw new SmokeRefusal("Native subscription reported a limit or overage; smoke stopped.");
        if (event.type === "system" && event.subtype === "init") {
          if (initialized || event.session_id !== sessionId) throw Error("Unexpected fixture session.");
          initialized = true;
          if (genuine && (event.apiKeySource !== "none" || event.served_by_anthropic === false))
            throw new SmokeRefusal("Native init did not corroborate subscription-only first-party access.");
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
    return await Promise.race([run(), new Promise((_, reject) => { timeout = setTimeout(() => reject(Error("Profile trial timed out.")), genuine ? 90000 : 45000); })]);
  } finally {
    clearTimeout(timeout);
    try { invalidate(); } finally {
      if (genuine && child.exitCode === null && child.signalCode === null) child.kill();
      await stopHarness(child, stopped);
    }
  }
}
