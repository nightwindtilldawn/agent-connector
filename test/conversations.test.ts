import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync, linkSync, unlinkSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { supervisedConversations } from "../src/api-routes/conversations.ts";
import { offlineConversations, rehearsalRequest } from "../experiments/api-route-offline/conversation-host.ts";
import { model, fileCall, handleFile } from "../src/api-routes/claude-messages.ts";
import { conversationProject } from "../src/api-routes/conversation-project.ts";
import { openDb } from "../src/db.ts";

type Client = Parameters<typeof offlineConversations>[1];
const client: Client = {
  identity: "fixture",
  current: () => true,
  async run(input) {
    input.onInit?.();
    assert.match(input.url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const messages: unknown[] = [{ role: "user", content: "SDK text excluded" }];
    for (let i = 0; i < 2; i++) {
      const response = await fetch(input.url + "/v1/messages", {
        method: "POST",
        redirect: "error",
        signal: input.signal,
        headers: { "content-type": "application/json", "x-api-key": input.key },
        body: JSON.stringify({ model, stream: true, messages }),
      });
      if (!response.ok) throw Error("Gateway rejected request.");
      let block,
        args = "";
      for (const line of (await response.text()).split("\n")) {
        if (line.startsWith("data: ")) {
          const event = JSON.parse(line.slice(6));
          if (event.delta?.type === "text_delta") input.onText(event.delta.text);
          if (event.content_block?.type === "tool_use") block = event.content_block;
          if (event.delta?.type === "input_json_delta") args += event.delta.partial_json;
        }
      }
      if (!block) break;
      const parsed = JSON.parse(args);
      const result = await handleFile(input.conversation!, fileCall(block.name, parsed), () => !input.signal.aborted, input.approve, input.file!);
      messages.push(
        { role: "assistant", content: [{ ...block, input: parsed }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: block.id, ...result }] },
      );
    }
    return { sessionId: randomUUID() };
  },
};
function directory(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-offline-chats-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  return root;
}
type Runtime = ReturnType<typeof offlineConversations>;
async function done(r: Pick<Runtime, "view">, afterDecision = false) {
  for (let i = 0; i < 300; i++) {
    const view = r.view();
    if (view.status !== "running" && !(afterDecision && view.status === "approval")) return view;
    await wait(20);
  }
  throw Error("timeout");
}
test("durable conversation switches retain measured context, explicit continuation and owner pause without replay", async (t) => {
  const dir = directory(t);
  let r = offlineConversations(dir, client);
  const change = (body: object) => r.change({ revision: r.view().revision, ...body });
  const first = r.view();
  try {
    assert.throws(() => offlineConversations(dir, client));
    for (const text of [" ", "x".repeat(8001), "sk-ant-example"]) assert.throws(() => change({ action: "prompt", text }));
    assert.throws(() => change({ action: "prompt", text: "no", history: [] }));
    const cmd = { action: "prompt", revision: first.revision, text: "first topic" };
    r.change(cmd);
    assert.throws(() => r.change(cmd));
    assert.throws(() => change({ action: "new" }));
    assert.equal((await done(r)).status, "completed");
    change({ action: "new" });
    change({ action: "prompt", text: "second topic" });
    assert.doesNotMatch((await done(r)).turns[0].text, /first topic/);
    change({ action: "select", id: first.conversation!.id });
    change({ action: "prompt", text: "follow up" });
    assert.match((await done(r)).turns.at(-1)!.text, /first topic/);
    change({ action: "prompt", text: "Long reply" });
    const v = await done(r);
    assert.equal(v.status, "partial");
    assert.equal(v.lastMeasurement?.output, 8192);
    change({ action: "pause" });
    await r.close();
    r = offlineConversations(dir, client);
    assert.throws(() => r.change(cmd));
    await r.poll();
    assert.equal(r.view().ownerPaused, true);
    assert.equal(r.view().conversation?.sessions.length, 2);
    assert.equal(r.count(), 0);
    assert.throws(() => change({ action: "continue" }));
    change({ action: "resume" });
    change({ action: "continue" });
    assert.match((await done(r)).turns.at(-1)!.text, /completes/);
    assert.equal(r.view().reservedCents, 0);
    assert.equal(r.count(), 1);
    assert.throws(() => change({ action: "continue" }));
    await wait(5);
    await r.poll();
    const usage = r.view();
    assert.equal(usage.conversation?.includedMicros, 40000);
    assert.ok(usage.conversation!.paidMicros! > 0);
    assert.equal(usage.budgetCents, usage.reportedCents);
  } finally {
    await r.close();
  }
});
test("a cancelled dispatched request retains its hold through a restart, blocking new sends", async (t) => {
  const dir = directory(t);
  let r = offlineConversations(dir, client);
  try {
    r.change({ action: "prompt", text: "Slow reply", revision: r.view().revision });
    for (let i = 0; i < 200 && !r.count(); i++) await wait(10);
    assert.equal(r.count(), 1);
    r.change({ action: "cancel", revision: r.view().revision });
    const v = await done(r);
    assert.equal(v.status, "cancelled");
    assert.ok(v.reservedCents > 0);
    await r.close();
    r = offlineConversations(dir, client);
    assert.equal(r.view().reservedCents, v.reservedCents);
    assert.ok(r.view().blocked);
    assert.equal(r.count(), 0);
  } finally {
    await r.close();
  }
});
for (const action of ["cancel", "pause"])
  test(action + " at approval settles only the first call across restart", async (t) => {
    const dir = directory(t);
    let r = offlineConversations(dir, client);
    try {
      r.change({ action: "prompt", text: "Read notes.txt", revision: r.view().revision });
      const v = await done(r);
      assert.equal(v.status, "approval");
      assert.ok(v.reservedCents > 0);
      assert.equal(v.estimatedMicros, v.lastMeasurement?.micros);
      r.change({ action, revision: v.revision });
      await r.close();
      assert.equal(r.count(), 1);
      r = offlineConversations(dir, client);
      assert.equal(r.view().status, "cancelled");
      assert.equal(r.view().ownerPaused, action === "pause");
      assert.equal(r.view().lastMeasurement?.provisional, true);
      assert.equal(r.view().estimatedMicros, v.estimatedMicros);
      assert.equal(r.view().reservedCents, 0);
      assert.equal(r.count(), 0);
    } finally {
      await r.close();
    }
  });

