import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyPracticeScript } from "../experiments/shared-memory-p0/codex-action-audit.ts";
import { actionExamples } from "../experiments/shared-memory-p0/codex-action-cases.ts";
import type { CodexCapture } from "../experiments/shared-memory-p0/codex-wire.ts";
import { trialDigest } from "../experiments/shared-memory-p0/trial.ts";

// Same visible source, two legitimate revisions. A script substitution can give
// internally consistent call, response and citation records without the right read.
function history(which = 1) {
  const { sources } = actionExamples().find(({ entry }) => entry.sources.rows[0].predecessor)!.entry;
  const catalogue = sources.rows.map(({ source, revision, digest }) => ({ source, revision, digest }));
  const row = sources.rows[which];
  const { source, revision } = row;
  const threadId = "thread",
    turnId = "turn",
    prompt = "Generated task";
  const events: { atMs: number; method: string; params: any }[] = [];
  function emit(method: string, params: object) {
    events.push({ atMs: 100 + events.length, method, params: structuredClone({ threadId, turnId, ...params }) });
  }
  function reading(n: number) {
    emit("thread/tokenUsage/updated", { tokenUsage: { last: { totalTokens: 15 }, total: { totalTokens: 15 * n, inputTokens: 10 * n, outputTokens: 5 * n } } });
  }
  function operation(id: string, tool: string, args: object, reply: object) {
    const fields = { tool, namespace: null, arguments: args };
    emit("item/tool/call", { ...fields, callId: id });
    const contentItems = [{ type: "inputText", text: JSON.stringify(reply) }];
    emit("item/completed", { item: { ...fields, type: "dynamicToolCall", id, success: true, status: "completed", contentItems } });
  }
  emit("item/completed", { item: { type: "userMessage", content: [{ type: "text", text: prompt, text_elements: [] }] } });
  operation("call_1", "study_catalogue", {}, { catalogue, annotations: {} });
  reading(1);
  operation("call_2", "study_lookup", catalogue[which], { found: true, row });
  reading(2);
  const answer = { type: "agentMessage", id: "msg_3", text: JSON.stringify({ decision: "recheck", citations: [{ source, revision }] }) };
  emit("item/completed", { item: answer });
  reading(3);
  emit("turn/completed", { turn: { id: turnId, itemsView: "summary", status: "completed", error: null, items: [answer] } });
  const receiver = {
    threadId,
    turnId,
    prompt,
    frame: null,
    workspaceDigest: trialDigest("workspace"),
    workspaceSnapshotDigest: trialDigest([]),
    toolsDigest: trialDigest("tools"),
    requestAtMs: 101,
    boundAtMs: 99,
    terminalAtMs: 109,
    events,
    usage: [{ total_tokens: 15 }, { total_tokens: 15 }, { total_tokens: 15 }],
  } satisfies CodexCapture;
  return { sources, receiver, events, verify: () => verifyPracticeScript("last", receiver, sources) };
}

test("verify generated script intent even when another visible read and every downstream record agree", () => {
  const { sources, receiver, verify } = history();
  verify();
  assert.throws(history(0).verify, /script mismatch/);
  for (const other of ["multiple", "denial", "early"] as const) assert.throws(() => verifyPracticeScript(other, receiver, sources));
  const { events, verify: verifyCitation } = history();
  const { source, revision } = sources.rows[0];
  const changed = JSON.stringify({ decision: "recheck", citations: [{ source, revision }] });
  events[7].params.item.text = events[9].params.turn.items[0].text = changed;
  assert.throws(verifyCitation, /script mismatch/);
});

test("script replay binds terminal clock to the last notification and rejects unreported effects or meter substitutions", () => {
  const { receiver, verify } = history();
  receiver.terminalAtMs++;
  assert.throws(verify);
  const mutations: ((events: ReturnType<typeof history>["events"]) => void)[] = [
    (events) => {
      events[5].params.item.contentItems[0].extra = "undisclosed";
    },
    (events) => {
      events[7].params.item.questions = events[9].params.turn.items[0].questions = [];
    },
    (events) => {
      events[8].params.tokenUsage.total.inputTokens++;
    },
    (events) => {
      events[6].params.tokenUsage.total.totalTokens = 15;
    },
    (events) => {
      events[9].params.turn.id = "other";
    },
    (events) => {
      events[4].params.callId = events[5].params.item.id = "unrelated";
    },
    (events) => {
      events.splice(4, 0, structuredClone(events[1]));
    },
    (events) => {
      events[1].atMs = 99;
    },
  ];
  for (const mutate of mutations) {
    const f = history();
    mutate(f.events);
    assert.throws(f.verify, /script mismatch/);
  }
});
