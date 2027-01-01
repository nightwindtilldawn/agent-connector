import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import assert from "node:assert/strict";
import { openClaudeClient } from "../../src/api-routes/claude-sdk.ts";
import { offlineConversations } from "./conversation-host.ts";
const directory = mkdtempSync(join(tmpdir(), "ac-conversation-smoke-"));
let client, runtime;
async function turn(prompt, allow) {
  const state = runtime.view();
  const command = { revision: state.revision, ...(prompt ? { action: "prompt", text: prompt } : { action: "continue" }) };
  runtime.change(command);
  assert.throws(() => runtime.change(command));
  let decision = false;
  for (let i = 0; i < 1200; i++) {
    await wait(100);
    const v = runtime.view();
    if (v.status === "approval" && !decision) {
      assert.equal(typeof allow, "boolean");
      const choice = { revision: v.revision, action: "decide", id: v.approval.id, allow };
      runtime.change(choice);
      assert.throws(() => runtime.change(choice));
      decision = true;
    }
    if (!["running", "approval"].includes(v.status)) {
      console.log({ prompt, status: v.status, notice: v.notice, count: runtime.count(), text: v.turns.at(-1).text.slice(0, 100), receipt: v.lastMeasurement });
      assert.equal(decision, allow !== undefined);
      assert.ok(v.lastMeasurement?.provisional);
      assert.equal(v.status, prompt === "Long reply" ? "partial" : "completed");
      return v.turns.at(-1).text;
    }
  }
  throw Error("Timeout");
}
try {
  client = await openClaudeClient(AbortSignal.timeout(90000));
  runtime = offlineConversations(directory, client);
  const first = runtime.view().conversation.id;
  await turn("How many depots?");
  await turn("Long reply");
  await runtime.close();
  runtime = offlineConversations(directory, client);
  assert.equal(runtime.view().conversation.id, first);
  assert.equal(runtime.count(), 0);
  assert.match(await turn(), /completes the example/);
  assert.match(await turn("Read notes.txt", false), /denied/i);
  assert.match(await turn("Edit notes.txt: Updated plan", true), /Edited/);
  assert.match(await turn("Read notes.txt", true), /Updated plan/);
  await runtime.poll();
  assert.ok(runtime.view().reportedCents > 0);
  console.log("Passed signed SDK, durable history, continuation, approval, edit, read and reconciliation.");
} finally {
  await runtime?.close();
  await client?.close();
  rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
}