for (const operation of ["Read", "Edit"])
  test(operation + " result fits a small budget by dropping whole older turns", async (t) => {
    const dir = directory(t);
    await offlineConversations(dir, client).close();
    const db = openDb(join(dir, "chat.sqlite"));
    db.exec("UPDATE billing_policy SET settings=json_set(settings,'$.monthlyCents',15,'$.taskCents',15) WHERE provider='claude-agent'");
    db.close();
    const path = join(dir, "workspace", "notes.txt");
    if (operation === "Read") writeFileSync(path, "\u0001".repeat(1500) + "x");
    const r = offlineConversations(dir, client);
    try {
      const prompt = (text: string) => r.change({ action: "prompt", text, revision: r.view().revision });
      prompt("字".repeat(3590));
      assert.equal((await done(r)).status, "completed");
      const replacement = "a".repeat(4050);
      prompt(operation === "Read" ? "Read notes.txt" : "Edit notes.txt: " + replacement);
      const v = await done(r);
      assert.equal(v.status, "approval");
      r.change({ action: "decide", id: v.approval!.id, allow: true, revision: v.revision });
      const final = await done(r, true);
      assert.equal(final.status, "completed");
      assert.equal(r.count(), 3);
      assert.equal(final.reservedCents, 0);
      assert.equal(final.lastMeasurement?.provisional, true);
      if (operation === "Edit") assert.equal(readFileSync(path, "utf8"), replacement);
      else assert.equal(final.turns.at(-1)?.text, readFileSync(path, "utf8"));
    } finally {
      await r.close();
    }
  });

