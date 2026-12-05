import { spawn } from "node:child_process";
import { once } from "node:events";
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { fixtureProfile, stopHarness } from "./fixture-harness.mjs";
import { checkBoundaryPort } from "./file-boundary-probe.mjs";
import { parentPrompt, pinnedReadTool, sample, startScriptedModel } from "./scripted-model.mjs";
import { fixtureTokens, parseSiblingResult, siblingAgents, siblingPrompt, siblingSample } from "./sibling-script.mjs";
import { measuredMove, isWorkerScenario } from "./worker-workspace.mjs";
import { taskPropose, taskRead, taskSearch } from "./task-read-script.mjs";
import { workspaceCommands, workspaceLocation, workspacePrompt, workspacePwd } from "./workspace-script.mjs";

function collect(message, stream, siblings, pinnedRevision, workspaceRoot, allowedCommands, task) {
  if (message.type !== "assistant" && message.type !== "user") return;
  const blocks = message.message?.content;
  if (!Array.isArray(blocks)) return;
  for (const block of blocks) {
    const common = {
      parentToolUseId: message.parent_tool_use_id,
      sessionId: message.session_id ?? null,
      uuid: message.uuid ?? null,
    };
    if (block.type === "tool_use") {
      const use = { kind: "use", id: block.id, name: block.name, ...common };
      if (task && block.name === taskPropose) use.finding = block.input;
      if (workspaceRoot && block.name === "Agent") use.foregroundFixture = block.input?.subagent_type === "fixture-child" && block.input?.run_in_background === false;
      if (workspaceRoot && block.name === "Bash") {
        if (!allowedCommands.includes(block.input?.command)) throw Error("Unexpected workspace fixture command.");
        use.command = block.input.command;
      }
      if (workspaceRoot && ["EnterWorktree", "ExitWorktree"].includes(block.name)) {
        const [key, value] = block.name === "EnterWorktree" ? ["name", "fixture-move"] : ["action", "keep"];
        if (Object.keys(block.input ?? {}).length !== 1 || block.input[key] !== value) throw Error("Unexpected fixture worktree parameters.");
        use.input = { [key]: value };
      }
      stream.push(use);
    }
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
          if (task) tokens.taskPayload = value;
          else tokens.source = value.source;
        }
      }
      if (workspaceRoot) {
        const use = stream.find(e => e.kind === "use" && e.id === block.tool_use_id);
        if (use?.command === workspacePwd || use?.command === measuredMove) tokens.pwdLocation = block.is_error ? "unavailable" : workspaceLocation(text, workspaceRoot);
        if (use?.name === "EnterWorktree" || use?.name === "ExitWorktree") {
          if (text?.includes("--restricted needs a trusted folder")) tokens.worktreeOutcome = "folder-trust-required";
          else if (text?.includes("there is no active EnterWorktree session to exit")) tokens.worktreeOutcome = "no-active-worktree";
          else tokens.worktreeOutcome = block.is_error ? "error" : "completed";
        }
      }
      stream.push({ kind: "result", id: block.tool_use_id, isError: block.is_error === true, ...tokens, ...common });
    }
  }
}

