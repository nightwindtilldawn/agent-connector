import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { fixtureProfile, stopHarness } from "./fixture-harness.mjs";
import { checkBoundaryPort } from "./file-boundary-probe.mjs";
import { parentPrompt, pinnedReadTool, sample, startScriptedModel } from "./scripted-model.mjs";
import { fixtureTokens, parseSiblingResult, siblingAgents, siblingPrompt, siblingSample } from "./sibling-script.mjs";

function collect(message, stream, siblings, pinnedRevision) {
  if (message.type !== "assistant" && message.type !== "user") return;
  const blocks = message.message?.content;
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    const common = {
      parentToolUseId: message.parent_tool_use_id,
      sessionId: message.session_id ?? null,
      uuid: message.uuid ?? null,
    };
    if (block.type === "tool_use") stream.push({ kind: "use", id: block.id, name: block.name, ...common });
    if (block.type === "tool_result") {
      const content = block.content;
      const text = typeof content === "string" ? content : content?.length === 1 && content[0].type === "text" ? content[0].text : null;
      const tokens = siblings ? { ...parseSiblingResult(text), ...fixtureTokens(content) }
        : { receipt: typeof text === "string" && /^fixture-result:[a-f0-9-]{36}$/.test(text) ? text : null };
      // Native Agent replies are free-form. Only the fixed fixture's JSON result carries its receipt.
      if (pinnedRevision && text?.startsWith("{")) {
        let value;
        try { value = JSON.parse(text); } catch { /* An unrelated native reply. */ }
        if (typeof value?.receipt === "string" && /^fixture-result:[a-f0-9-]{36}$/.test(value.receipt)) {
          tokens.receipt = value.receipt;
          tokens.source = value.source;
        }
      }
      stream.push({ kind: "result", id: block.tool_use_id, isError: block.is_error === true, ...tokens, ...common });
    }
  }
}

/** Perform one scripted parent/child run against a fixed local tool with synthetic input. */
export async function runInvocations({ root, workspace, sessionId, peers, onStart, onStopped,
  scenario = "invocations", observeHook = scenario === "invocations", observeResults = false, returnChildCanary = false, fileBoundaryPort, pinnedRevision }) {
  const siblings = scenario === "siblings";
  if (!siblings && scenario !== "invocations") throw Error("Unknown invocation scenario.");
  const expectedPeers = siblings ? ["observation", "sibling"] : ["observation"];
  if (peers.length !== expectedPeers.length || !expectedPeers.every(name => peers.some(p => p.name === name))) throw Error("Unexpected fixture peers.");
  if ((observeResults || returnChildCanary) && !siblings) throw Error("Result observation requires the sibling fixture.");
  if (fileBoundaryPort !== undefined) {
    if (!siblings || !observeResults) throw Error("File observation requires both sibling result hooks.");
    checkBoundaryPort(fileBoundaryPort);
  }
  if (pinnedRevision && (siblings || observeHook)) throw Error("Pinned reads require the foreground, hook-free fixture.");
  const { configDir, env, mcp } = await fixtureProfile(root, peers);
  const settings = join(root, "observation-settings.json");
  const hook = { type: "command", command: process.execPath, args: [fileURLToPath(new URL("./invocation-hook.mjs", import.meta.url)), join(root, "receipts")] };
  const fixtureSettings = observeHook ? { hooks: { PreToolUse: [{ matcher: sample, hooks: [hook] }] } } : {};
  if (observeResults) {
    const dir = join(root, "result-hooks");
    await mkdir(dir);
    const command = { type: "command", command: process.execPath, args: [fileURLToPath(new URL("./sibling-result-hook.mjs", import.meta.url)), dir] };
    if (fileBoundaryPort !== undefined) command.args.push(String(fileBoundaryPort));
    fixtureSettings.hooks ??= {};
    fixtureSettings.hooks.PostToolUse = [sample, siblingSample].map(matcher => ({ matcher, hooks: [command] }));
  }
  await writeFile(settings, JSON.stringify(fixtureSettings), { flag: "wx" });
  const model = await startScriptedModel(siblings, returnChildCanary, pinnedRevision);
  env.ANTHROPIC_BASE_URL = model.url;
  env.ANTHROPIC_API_KEY = model.token;
  env.ENABLE_TOOL_SEARCH = "false";
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
  const tool = pinnedRevision ? pinnedReadTool : sample;
  const agents = siblings ? siblingAgents : { "fixture-child": { description: "Sample the observation fixture", prompt: "Run the fixture.", tools: [tool] } };
  const allowed = [...Object.keys(agents).map(name => `Agent(${name})`), tool];
  if (siblings) allowed.push(siblingSample);
  let child;
  let stopped;
  let timeout;
  const stream = [];
  let resultSubtype;
  try {
    child = spawn(
      "claude.exe",
      [
        "--restricted",
        "--setting-sources",
        "",
        "--settings",
        settings,
        "--strict-mcp-config",
        "--mcp-config",
        mcp,
        "--tools",
        "Agent",
        "--allowedTools",
        ...allowed,
        "--permission-mode",
        "dontAsk",
        "--agents",
        JSON.stringify(agents),
        "--session-id",
        sessionId,
        "--model",
        "sonnet",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--print",
      ],
      { cwd: workspace, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
    );
    stopped = new Promise((resolve) => child.once("close", resolve));
    child.stdin.on("error", () => {});
    const lines = createInterface({ input: child.stdout });
    const run = async () => {
      await once(child, "spawn");
      await onStart({ pid: child.pid, configDir });
      child.stdin.write(
        JSON.stringify({
          type: "user",
          message: { role: "user", content: siblings ? siblingPrompt : parentPrompt },
          parent_tool_use_id: null,
          session_id: sessionId,
        }) + "\n",
      );
      for await (const line of lines) {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          throw new Error("The CLI returned an invalid event.");
        }
        collect(event, stream, siblings, pinnedRevision);
        if (event.type === "result") {
          resultSubtype = event.subtype;
          if (!child.stdin.destroyed) child.stdin.end();
          if (event.is_error) throw new Error("Claude reported a fixture error.");
        }
      }
      const code = await stopped;
      if (code !== 0 || resultSubtype !== "success" || !model.steps.includes("parent-done")) throw new Error("Fixture did not complete.");
    };
    await Promise.race([
      run(),
      new Promise((_, reject) => {
        timeout = setTimeout(() => reject(new Error("Fixture timed out.")), 60000);
      }),
    ]);
    return { pid: child.pid, configDir, expected: model.expected, stream, resultSubtype, modelSteps: [...model.steps], modelRequests: { ...model.requests },
      ...(siblings && { modelVisibility: model.modelVisibility }) };
  } catch (error) {
    throw new Error(`${error.message} Model steps: ${model.steps.join(", ") || "none"}. ${model.failure() || ""}`);
  } finally {
    clearTimeout(timeout);
    try {
      if (child) await stopHarness(child, stopped);
      onStopped?.();
    } finally {
      await model.close();
    }
  }
}
