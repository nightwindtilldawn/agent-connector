import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { fixtureProfile, stopHarness } from "./fixture-harness.mjs";
import { parentPrompt, sample, startScriptedModel } from "./scripted-model.mjs";

function collect(message, stream) {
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
      const receipt = typeof text === "string" && /^fixture-result:[a-f0-9-]{36}$/.test(text) ? text : null;
      stream.push({ kind: "result", id: block.tool_use_id, isError: block.is_error === true, receipt, ...common });
    }
  }
}

/** Perform one scripted parent/child run against a fixed local tool with synthetic input. */
export async function runInvocations({ root, workspace, sessionId, peers, onStart, onStopped, observeHook = true }) {
  if (peers.length !== 1 || peers[0].name !== "observation") throw new Error("Expected only the observation peer.");
  const { configDir, env, mcp } = await fixtureProfile(root, peers);
  const settings = join(root, "observation-settings.json");
  const hook = { type: "command", command: process.execPath, args: [fileURLToPath(new URL("./invocation-hook.mjs", import.meta.url)), join(root, "receipts")] };
  const fixtureSettings = observeHook ? { hooks: { PreToolUse: [{ matcher: sample, hooks: [hook] }] } } : {};
  await writeFile(settings, JSON.stringify(fixtureSettings), { flag: "wx" });
  const model = await startScriptedModel();
  env.ANTHROPIC_BASE_URL = model.url;
  env.ANTHROPIC_API_KEY = model.token;
  env.ENABLE_TOOL_SEARCH = "false";
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
  const agents = { "fixture-child": { description: "Sample the observation fixture", prompt: "Run the fixture.", tools: [sample] } };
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
        "Agent(fixture-child)",
        sample,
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
          message: { role: "user", content: parentPrompt },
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
        collect(event, stream);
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
    return { pid: child.pid, configDir, expected: model.expected, stream, resultSubtype, modelSteps: [...model.steps], modelRequests: { ...model.requests } };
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
