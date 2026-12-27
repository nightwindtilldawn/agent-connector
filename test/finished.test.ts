// Finished turns (web/src/finished.ts): noticed when a session the strip saw running stops without waiting,
// taken off when it runs again or a day passes, and listed newest first.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { Session } from "../web/src/api.ts";
import { FINISHED_KEEP_MS, finishedRows, noteFinished, readFinished } from "../web/src/finished.ts";
import { stripReads } from "../web/src/strip-reads.ts";

test("only the latest strip read can publish, clear rows, or mark a turn finished", async () => {
  const real = globalThis.fetch;
  const kept = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => "0".repeat(64) } });
  try {
    const waiting: Array<ReturnType<typeof Promise.withResolvers<Response>>> = [];
    const signals: AbortSignal[] = [];
    globalThis.fetch = async (url, init) => {
      signals.push(init!.signal!);
      if (url === "/api/quotas") throw new TypeError("optional read failed");
      if (url === "/api/requests") return Response.json([]);
      assert.equal(url, "/api/sessions");
      const reply = Promise.withResolvers<Response>();
      waiting.push(reply);
      return reply.promise; // even a read that ignores abort must not publish
    };
    const shown: unknown[] = [];
    const reads = stripReads((value) => shown.push(value));
    for (const reject of [false, true]) {
      const a = reads.load();
      const b = reads.load();
      const [older, newer] = waiting.splice(0);
      assert.deepEqual(
        signals.splice(0).map((s) => s.aborted),
        [true, true, true, false, false, false],
      );
      const sessions = [{ key: "test:one", state: "running" }];
      newer.resolve(Response.json(sessions));
      await b;
      if (reject) older.reject(new TypeError("late failure"));
      else older.resolve(Response.json([{ key: "test:one", state: "idle" }]));
      await a;
      assert.deepEqual(shown.splice(0), [{ sessions, requests: [], quotas: null }]);
    }
    const current = reads.load();
    waiting.shift()!.reject(new TypeError("current failure"));
    await current;
    assert.deepEqual(shown.splice(0), [null]);
    const last = [reads.load(), reads.load()];
    reads.close();
    waiting[0].resolve(Response.json([]));
    waiting[1].reject(new TypeError("failure after disposal"));
    await Promise.all(last);
    assert.deepEqual(shown, []);
  } finally {
    globalThis.fetch = real;
    if (kept) Object.defineProperty(globalThis, "localStorage", kept);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
import { activityHeight } from "../web/src/activity.ts";

const session = (key: string, state: Session["state"], extra: Partial<Session> = {}) =>
  ({ key, agent: key.split(":")[0], state, updatedAt: 0, title: null, cwd: null, ...extra }) as Session;
const states = (...pairs: Array<[string, Session["state"]]>) => new Map(pairs);

test("running to idle or closed is finished; to waiting, or never seen running, is not", () => {
  const before = states(["claude:a", "running"], ["codex:b", "running"], ["claude:c", "running"], ["grok:d", "idle"]);
  const now = 1_000_000;
  const after = [
    session("claude:a", "idle"),
    session("codex:b", "closed"),
    session("claude:c", "waiting"),
    session("grok:d", "closed"),
    session("claude:new", "idle"),
  ];
  assert.deepEqual(noteFinished(before, after, {}, now), { "claude:a": now, "codex:b": now });
});

test("running again takes it off; a day passing drops it; others are kept", () => {
  const now = 10 * FINISHED_KEEP_MS;
  const kept = noteFinished(
    states(["claude:a", "idle"]),
    [session("claude:a", "running"), session("codex:b", "idle"), session("grok:c", "idle")],
    { "claude:a": now - 1000, "codex:b": now - 2000, "grok:c": now - FINISHED_KEEP_MS },
    now,
  );
  assert.deepEqual(kept, { "codex:b": now - 2000 });
});

test("rows: newest first, named like the strip's other rows, leaving out waiting, running and unknown sessions", () => {
  const sessions = [
    session("claude:a", "idle", { title: "Fix the build", cwd: "C:/code/shop" }),
    session("codex:b", "closed", { cwd: "C:/code/blog" }),
    session("claude:c", "waiting"),
    session("grok:d", "running"),
  ];
  const rows = finishedRows(sessions, { "claude:a": 100, "codex:b": 300, "claude:c": 200, "grok:d": 400, "gone:x": 500 }, ["claude:c"]);
  assert.deepEqual(rows, [
    { key: "codex:b", agent: "codex", title: "blog", folder: null, at: 300 },
    { key: "claude:a", agent: "claude", title: "Fix the build", folder: "shop", at: 100 },
  ]);
});

test("stored text: only keys with a time are kept", () => {
  assert.deepEqual(readFinished(null), {});
  assert.deepEqual(readFinished("{bad"), {});
  assert.deepEqual(readFinished("[1,2]"), {});
  assert.deepEqual(readFinished(JSON.stringify({ "claude:a": 5, "codex:b": "x", "grok:c": null })), { "claude:a": 5 });
});

test("finished rows take room like working ones", () => {
  assert.equal(activityHeight(0, false, 2), 26 + 2 * 32);
  assert.equal(activityHeight(1, true, 5), 26 + 32 + 26 + 3 * 32 + 30);
});
