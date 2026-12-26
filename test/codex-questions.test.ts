// Codex's questions (request_user_input_async): finding the open ones in a
// rollout, the reply Codex reads, cards that come and go with the log, and
// what Skip and a failed send do. Lines follow real Codex Desktop rollouts.
// Temporary folders only; the real ~/.codex is never touched.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-connector-cq-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");
process.env.GROK_HOME = join(root, "grok");
process.env.DSH_HOME = join(root, "dsh");
process.env.AGENT_CONNECTOR_DATA = join(root, "data");
process.env.GROK_BOT_DIR = join(root, "grok-bot-none");

const { openQuestions, questionCard, codexQuestionResponse, CodexQuestions } = await import("../src/agents/codex-questions.ts");
const { questionReplyText } = await import("../src/agents/codex-question-reply.ts");
const { codex } = await import("../src/agents/codex.ts");
const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { Requests } = await import("../src/requests.ts");

const L = (o: object) => JSON.stringify(o);
const THREAD = "01a224c0-6004-76d0-a065-9820961364b9";
const iso = (ms: number) => new Date(ms).toISOString();

const meta = (at: number, id = THREAD) =>
  L({ timestamp: iso(at), type: "session_meta", payload: { id, timestamp: iso(at), cwd: "C:\\work", originator: "Codex Desktop" } });
const ask = (at: number, call: string, questions: object[], turn = "turn-1") =>
  L({
    timestamp: iso(at),
    type: "event_msg",
    payload: {
      type: "item_completed",
      thread_id: THREAD,
      turn_id: turn,
      item: { type: "AgentMessage", id: call, content: [], phase: "final_answer", delivery: "async", questions },
    },
  });
const said = (at: number, text: string) =>
  L({
    timestamp: iso(at),
    type: "response_item",
    payload: {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text }],
      internal_chat_message_metadata_passthrough: { content_item_kinds: ["user.text"] },
    },
  });
const context = (at: number) =>
  L({
    timestamp: iso(at),
    type: "response_item",
    payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>…</environment_context>" }] },
  });

test("a question is open until the person's next message, and context doesn't close it", () => {
  const t = 1795935900000;
  const text = [
    meta(t),
    ask(t + 1, "call_a", [{ title: "May I create hi.txt?", options: ["Yes", "No"] }]),
    said(t + 2, "create hi.txt"),
    ask(t + 3, "call_b", [
      { title: "Create hi.txt?", options: ["Yes, create it", "No"] },
      { title: "Anything to put in it?", options: null },
    ]),
    context(t + 4),
  ].join("\n");
  const open = openQuestions(text);
  assert.deepEqual(
    open.map((a) => a.callId),
    ["call_b"],
  );
  assert.deepEqual(open[0].questions, [
    { title: "Create hi.txt?", options: ["Yes, create it", "No"] },
    { title: "Anything to put in it?", options: [] },
  ]);
  // A malformed question set (options that aren't words) is no card.
  assert.deepEqual(openQuestions(ask(t, "call_c", [{ title: "x", options: [1, 2] }])), []);
});

test("the reply is worded as the Codex app words it, and reads back as the answers", () => {
  const card = questionCard(THREAD, "C:\\work", {
    callId: "call_b",
    at: 0,
    questions: [
      { title: "Create hi.txt?", options: ["Yes, create it", "No"] },
      { title: "Anything to put in it?", options: [] },
    ],
  });
  assert.equal(card.kind, "question");
  assert.equal(card.summary, "Codex has a question");
  const out = codexQuestionResponse(card, {
    kind: "answer",
    answers: { "Create hi.txt?": { selected: ["Yes, create it", "Not an option"] }, "Anything to put in it?": { custom: " hi " } },
  });
  assert.deepEqual(out, {
    text:
      "<send_user_message_question_reply>\n" +
      '[{"questionItemId":"[\\"request_user_input_async\\",\\"call_b\\",0]","question":"Create hi.txt?","answer":"Yes, create it"},' +
      '{"questionItemId":"[\\"request_user_input_async\\",\\"call_b\\",1]","question":"Anything to put in it?","answer":"hi"}]\n' +
      "</send_user_message_question_reply>",
  });
  assert.equal(questionReplyText((out as { text: string }).text), "Create hi.txt?\n→ Yes, create it\n\nAnything to put in it?\n→ hi");
  assert.equal(codexQuestionResponse(card, { kind: "answer", answers: {} }), undefined);
  assert.deepEqual(codexQuestionResponse(card, { kind: "deny" }), { skip: true });
  assert.equal(codexQuestionResponse(card, { kind: "allow" }), undefined);
});

