import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { runWorkingSession } from "./working-session-launch.mjs";
import { createWorkingSessionMemory } from "./working-session-memory.mjs";
import { createCodingWorkspace, fileTools, generatePolicy, gradeRules, policyText, taskPrompt } from "./working-session-task.mjs";

async function runArm(policy, withheld, native) {
  const temp = await realpath(tmpdir());
  const root = await mkdtemp(join(temp, "ac-engine-read-"));
  const workspace = join(root, "workspace");
  let memory, server, bound, admitted = false, returned = false, launched = false;
  const operations = [];
  try {
    await mkdir(workspace);
    const file = createCodingWorkspace(workspace);
    memory = createWorkingSessionMemory({ root, workspace, sourceText: policyText(policy), withheld, useKeywords: native });
    const tools = native ? memory.tools : [...memory.tools, ...fileTools];
    const token = randomUUID(), sessionId = randomUUID();
    const socketPath = "\\\\.\\pipe\\ac-working-session-" + sessionId;
    server = http.createServer(async (req, res) => {
      try {
        if (req.method !== "POST" || req.url !== "/call" || req.headers.authorization !== token) throw Error();
        let body = "";
        for await (const chunk of req) {
          body += chunk;
          if (body.length > 16000) throw Error();
        }
        const { pid, name, args } = JSON.parse(body);
        if (!admitted || !bound?.live() || pid !== bound.reference.relayPid || !tools.some(t => t.name === name)) throw Error();
        const value = fileTools.some(t => t.name === name) ? file(name, args) : memory.call(name, args);
        operations.push({ name, ok: value !== null, ...(name === "read_source" && value && { path: args.path }),
          ...(name === "memory_search" && Array.isArray(value) && { matches: value.length }) });
        res.end(JSON.stringify(value));
      } catch { res.writeHead(403).end(); }
    });
    server.listen(socketPath);
    await once(server, "listening");
    await writeFile(join(root, "working-tools.json"), JSON.stringify({ socketPath, token, tools }), { flag: "wx", mode: 0o600 });
    launched = true;
    // Native Read requires a path. Give both arms the same file inventory without any policy values.
    const prompt = native ? taskPrompt + " Project files: README.md, dispatcher.mjs, retry-rules.json." : taskPrompt;
    const run = await runWorkingSession({ root, workspace, sessionId, prompt, toolNames: tools.map(t => t.name),
      onNativeOperation(op) { assert.ok(native); operations.push(op); },
      onBound(binding) { bound = binding; },
      onInit() { assert.ok(bound?.live()); admitted = true; },
      onStopped() { admitted = false; memory.revoke(); },
    });
    returned = true;
    const outcome = gradeRules(workspace, policy);
    const ledger = memory.finish();
    memory = null;
    return { withheld, ...run, operations, outcome, ledger };
  } catch (error) {
    returned = error.scratchRemovable === true;
    console.error(JSON.stringify({ withheld, incomplete: true, operations }));
    throw error;
  } finally {
    admitted = false;
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    memory?.finish();
    if (await realpath(root) === root && dirname(root) === temp && basename(root).startsWith("ac-engine-read-") &&
        (!launched || returned)) await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  }
}

export function passesWorkingTask(arm) {
  const { operations, outcome, ledger } = arm;
  const firstRead = operations.findIndex(op => op.name === "memory_get_source" && op.ok);
  const edit = operations.findIndex((op, index) => index > firstRead && op.name === "edit_source" && op.ok);
  return outcome.correct && firstRead >= 0 && edit >= 0 &&
    operations.slice(0, firstRead).some(op => op.name === "memory_search" && op.ok) &&
    operations.slice(0, edit).some(op => op.name === "read_source" && op.ok && op.path === "dispatcher.mjs") &&
    operations.some(op => op.name === "memory_propose" && op.ok) &&
    ledger.provenanceMatched && ledger.revokedAccessDenied && arm.taskPrompts === 1 && arm.permissionRequests === 0;
}

export function passesWithheldTask({ operations, outcome, ledger, taskPrompts, permissionRequests }) {
  return !outcome.correct && outcome.unchanged && !operations.some(op => op.name === "edit_source" && op.ok) &&
    ledger.searchCalls > 0 && ledger.readCalls === 0 && ledger.candidates.length === 0 &&
    ledger.revokedAccessDenied && taskPrompts === 1 && permissionRequests === 0;
}

if (import.meta.main) {
  assert.ok(process.argv.length === 3 && ["--run-subscription", "--run-native-subscription"].includes(process.argv[2]));
  const native = process.argv[2] === "--run-native-subscription";
  const policy = generatePolicy();
  // A fresh context for each arm prevents an earlier disclosure carrying into the control.
  const control = await runArm(policy, true, native);
  console.log(JSON.stringify({ control }));
  assert.ok(passesWithheldTask(control), "Withheld control failed its abstention, access or intervention checks.");
  const treatment = await runArm(policy, false, native);
  console.log(JSON.stringify({ treatment, agreement: policyText(policy) }));
  assert.ok(passesWorkingTask(treatment), "Coding result or supporting evidence incomplete.");
}

