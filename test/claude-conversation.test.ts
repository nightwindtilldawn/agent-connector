import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeOperation, conversationBudget, fileCall, handleFile, editTool, readTool, model, type Conversation } from "../src/api-routes/claude-messages.ts";
import { gatewayConversation, meteredHttp } from "../src/api-routes/metered-http.ts";
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";

function snapshot(values: Partial<Conversation> = {}): Conversation {
  return Object.freeze({
    prompt: "Continue with the next point.",
    history: Object.freeze([
      Object.freeze({ role: "user" as const, content: "An earlier question." }),
      Object.freeze({ role: "assistant" as const, content: "An earlier answer." }),
    ]),
    tools: true,
    ...values,
  });
}
const first = { role: "user", content: "SDK message, never sent." };
const body = (messages: unknown[] = [first]) =>
  JSON.stringify({ model, stream: true, messages, system: "Unapproved system text", metadata: { id: "private" } });
const noSend = async () => assert.fail("No provider request expected.");

test("fixed-sample SDK resume accepts only empty assistant citations and strips them", () => {
  for (const citations of [null, []]) {
    const replay = { role: "assistant", content: [{ type: "text", text: "Approved.", citations }] };
    const op = claudeOperation("/v1/messages", body([first, replay, first]), { send: noSend });
    assert.deepEqual(JSON.parse(op.identity).messages[1].content, [{ type: "text", text: "Approved." }]);
    assert.throws(() => claudeOperation("/v1/messages", body([{ ...replay, role: "user" }]), { send: noSend }));
  }
  for (const citations of [true, {}, [{}]])
    assert.throws(() =>
      claudeOperation("/v1/messages", body([first, { role: "assistant", content: [{ type: "text", text: "Answer", citations }] }, first]), { send: noSend }),
    );
});

test("adaptive output prices the serialized history before forwarding and never grants extra budget", () => {
  assert.deepEqual(conversationBudget(1000), { maxTokens: 8192, ceiling: 13 });
  assert.deepEqual(conversationBudget(1000, 2), { maxTokens: 933, ceiling: 2 });
  assert.deepEqual(conversationBudget(1000, 2, 200), { maxTokens: 200, ceiling: 1 });
  for (const [size, budget, limit] of [
    [1, 0, 8192],
    [1, 25, 8192],
    [2, 1, 8193],
    [1, 2, -1],
    [100000, 24, 8192],
    [1.5, 1, 1],
  ])
    assert.throws(() => conversationBudget(size, budget, limit));
  const c = snapshot({ prompt: "É".repeat(24000), tools: false });
  const op = claudeOperation("/v1/messages", body(), { conversation: c, send: noSend });
  const normalized = JSON.parse(op.identity);
  assert.equal(op.ceiling, 24);
  assert.ok(normalized.max_tokens > 0 && normalized.max_tokens < 8192);
  assert.equal(normalized.tools, undefined);
  assert.deepEqual(normalized.messages, [...c.history, { role: "user", content: c.prompt }]);
  assert(!op.identity.includes("SDK message") && !op.identity.includes("private") && !op.identity.includes("Unapproved"));
});

test("the supervised route, mutable history, SDK history and unpriced tools cannot enter a conversation", () => {
  const c = snapshot();
  const send = noSend;
  const quote = (conversation: Conversation, data = body()) => claudeOperation("/v1/messages", data, { conversation, send });
  assert.throws(() => claudeOperation("/v1/messages", body(), { conversation: c, send, supervised: "analysis" }));
  assert.throws(() => quote({ ...c }));
  assert.throws(() => quote(snapshot({ history: [...c.history] })));
  assert.throws(() => quote(snapshot({ history: Object.freeze([{ ...c.history[0] }, c.history[1]]) })));
  assert.throws(() => quote(c, body([first, first])));
  assert.throws(() => quote(c, JSON.stringify({ ...JSON.parse(body()), tools: [{ name: "remote" }] })));
  assert.throws(() => quote(snapshot({ tools: false }), JSON.stringify({ ...JSON.parse(body()), tools: [{ name: readTool }] })));
  for (const path of ["", "/absolute", "..", "../other", "a/./b", "a\\b", "C:/outside", "a/b:stream"]) assert.throws(() => fileCall(readTool, { path }));
  assert.throws(() => fileCall(readTool, { path: "a", extra: true }));
  assert.throws(() => fileCall(editTool, { path: "a", oldText: "", newText: "b" }));
});

