// Genuine subscription experiment. Only the fixed operator can initiate a generated task.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { claudeReadArgs, isolatedClaudeEnvironment, nativeReadTools, pinnedClaudeExecutable, readServer } from "../../src/knowledge/claude-read-launch.ts";
import { dedicatedConfigDir, requirePersonalSubscription, subscriptionReadSettings } from "../../src/knowledge/claude-subscription.ts";
import { CLAUDE_READ_BOOTSTRAP, ClaudeTaskProtocolRefusal, ClaudeTaskTurns } from "../../src/knowledge/claude-task-launcher.ts";
import { lookUpStartTimesAsync } from "../../src/live.ts";
import { canonicalPath } from "../../src/messaging/projects.ts";
import { stopHarness } from "./fixture-harness.mjs";
import { launchReference } from "./launch-reference.mjs";

const operator = fileURLToPath(new URL("./working-session-check.mjs", import.meta.url));
const relayFile = fileURLToPath(new URL("./working-session-relay.mjs", import.meta.url));
const suffixes = ["memory_search", "memory_get_source", "memory_propose", "read_source", "edit_source"];
const qualifiedTools = suffixes.map(name => `mcp__${readServer}__${name}`);
const refused = () => Error("Synthetic working-session launch unavailable.");

// Check presence only. Never inspect, print or remove entries in the dedicated login profile.
async function requireTranscriptDirectoryAbsent(configDir) {
  try { await lstat(join(configDir, "projects")); }
  catch (error) { if (error.code === "ENOENT") return; throw refused(); }
  throw refused();
}

/** The synchronous host callbacks own the generated unit. A direct relay is bound before
 * bootstrap. Only the second checked init admits operations. Withdrawal precedes cleanup. */
export async function runWorkingSession(options) {
  const status = { phase: "setup", scratchRemovable: true };
  try {
    return await launch(options, status);
  } catch (error) {
    // These categories come from our protocol grammar, never from the model or child diagnostics.
    const detail = error instanceof ClaudeTaskProtocolRefusal ? ` (${error.phase}/${error.reason}/${error.category})` : "";
    throw Object.assign(Error(`Synthetic working session failed at ${status.phase}${detail}.`), { scratchRemovable: status.scratchRemovable });
  }
}