test("cards follow the log: shown, answered here, answered in Codex, skipped, failed sends shown again", async () => {
  const now = Date.now();
  const dir = join(root, "codex", "sessions", "2026", "11", "29");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `rollout-2026-11-29T07-00-00-${THREAD}.jsonl`);
  writeFileSync(file, [meta(now - 5000), ask(now - 4000, "call_a", [{ title: "Create hi.txt?", options: ["Yes", "No"] }])].join("\n") + "\n");

  const db = openDb(":memory:");
  const engine = new Engine(db, [codex]);
  engine.discover();
  engine.poll();
  const requests = new Requests();
  // The production queue must report billing refusal synchronously and leave the card open. Dismissal never queues a turn.
  const native = new Requests();
  new CodexQuestions(db, native).tick(now);
  assert.match(native.list()[0].answerBlocked!, /queue a new turn/);
  const id = native.list()[0].id;
  assert.match(native.decide(id, { kind: "answer", answers: { "Create hi.txt?": { selected: ["Yes"] } } })!, /Billing/);
  assert.equal(native.list()[0].id, id);
  assert.equal(native.decide(id, { kind: "deny" }), undefined);
  assert.equal(native.list().length, 0);
  const sent: Array<{ thread: string; text: string }> = [];
  let fail = false;
  const injected = new Requests();
  new CodexQuestions(db, injected, { send: async () => assert.fail("Absent billing proof") }).tick(now);
  assert.match(injected.decide(injected.list()[0].id, { kind: "answer", answers: { "Create hi.txt?": { selected: ["Yes"] } } })!, /Billing/);
  const { Billing } = await import("../src/billing.ts");
  const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
  const policy = new Billing(db),
    all = workbenchIntegrations(db).all();
  const queued = new Requests();
  let replies = 0;
  const fixture = new CodexQuestions(db, queued, {
    send: async () => {
      replies++;
      return {};
    },
  });
  const answer = { kind: "answer" as const, answers: { "Create hi.txt?": { selected: ["Yes"] } } };
  fixture.tick(now);
  assert.ok(queued.list()[0].answerBlocked);
  const accept = (revision: number) =>
    policy.change({ kind: "user" }, { revision, provider: "codex", rule: { ...policy.view(all).rule, mode: "provider" }, acceptProviderBilling: true }, all);
  assert.equal(accept(0), undefined);
  fixture.tick(now);
  assert.equal(queued.list()[0].answerBlocked, undefined);
  assert.equal(policy.change({ kind: "user" }, { revision: 1, provider: "codex", rule: null }, all), undefined);
  assert.match(queued.decide(queued.list()[0].id, answer)!, /Billing/);
  assert.equal(replies, 0);
  assert.equal(accept(2), undefined);
  assert.equal(queued.decide(queued.list()[0].id, answer), undefined);
  assert.equal(replies, 1);
  assert.equal(policy.change({ kind: "user" }, { revision: 3, provider: "codex", rule: null }, all), undefined);
  await new Promise((r) => setImmediate(r));
  assert.equal(queued.cards()[0].delivery?.state, "uncertain");
  // Separate the earlier billing probe from this independent send scenario.
  db.exec("DELETE FROM codex_question_receipts");
  const questions = new CodexQuestions(db, requests, {
    verify: () => ({ source: "subscription", paidFallback: false }),
    send: async (thread, text) => {
      sent.push({ thread, text });
      return fail ? { error: "Codex refused the submission." } : { messageId: "m" };
    },
  });

  questions.tick(now);
  let cards = requests.list();
  assert.equal(cards.length, 1);
  assert.equal(cards[0].agent, "codex");
  assert.equal(cards[0].sessionId, THREAD);
  assert.ok(requests.waitingSessions().has(`codex:${THREAD}`));

  // Answered here: sent once, and not shown again while the log hasn't caught up.
  assert.equal(requests.decide(cards[0].id, { kind: "answer", answers: { "Create hi.txt?": { selected: ["Yes"] } } }), undefined);
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].thread, THREAD);
  assert.match(sent[0].text, /"answer":"Yes"/);
  questions.tick(now);
  assert.equal(requests.list().length, 0);

  // The log shows the reply: nothing open. A new question then comes, and is answered in Codex.
  appendFileSync(file, said(now - 3000, sent[0].text) + "\n" + ask(now - 2000, "call_b", [{ title: "Push it?", options: ["Yes", "No"] }]) + "\n");
  engine.poll();
  questions.tick(now);
  cards = requests.list();
  assert.equal(cards.length, 1);
  appendFileSync(file, said(now - 1000, "yes push") + "\n");
  questions.tick(now);
  assert.equal(requests.list().length, 0);

  // Skip: nothing sent, the card stays away.
  appendFileSync(file, ask(now - 900, "call_c", [{ title: "Tag it?", options: ["Yes", "No"] }]) + "\n");
  questions.tick(now);
  assert.equal(requests.decide(requests.list()[0].id, { kind: "deny", message: "The user chose not to answer." }), undefined);
  questions.tick(now);
  assert.equal(requests.list().length, 0);
  assert.equal(sent.length, 1);

  // A send that fails puts the question back.
  appendFileSync(file, said(now - 800, "go on") + "\n" + ask(now - 700, "call_d", [{ title: "Release it?", options: ["Yes", "No"] }]) + "\n");
  questions.tick(now);
  fail = true;
  requests.decide(requests.list()[0].id, { kind: "answer", answers: { "Release it?": { selected: ["No"] } } });
  await new Promise((r) => setImmediate(r));
  assert.equal(sent.length, 2);
  questions.tick(now);
  assert.equal(requests.list().length, 1);

  // A day later it's no longer shown.
  questions.tick(now + 25 * 60 * 60 * 1000);
  assert.equal(requests.list().length, 0);
});