/** Perform one scripted parent/child run against a fixed local tool with synthetic input. */
export async function runInvocations({ root, workspace, sessionId, peers, onStart, onStopped,
  scenario = "invocations", observeHook = scenario === "invocations", observeResults = false, returnChildCanary = false,
  fileBoundaryPort, pinnedRevision, allowProjectB = true, settingsProjectB = false }) {
  const siblings = scenario === "siblings";
  const worktree = scenario === "workspace-worktree";
  const task = scenario === "task-collection" || scenario === "task-proposals";
  const worker = isWorkerScenario(scenario);
  const nested = scenario === "workspace-nested" || worker;
  const workspaceChange = scenario === "workspace-change" || nested || worktree || task;
  const allowedCommands = task ? [workspacePwd, "cd ../project-b"] : worker ? [workspacePwd, ...(scenario === "worker-stay" ? [] : ["cd project-b"])] : worktree ? [workspacePwd] : workspaceCommands(nested);
  const observedCommands = worker && scenario !== "worker-stay" ? [...allowedCommands, measuredMove] : allowedCommands;
  if (!siblings && !workspaceChange && scenario !== "invocations") throw Error("Unknown invocation scenario.");
  if (settingsProjectB && (scenario !== "workspace-change" || allowProjectB)) throw Error("Expected settings-only sibling directory.");
  const expectedPeers = siblings ? ["observation", "sibling"] : ["observation"];
  if (peers.length !== expectedPeers.length || !expectedPeers.every(name => peers.some(p => p.name === name))) throw Error("Unexpected fixture peers.");
  if ((observeResults || returnChildCanary) && !siblings) throw Error("Result observation requires the sibling fixture.");
  if (fileBoundaryPort !== undefined) {
    if (!siblings || !observeResults) throw Error("File observation requires both sibling result hooks.");
    checkBoundaryPort(fileBoundaryPort);
  }
  if (pinnedRevision && (siblings || observeHook)) throw Error("Pinned reads require the foreground, hook-free fixture.");
  let workspaceRoot;
  if (workspaceChange) {
    if ((!task && !pinnedRevision) || observeHook) throw Error("Unexpected workspace fixture revision or hook setting.");
    workspaceRoot = await realpath(root);
    if (await realpath(workspace) !== join(workspaceRoot, "workspace")) throw Error("Expected this fixture's workspace.");
    if (worktree) {
      const underTemp = relative(await realpath(tmpdir()), workspaceRoot);
      const git = join(workspaceRoot, "workspace", ".git");
      if (!underTemp || isAbsolute(underTemp) || underTemp.split(sep)[0] === ".." || !(await lstat(git)).isDirectory() || await realpath(git) !== git)
        throw Error("Native worktree trials require the fixture's own disposable Git directory.");
    } else {
      const target = join(nested ? workspace : workspaceRoot, "project-b");
      if (await realpath(target) !== target) throw Error("Expected disposable project-b directory.");
    }
  }
  const { configDir, env, mcp } = await fixtureProfile(root, peers);
  const settings = join(root, "observation-settings.json");
  const hook = { type: "command", command: process.execPath, args: [fileURLToPath(new URL("./invocation-hook.mjs", import.meta.url)), join(root, "receipts")] };
  const fixtureSettings = observeHook ? { hooks: { PreToolUse: [{ matcher: sample, hooks: [hook] }] } } : {};
  if (settingsProjectB) fixtureSettings.permissions = { additionalDirectories: [join(workspaceRoot, "project-b")] };
  const workspaceHookDir = join(root, "workspace-hooks");
  if (workspaceChange && !task) {
    await mkdir(workspaceHookDir);
    const command = { type: "command", command: process.execPath, args: [fileURLToPath(new URL("./workspace-hook.mjs", import.meta.url)), workspaceHookDir] };
    fixtureSettings.hooks = { PreToolUse: [{ matcher: pinnedReadTool, hooks: [command] }] };
  }
  if (observeResults) {
    const dir = join(root, "result-hooks");
    await mkdir(dir);
    const command = { type: "command", command: process.execPath, args: [fileURLToPath(new URL("./sibling-result-hook.mjs", import.meta.url)), dir] };
    if (fileBoundaryPort !== undefined) command.args.push(String(fileBoundaryPort));
    fixtureSettings.hooks ??= {};
    fixtureSettings.hooks.PostToolUse = [sample, siblingSample].map(matcher => ({ matcher, hooks: [command] }));
  }
  await writeFile(settings, JSON.stringify(fixtureSettings), { flag: "wx" });
  const model = await startScriptedModel(siblings, returnChildCanary, pinnedRevision, workspaceChange ? scenario : undefined);
  env.ANTHROPIC_BASE_URL = model.url;
  env.ANTHROPIC_API_KEY = model.token;
  env.ENABLE_TOOL_SEARCH = "false";
  env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS = "1";
  const tool = task ? taskRead : pinnedRevision ? pinnedReadTool : sample;
  const agents = siblings ? siblingAgents : { "fixture-child": { description: "Sample the observation fixture", prompt: "Run the fixture.", tools: worker ? ["Bash", tool] : [tool] } };
  const allowed = workspaceChange ? [...(worktree ? [`Bash(${workspacePwd})`, "EnterWorktree", "ExitWorktree"] : allowedCommands.map(cmd => `Bash(${cmd})`)), tool] :
    [...Object.keys(agents).map(name => `Agent(${name})`), tool];
  if (siblings) allowed.push(siblingSample);
  if (worker) allowed.push("Agent(fixture-child)");
  if (task) allowed.push(taskSearch);
  if (scenario === "task-proposals") allowed.push(taskPropose);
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
        worker ? "Agent,Bash" : worktree ? "Bash,EnterWorktree,ExitWorktree" : workspaceChange ? "Bash" : "Agent",
        "--allowedTools",
        ...allowed,
        "--permission-mode",
        "dontAsk",
        ...(workspaceChange && !worker ? (allowProjectB && (scenario === "workspace-change" || task) ? ["--add-dir", join(workspaceRoot, "project-b")] : []) : ["--agents", JSON.stringify(agents)]),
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
      await onStart({ pid: child.pid, configDir, ...(task && { recipientProfile: { modelUrl: model.url, settings } }) });
      child.stdin.write(
        JSON.stringify({
          type: "user",
          message: { role: "user", content: workspaceChange ? workspacePrompt : siblings ? siblingPrompt : parentPrompt },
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
        collect(event, stream, siblings, pinnedRevision || task, workspaceRoot, observedCommands, task);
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
    const workspaceHooks = [];
    if (workspaceChange && !task) {
      for (const name of await readdir(workspaceHookDir)) {
        if (!/^toolu_fixture_[a-f0-9]{32}\.json$/.test(name)) throw Error("Unexpected workspace hook receipt name.");
        workspaceHooks.push(JSON.parse(await readFile(join(workspaceHookDir, name), "utf8")));
      }
    }
    return { pid: child.pid, configDir, expected: model.expected, stream, resultSubtype, modelSteps: [...model.steps], modelRequests: { ...model.requests },
      ...(workspaceChange && { workspaceHooks, workspaceUnsupported: model.workspaceUnsupported }),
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