async function launch({ root, workspace, sessionId, prompt, toolNames, onBound, onInit, onStopped }, status) {
  if (process.argv.length !== 3 || process.argv[1] !== operator || process.argv[2] !== "--run-subscription") throw refused();
  const temp = await realpath(tmpdir());
  if (await realpath(root) !== root || dirname(root) !== temp || !basename(root).startsWith("ac-engine-read-") ||
      workspace !== join(root, "workspace") || await realpath(workspace) !== workspace ||
      typeof prompt !== "string" || !prompt.trim() || prompt.length > 8192 ||
      !Array.isArray(toolNames) || toolNames.length !== suffixes.length || !suffixes.every(name => toolNames.includes(name)) ||
      ![onBound, onInit, onStopped].every(fn => typeof fn === "function")) throw refused();
  const cwd = canonicalPath(workspace);
  if (!cwd) throw refused();
  const turns = new ClaudeTaskTurns(sessionId, cwd, "subscription", qualifiedTools);
  status.phase = "recipient";
  const configDir = await dedicatedConfigDir();
  const exe = await pinnedClaudeExecutable();
  for (const dir of ["profile", "temp"]) await mkdir(join(root, dir));
  const mcp = join(root, "working-mcp.json");
  const settings = join(root, "working-settings.json");
  const env = isolatedClaudeEnvironment(root, process.env.SystemRoot);
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  env.CLAUDE_CONFIG_DIR = configDir;
  await writeFile(mcp, JSON.stringify({ mcpServers: { [readServer]: {
    type: "stdio", command: process.execPath, args: [relayFile, workspace],
    env: { CLAUDE_CONFIG_DIR: join(root, "relay-config"), ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", CLAUDE_CODE_OAUTH_TOKEN: "" },
  } } }), { flag: "wx" });
  await writeFile(settings, JSON.stringify(subscriptionReadSettings(true)), { flag: "wx" });
  await requirePersonalSubscription(exe, env, workspace);
  status.phase = "transcript-preflight";
  await requireTranscriptDirectoryAbsent(configDir);
  const args = claudeReadArgs(sessionId, mcp, settings);
  args.splice(args.indexOf("--allowedTools") + 1, nativeReadTools.length, ...qualifiedTools);
  args[args.indexOf("--system-prompt") + 1] = "You are a software engineer working on a generated project. Complete the user's coding task.";
  args[args.indexOf("--max-turns") + 1] = "12";
  status.phase = "spawn";
  const child = spawn(exe, args, { cwd: workspace, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
  status.scratchRemovable = false;
  const closed = new Promise(resolve => child.once("close", resolve));
  child.stdin.on("error", () => {});
  let ended = false;
  function withdraw() {
    if (ended) return;
    ended = true;
    onStopped();
  }
  const live = () => !ended && child.exitCode === null && child.signalCode === null && !child.killed;
  child.once("exit", withdraw);
  let deadline, reference;
  const toolOrder = [];
  const assistantTurns = new Set();
  let completed = false;
  function send(content) {
    if (!live()) throw refused();
    child.stdin.write(JSON.stringify({ type: "user", session_id: sessionId, parent_tool_use_id: null, message: { role: "user", content } }) + "\n");
  }
  async function run() {
    await once(child, "spawn");
    status.phase = "relay-reference";
    reference = await launchReference(child, join(root, "relay.pid"), workspace, sessionId);
    if (!live()) throw refused();
    onBound({ pid: child.pid, configDir, reference, live });
    status.phase = "bootstrap";
    send(CLAUDE_READ_BOOTSTRAP);
    let pending = "", bytes = 0;
    child.stdout.setEncoding("utf8");
    for await (const chunk of child.stdout) {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 512 * 1024) throw refused();
      pending += chunk;
      let newline;
      while ((newline = pending.indexOf("\n")) !== -1) {
        const event = JSON.parse(pending.slice(0, newline));
        pending = pending.slice(newline + 1);
        // The coding turn can emit progress while reasoning. This carries no grant or task content.
        if (turns.admitted && event.type === "system" && event.subtype === "thinking_tokens" &&
            event.session_id === sessionId && event.parent_tool_use_id == null) continue;
        const action = turns.receive(event);
        if (action === "send-owner") {
          status.phase = "coding-task";
          send(prompt);
        }
        if (action === "register") {
          if (!live()) throw refused();
          onInit();
        }
        if (turns.admitted && event.type === "assistant") {
          if (typeof event.message?.id !== "string" || !Array.isArray(event.message.content)) throw refused();
          assistantTurns.add(event.message.id);
          for (const block of event.message.content) {
            if (block.type !== "tool_use") continue;
            const index = qualifiedTools.indexOf(block.name);
            if (index < 0) throw refused();
            toolOrder.push(suffixes[index]);
          }
        }
        if (action === "complete") {
          if (!Array.isArray(event.permission_denials) || event.permission_denials.length) throw refused();
          completed = true;
          withdraw();
          child.stdin.end();
        }
      }
    }
    if ((await closed) !== 0 || !completed || pending.trim()) throw refused();
    return { taskPrompts: 1, bootstrapPrompts: 1, permissionRequests: 0, taskTurns: assistantTurns.size, toolOrder,
      confirmedStopped: true, transcriptDirectoryAbsentBeforeAndAfter: true };
  }
  try {
    return await Promise.race([run(), new Promise((_, reject) => { deadline = setTimeout(() => reject(Error("Synthetic working session timed out.")), 180000); })]);
  } finally {
    clearTimeout(deadline);
    try {
      withdraw();
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await stopHarness(child, closed);
      if (reference) {
        const until = performance.now() + 3000;
        for (;;) {
          try { process.kill(reference.relayPid, 0); }
          catch (error) { if (error.code === "ESRCH") break; throw error; }
          const current = (await lookUpStartTimesAsync([reference.relayPid], 800))?.get(reference.relayPid)?.start;
          if (current && current !== reference.relayStart) break;
          if (performance.now() >= until) throw refused();
          await delay(50);
        }
      }
      status.scratchRemovable = !child.pid || !!reference;
      await requireTranscriptDirectoryAbsent(configDir);
    } catch {
      status.phase = "teardown";
      throw refused();
    }
  }
}