test("a log that can't be read is tried again on the next check, not taken as no questions", () => {
  const now = Date.now();
  const dir = join(root, "codex", "sessions", "2026", "11", "30");
  mkdirSync(dir, { recursive: true });
  const thread = "019d0000-0000-7000-8000-00000000beef";
  const file = join(dir, `rollout-2026-11-30T07-00-00-${thread}.jsonl`);
  writeFileSync(
    file,
    [meta(now - 5000, thread), ask(now - 4000, "call_r", [{ title: "Retry?", options: ["Yes", "No"] }]).replace(THREAD, thread)].join("\n") + "\n",
  );
  const db = openDb(":memory:");
  const engine = new Engine(db, [codex]);
  engine.discover();
  engine.poll();
  const requests = new Requests();
  const mine = () => requests.list().filter((r) => r.sessionId === thread); // the earlier test's log is in the folder too
  let failNext = true;
  const questions = new CodexQuestions(db, requests, { send: async () => ({ messageId: "m" }) }, (f) => {
    if (failNext && f === file) {
      failNext = false;
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    return openQuestions(readFileSync(f, "utf8"));
  });
  const { error } = console;
  const logged: string[] = [];
  console.error = (...a: unknown[]) => logged.push(a.join(" "));
  try {
    questions.tick(now); // the read fails: logged, no card
    assert.equal(mine().length, 0);
    questions.tick(now); // same file, same size and time: read again, and the card shows
  } finally {
    console.error = error;
  }
  assert.equal(mine().length, 1);
  assert.equal(logged.length, 1);
  assert.match(logged[0], /Codex questions: could not read .*: EBUSY/);
});

test("the conversation shows a question reply as the questions and answers", () => {
  const text =
    '<send_user_message_question_reply>\n[{"questionItemId":"[\\"request_user_input_async\\",\\"c\\",0]","question":"Push it?","answer":"Yes"}]\n</send_user_message_question_reply>\n';
  const rows = codex.items!(JSON.parse(said(0, text)), 0);
  assert.equal(rows[0].text, "Push it?\n→ Yes");
});

const answer = { kind: "answer" as const, answers: { "Sample?": { selected: ["Blue"], custom: "ocean" } } };
const fixture = () => {
  const db = openDb(":memory:");
  const file = join(mkdtempSync(join(root, "receipt-")), "thread.jsonl");
  const now = Date.now();
  writeFileSync(file, [meta(now - 1000), ask(now - 500, "call_sample", [{ title: "Sample?", options: ["Blue", "Red"] }])].join("\n") + "\n");
  db.prepare("INSERT INTO sessions(key,agent,session_id,file,updated_at) VALUES (?,'codex',?,?,?)").run("codex:" + THREAD, THREAD, file, now);
  const requests = new Requests();
  const verify = () => ({ source: "subscription" as const, paidFallback: false as const });
  return { db, file, now, requests, verify };
};
const received = (id: string, thread = THREAD) =>
  L({ type: "event_msg", payload: { type: "item_completed", thread_id: thread, item: { type: "UserMessage", client_id: "agent-connector:" + id } } }) + "\n";
const flush = () => new Promise((r) => setImmediate(r));

test("a submitted answer survives reload, restart and a delayed native receipt, without a second send", async () => {
  const { db, file, requests, verify, now } = fixture();
  let sends = 0;
  const gate = Promise.withResolvers<void>();
  const q = new CodexQuestions(db, requests, {
    verify,
    send: async (thread, text, opts) => {
      sends++;
      assert.equal(thread, THREAD);
      assert.match(text, /Blue, ocean/);
      assert.equal(opts.beforeQueue?.(), undefined);
      await gate.promise;
      return { messageId: opts.messageId };
    },
  });
  q.tick();
  const id = requests.list()[0].id;
  assert.equal(requests.decide(id, answer), undefined);
  assert.match(requests.decide(id, answer)!, /no longer/);
  assert.equal(requests.waitingSessions().size, 0);
  assert.equal(requests.cards()[0].delivery?.state, "submitting");
  assert.deepEqual(requests.cards()[0].delivery?.answers, answer.answers);
  gate.resolve();
  await flush();
  assert.equal(requests.cards()[0].delivery?.state, "queued");
  const fresh = new Requests();
  const restarted = new CodexQuestions(db, fresh, {
    verify,
    send: async () => {
      sends++;
      return {};
    },
  });
  restarted.tick();
  assert.equal(fresh.list().length, 0);
  assert.equal(fresh.cards()[0].delivery?.state, "queued");
  assert.deepEqual(fresh.cards()[0].delivery?.answers, answer.answers);
  appendFileSync(file, received(id, "other") + received("another") + L({ client_id: "agent-connector:" + id }) + "\n");
  restarted.tick();
  assert.equal(fresh.cards()[0].delivery?.state, "queued");
  restarted.tick(now + 310000);
  assert.equal(fresh.cards()[0].delivery?.state, "uncertain");
  assert.match(fresh.decide(id, answer)!, /no longer/);
  appendFileSync(file, received(id));
  restarted.tick(now + 311000);
  assert.equal(fresh.cards()[0].delivery?.state, "delivered");
  restarted.tick(now + 350000);
  assert.deepEqual(fresh.cards(), []);
  assert.equal(sends, 1);
  db.close();
});

test("a definite refusal preserves selections for explicit retry, an ambiguous handoff never retries", async () => {
  const { db, requests, file, verify } = fixture();
  let sends = 0;
  const q = new CodexQuestions(db, requests, {
    verify,
    send: async () => (++sends === 1 ? { error: "refused" } : { error: "lost acknowledgement", uncertain: true }),
  });
  q.tick();
  const id = requests.list()[0].id;
  requests.decide(id, answer);
  await flush();
  const retry = requests.list()[0];
  assert.notEqual(retry.id, id);
  assert.equal(retry.delivery?.state, "failed");
  assert.deepEqual(retry.delivery?.answers, answer.answers);
  assert.match(requests.decide(id, answer)!, /no longer/);
  assert.equal(requests.decide(retry.id, answer), undefined);
  await flush();
  assert.equal(requests.list().length, 0);
  assert.equal(requests.cards()[0].delivery?.state, "uncertain");
  appendFileSync(file, received(retry.id));
  q.tick();
  assert.equal(requests.cards()[0].delivery?.state, "delivered");
  assert.equal(sends, 2);
  db.close();
});

test("stale or invalid choices cannot enqueue even between polls or during queue initialization", async () => {
  for (const during of [false, true]) {
    const { db, requests, file, verify } = fixture();
    const close = () => appendFileSync(file, said(Date.now(), "moved on") + "\n");
    let sends = 0;
    const q = new CodexQuestions(db, requests, {
      verify,
      send: async (_thread, _text, opts) => {
        close();
        const error = opts.beforeQueue?.();
        if (error) return { error };
        sends++;
        return { messageId: opts.messageId };
      },
    });
    q.tick();
    const card = requests.list()[0];
    for (const selected of [[], ["Red", "Blue"], ["not an option"]])
      assert.match(requests.decide(card.id, { kind: "answer", answers: { "Sample?": { selected } } })!, /valid answer/);
    if (!during) close();
    const result = requests.decide(card.id, answer);
    if (!during) assert.match(result!, /no longer/);
    else assert.equal(result, undefined);
    await flush();
    q.tick();
    assert.equal(sends, 0);
    assert.equal(requests.list().length, 0);
    db.close();
  }
});

test("repeated question titles have independent answers bound to their native item index", () => {
  const card = questionCard(THREAD, undefined, {
    callId: "call",
    at: 1,
    questions: [
      { title: "Label", options: [] },
      { title: "Label", options: [] },
    ],
  });
  const [a, b] = card.questions;
  assert.notEqual(a.answerKey, b.answerKey);
  const result = codexQuestionResponse(card, { kind: "answer", answers: { [a.answerKey!]: { custom: "First" }, [b.answerKey!]: { custom: "Second" } } });
  assert.ok(result && "text" in result);
  assert.equal(questionReplyText(result.text), "Label\n→ First\n\nLabel\n→ Second");
});