function response(name: string, args: unknown) {
  const tool = !!name;
  const events = [
    {
      type: "message_start",
      message: {
        type: "message",
        id: "msg",
        role: "assistant",
        model,
        content: [],
        usage: { input_tokens: 1, output_tokens: 0 },
        stop_reason: null,
        stop_sequence: null,
      },
    },
    { type: "content_block_start", index: 0, content_block: tool ? { type: "tool_use", id: "t", name, input: {} } : { type: "text", text: "" } },
    {
      type: "content_block_delta",
      index: 0,
      delta: tool ? { type: "input_json_delta", partial_json: JSON.stringify(args) } : { type: "text_delta", text: "done" },
    },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } },
    { type: "message_stop" },
  ];
  return new Response(events.map((e) => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

for (const outcome of ["read", "edit", "deny", "revoked", "unmeasured"]) {
  test("only a counted file request can obtain a one-use decision and a measured follow-up · " + outcome, async () => {
    const db = openDb(":memory:");
    const requests = new Billing(db).requests;
    const c = snapshot();
    const name = outcome === "edit" ? editTool : readTool;
    const args = name === readTool ? { path: "sample.txt" } : { path: "sample.txt", oldText: "a", newText: "b" };
    const call = fileCall(name, args);
    const upstream: string[] = [];
    let progress = 0;
    requests.forward = async (input, current, send) => {
      assert(current() && input.ceiling <= 24);
      await send(async () => (outcome === "unmeasured" ? "unavailable" : "counted"));
      return "sent";
    };
    const turn = {
      conversation: c,
      task: "fixture",
      requests,
      current: () => true,
      prepare: (path: string, data: string) =>
        claudeOperation(path, data, {
          conversation: c,
          onProgress() {
            progress++;
          },
          async send(text) {
            upstream.push(text);
            return response(upstream.length === 1 ? name : "", args);
          },
        }),
    };
    const http = await meteredHttp(turn);
    const post = async (payload: string) => {
      const res = await fetch(http.url + "/v1/messages", {
        method: "POST",
        headers: { "x-api-key": http.key, "content-type": "application/json" },
        body: payload,
      });
      return { status: res.status, text: await res.text() };
    };
    let decisions = 0,
      actions = 0,
      active = true;
    const invoke = () =>
      handleFile(
        c,
        call,
        () => active,
        async (desc, requested) => {
          decisions++;
          assert(desc.includes(args.path));
          assert.deepEqual(requested, call);
          if (outcome === "revoked") active = false;
          return outcome !== "deny";
        },
        async () => {
          actions++;
          return "Approved text.";
        },
      );
    try {
      assert.equal(gatewayConversation(http.url, http.key), c);
      await assert.rejects(meteredHttp(turn));
      await assert.rejects(invoke());
      const reply = await post(body());
      if (outcome === "unmeasured") {
        assert(!reply.text.includes("tool_use"));
        await assert.rejects(invoke());
        assert.equal(decisions, 0);
        return;
      }
      assert(reply.text.includes("tool_use"));
      assert.equal((await post(body())).status, 400);
      if (outcome === "revoked") {
        await assert.rejects(invoke());
        assert.equal(actions, 0);
        return;
      }
      await invoke();
      await assert.rejects(invoke());
      assert.equal(decisions, 1);
      assert.equal(actions, Number(outcome !== "deny"));
      const assistant = { role: "assistant", content: [{ type: "tool_use", id: "t", name, input: args }] };
      const user = { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: "untrusted" }] };
      assert.equal((await post(body([first, assistant, user]))).status, 200);
      assert.equal((await post(body())).status, 400);
      assert.equal(upstream.length, 2);
      assert.equal(progress, 4);
      assert(!upstream[1].includes("untrusted"));
      const result = JSON.parse(upstream[1]).messages.at(-1).content[0];
      assert.equal(result.content, outcome === "deny" ? "Operation denied." : "Approved text.");
    } finally {
      await http.close();
      db.close();
    }
  });
}
