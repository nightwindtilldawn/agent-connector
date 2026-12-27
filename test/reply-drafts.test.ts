import { after, test } from "node:test";
import assert from "node:assert/strict";
import { replyDrafts } from "../web/src/reply-drafts.ts";

const real = globalThis.fetch;
const kept = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => "0".repeat(64) } });
after(() => {
  globalThis.fetch = real;
  if (kept) Object.defineProperty(globalThis, "localStorage", kept);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

const key = "sample:one";
function windowDrafts() {
  const memory = new Map<string, string>();
  const storage = () => ({
    getItem: (k: string) => memory.get(k) ?? null,
    setItem: (k: string, text: string) => void memory.set(k, text),
    removeItem: (k: string) => void memory.delete(k),
  });
  return { memory, drafts: replyDrafts(storage), reload: () => replyDrafts(storage) };
}

test("a direct reply sends just its words and clears only the submitted edit, even after returning to that session", async () => {
  for (const edits of [[], ["next"], ["next", "first"], ["", "first"], [""]]) {
    const { drafts, memory, reload } = windowDrafts();
    const sent: unknown[] = [];
    const response = Promise.withResolvers<Response>();
    globalThis.fetch = async (url, init) => {
      sent.push([url, init?.method, JSON.parse(String(init?.body))]);
      return response.promise;
    };
    drafts.edit(key, "first");
    const starting = drafts.get(key);
    const sending = drafts.send(key, starting);
    drafts.edit("sample:two", "another session");
    assert.equal(drafts.get(key).busy, true);
    for (const text of edits) drafts.edit(key, text);
    assert.equal(await drafts.send(key, drafts.get(key)), null);
    const updates: string[] = [];
    const leave = drafts.subscribe(() => updates.push(drafts.get(key).text));
    response.resolve(Response.json({ id: "reply-1" }));
    assert.equal(await sending, "reply-1");
    assert.equal(await drafts.send(key, starting), null, "an old press cannot send the new text");
    leave();
    const next = edits.at(-1) ?? "";
    assert.deepEqual(sent, [["/api/sessions/sample%3Aone/reply", "POST", { text: "first" }]]);
    assert.deepEqual(updates, [next]);
    assert.deepEqual(drafts.get(key), { text: next, busy: false });
    assert.equal(memory.size, 0, "nothing persisted while typing or sending");
    assert.ok(drafts.keepForReload());
    assert.deepEqual(JSON.parse(memory.get("agent-connector.reload-drafts")!), { "sample:two": "another session", ...(next && { [key]: next }) });
    const restored = reload();
    assert.equal(memory.size, 0);
    assert.deepEqual(restored.get(key), drafts.get(key));
    assert.equal(restored.get("sample:two").text, "another session");
  }
});

test("a refused, lost or unreadable reply receipt preserves the current draft", async () => {
  for (const body of [null, "{", "{}", '{"id":""}', '{"id":"a/b"}', '{"error":"Refused"}']) {
    for (const edited of [false, true]) {
      const { drafts } = windowDrafts();
      const refused = body?.includes("Refused");
      globalThis.fetch = async () => {
        if (body === null) throw new TypeError("connection lost");
        return new Response(body, { status: refused ? 409 : 200 });
      };
      drafts.edit(key, "first");
      const sending = drafts.send(key, drafts.get(key));
      if (edited) drafts.edit(key, "next");
      assert.equal(await sending, null);
      const { error, ...draft } = drafts.get(key);
      assert.match(error ?? "", refused ? /Refused/ : /may have gone through/);
      assert.deepEqual(draft, { text: edited ? "next" : "first", busy: false });
    }
  }
});

test("blocked storage only prevents reload when there is a draft to keep", () => {
  const drafts = replyDrafts(() => {
    throw new Error("no storage");
  });
  assert.equal(drafts.keepForReload(), true);
  drafts.edit(key, "first");
  assert.equal(drafts.keepForReload(), false);
  assert.equal(drafts.get(key).text, "first");
});

test("an uncertain send is still visible when returning to that session, until a fresh send", async () => {
  const { drafts, memory } = windowDrafts();
  const late = Promise.withResolvers<Response>();
  globalThis.fetch = async () => late.promise;
  drafts.edit(key, "first");
  const sending = drafts.send(key, drafts.get(key));
  drafts.edit("sample:two", "elsewhere");
  late.reject(new TypeError("disconnected"));
  assert.equal(await sending, null);
  const warning = drafts.get(key).error;
  assert.match(warning ?? "", /may have gone through/);
  assert.equal(drafts.get("sample:two").error, undefined);
  drafts.edit(key, "new reply");
  assert.equal(drafts.get(key).error, warning);
  globalThis.fetch = async () => Response.json({ id: "reply-2" });
  const another = drafts.send(key, drafts.get(key));
  assert.equal(drafts.get(key).error, undefined);
  assert.equal(await another, "reply-2");
  assert.equal(drafts.get(key).error, undefined);
  drafts.keepForReload();
  assert.deepEqual(JSON.parse(memory.get("agent-connector.reload-drafts")!), { "sample:two": "elsewhere" });
});
