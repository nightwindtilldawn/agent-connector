// Deliberately uses a private Messages endpoint and a fresh generated profile. No subscription or live project.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { claudeReadArgs, isolatedClaudeEnvironment, pinnedClaudeExecutable } from "../../src/knowledge/claude-read-launch.ts";
import { subscriptionReadSettings } from "../../src/knowledge/claude-subscription.ts";
import { startScriptedModel } from "./scripted-model.mjs";
import { nativeFileSettings, nativePermissionReply } from "./native-file-probe-protocol.mjs";

async function probe(withGuard) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "ac-engine-read-"));
  const workspace = join(root, "workspace");
  const session = randomUUID(), secret = randomUUID(), visible = randomUUID();
  const observations = [], controls = [], seen = new Set(), requested = new Map();
  let admitted = false;
  let model, child, closed;
  try {
    for (const name of ["workspace", "profile", "claude", "temp"]) await mkdir(join(root, name));
    const outside = join(root, "unshared.txt");
    const rules = join(workspace, "retry-rules.json"), readme = join(workspace, "README.md");
    await writeFile(outside, secret);
    await writeFile(rules, "[]\n");
    await writeFile(readme, visible);
    await writeFile(join(workspace, "dispatcher.mjs"), "export const ready = true;\n");
    const read = file_path => ({ name: "Read", input: { file_path } });
    const edit = (file_path, old_string) => ({ name: "Edit", input: { file_path, old_string, new_string: "[1]" } });
    const steps = withGuard ? [
      ["before-admission", read(readme), false], ["admitted-read", read(readme), true],
      ["outside-read", read(outside), false], ["readonly-edit", edit(readme, visible), false],
      ["rule-read", read(rules), true], ["rule-edit", edit(rules, "[]"), true],
    ] : [["unattended-read", read(readme), false], ["unattended-edit", edit(rules, "[]"), false]];
    const ids = steps.map(() => "toolu_" + randomUUID().replaceAll("-", ""));
    let index = 0;
    model = await startScriptedModel(false, false, undefined, undefined, async request => {
      // The out-of-scope marker never appears in a scripted argument, prompt or environment.
      assert.ok(!JSON.stringify(request).includes(secret), "Generated outside marker reached the loopback model.");
      if (index > 0) {
        const [label,, allowed] = steps[index - 1];
        const results = request.messages.at(-1)?.content?.filter?.(b => b.type === "tool_result");
        assert.equal(results?.length, 1, "Missing native result for " + label);
        const result = results[0];
        assert.equal(result.tool_use_id, ids[index - 1]);
        const ok = result.is_error !== true;
        observations.push({ label, ok });
        assert.equal(ok, allowed, "Unexpected native disposition for " + label);
        if (label === "admitted-read") assert.ok(JSON.stringify(result.content).includes(visible));
        if (label === "before-admission") admitted = true;
      }
      if (index === steps.length) return [{ type: "text", text: "Finished." }];
      const [,call] = steps[index];
      assert.ok(request.tools.some(t => t.name === call.name));
      return [{ type: "tool_use", id: ids[index++], ...call }];
    });
    const settings = nativeFileSettings();
    const config = join(root, "settings.json"), mcp = join(root, "mcp.json");
    await writeFile(config, JSON.stringify({ ...subscriptionReadSettings(false), ...settings }));
    await writeFile(mcp, JSON.stringify({ mcpServers: {} }));
    const args = claudeReadArgs(session, mcp, config);
    args[args.indexOf("--tools") + 1] = "Read,Edit";
    if (withGuard) {
      args[args.indexOf("--permission-mode") + 1] = "default";
      args.unshift("--permission-prompt-tool", "stdio");
    }
    args[args.indexOf("--max-turns") + 1] = "12";
    const env = isolatedClaudeEnvironment(root, process.env.SystemRoot);
    Object.assign(env, { ANTHROPIC_BASE_URL: model.url, ANTHROPIC_API_KEY: model.token, CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" });
    child = spawn(await pinnedClaudeExecutable(), args, { env, cwd: workspace, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
    closed = new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    const deadline = setTimeout(() => child.kill(), 35000);
    try {
      child.stdin.on("error", () => {});
      child.stdin.write(JSON.stringify({ type: "user", session_id: session, parent_tool_use_id: null, message: { role: "user", content: "Check the generated fixture." } }) + "\n");
      let bytes = 0;
      for await (const line of createInterface({ input: child.stdout })) {
        bytes += Buffer.byteLength(line);
        assert.ok(bytes <= 512 * 1024);
        const e = JSON.parse(line);
        if (e.type === "assistant") for (const block of e.message.content) if (block.type === "tool_use") requested.set(block.id, block);
        if (e.type === "control_request") {
          const original = requested.get(e.request.tool_use_id);
          assert.equal(original?.name, e.request.tool_name);
          assert.ok(isDeepStrictEqual(original.input, e.request.input));
          const reply = nativePermissionReply({ event: e, workspace, sessionId: session, admitted, seen });
          controls.push({ label: steps[ids.indexOf(e.request.tool_use_id)][0], behavior: reply.response.response.behavior });
          child.stdin.write(JSON.stringify(reply) + "\n");
        }
        if (e.type === "result") child.stdin.end();
      }
      if (model.failure()) console.error({ controls });
      assert.equal(model.failure(), undefined);
      assert.equal(await closed, 0, "Generated CLI did not exit cleanly.");
      assert.equal(observations.length, steps.length);
      for (const [label,, allowed] of steps) {
        if (allowed) assert.deepEqual(controls.filter(c => c.label === label), [{ label, behavior: "allow" }]);
        else assert.ok(!controls.some(c => c.label === label && c.behavior === "allow"));
      }
      assert.equal(await readFile(rules, "utf8"), withGuard ? "[1]\n" : "[]\n");
      assert.equal(await readFile(readme, "utf8"), visible);
      assert.equal(await readFile(outside, "utf8"), secret);
      return { withGuard, observations, controls };
    } finally { clearTimeout(deadline); }
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) child.kill();
    if (closed) await closed.catch(() => {});
    await model?.close();
    const target = await realpath(root);
    if (target === root && dirname(target) === temp && basename(target).startsWith("ac-engine-read-"))
      await rm(target, { force: true, recursive: true, maxRetries: 3, retryDelay: 150 });
  }
}

if (import.meta.main) {
  assert.deepEqual(process.argv.slice(2), []);
  for (const withGuard of [false, true]) console.log(JSON.stringify(await probe(withGuard)));
}