test("crash recovery never repeats an interrupted turn and a new conversation cannot bypass a stop", async (t) => {
  const dir = directory(t);
  const old = offlineConversations(dir, client);
  const id = old.view().conversation!.id;
  await old.close();
  const db = openDb(join(dir, "chat.sqlite"));
  db.prepare("INSERT INTO chat_turns(id,session,prompt,text,status) VALUES('old',?,'incomplete','saved fragment','running')").run(id);
  db.exec("UPDATE billing_policy SET settings=json_set(settings,'$.monthlyCents',2,'$.taskCents',2) WHERE provider='claude-agent'");
  db.close();
  const r = offlineConversations(dir, client);
  try {
    assert.equal(r.view().turns[0].text, "saved fragment");
    assert.equal(r.view().status, "failed");
    assert.equal(r.count(), 0);
    assert.ok(r.view().conversation!.maxOutput < 8192);
    r.change({ action: "prompt", text: "short", revision: r.view().revision });
    assert.equal((await done(r)).status, "completed");
    r.change({ action: "new", revision: r.view().revision });
    assert.ok(r.view().exhausted);
    assert.throws(() => r.change({ action: "prompt", text: "over", revision: r.view().revision }));
  } finally {
    await r.close();
  }
});
test("file access is pinned to approved files, contents and a single decision", (t) => {
  const root = directory(t);
  const path = join(root, "notes.txt");
  writeFileSync(path, "initial");
  const project = conversationProject(root, ["notes.txt"]);
  const read = { name: "read", path: "notes.txt" } as const;
  for (const path of ["../notes.txt", "else.txt", "file:notes.txt"]) assert.throws(() => project.prepare({ ...read, path }));
  const edit = project.prepare({ name: "edit", path: "notes.txt", oldText: "initial", newText: "updated" });
  edit();
  assert.throws(edit);
  assert.equal(readFileSync(path, "utf8"), "updated");
  const stale = project.prepare(read);
  writeFileSync(path, "changed while waiting");
  assert.throws(stale);
  const swapped = project.prepare(read);
  unlinkSync(path);
  writeFileSync(join(root, "else.txt"), "other");
  linkSync(join(root, "else.txt"), path);
  assert.throws(swapped);
});

test("supervised Claude binds one confirmation to the model, history, lease and limits", async (t) => {
  const dir = directory(t);
  const file = join(dir, "private.sqlite");
  const db = openDb(file);
  const project = conversationProject(dir, []);
  const account = { provider: "claude-agent", id: "wrkspc_demo", enabled: false, revision: "one", reporting: false, label: "Claude Agent" };
  let live = true,
    sends = 0;
  const access: Parameters<typeof supervisedConversations>[0]["access"] = {
    account,
    limits: { monthlyCents: 25, taskCents: 25, stopPercent: 99 },
    rehearsal: true,
    project: account.id,
    store: {
      current: (a) => live && a === account,
      close() {},
      withKey(a, purpose, use) {
        assert.equal(a, account);
        assert.equal(purpose, "inference");
        return use("sk-ant-synthetic-12345678");
      },
    },
  };
  const setup = {
    db,
    client,
    project,
    access,
    async stream(request: Request) {
      assert.equal(request.headers.get("anthropic-workspace-id"), account.id);
      if (request.method === "POST") sends++;
      return rehearsalRequest(request);
    },
  };
  await assert.rejects(supervisedConversations({ ...setup, stream: async () => Response.json({ id: "other", type: "model" }) }));
  let c = await supervisedConversations(setup);
  try {
    const input = { action: "prompt", text: "A short test", revision: c.view().revision };
    assert.throws(() => c.change(input));
    const declined = c.prepare(input);
    c.dismiss();
    assert.throws(() => c.confirm(declined.nonce));
    const lost = c.prepare(input);
    live = false;
    assert.throws(() => c.confirm(lost.nonce));
    live = true;
    assert.equal(sends, 0);
    assert.equal(c.view().reservedCents, 0);
    const quote = c.prepare(input);
    assert.equal(quote.reservedCents, 25);
    assert.equal(quote.model, model);
    c.confirm(quote.nonce);
    assert.throws(() => c.confirm(quote.nonce));
    const end = await done(c);
    assert.equal(end.status, "completed");
    assert.equal(end.reservedCents, 0);
    assert.equal(end.budgetCents, 1);
    assert.equal(sends, 1);
    const next = c.prepare({ ...input, revision: end.revision });
    assert.equal(next.history, 1);
    assert.equal(next.reservedCents, 25);
    c.change({ action: "pause", revision: end.revision });
    assert.throws(() => c.confirm(next.nonce));
    await c.close();
    c = await supervisedConversations(setup);
    assert.equal(c.view().turns.length, 1);
    assert.equal(c.view().ownerPaused, true);
    assert.throws(() => c.prepare({ ...input, revision: c.view().revision }));
    assert.equal(sends, 1);
  } finally {
    await c.close();
    db.close();
  }
});
