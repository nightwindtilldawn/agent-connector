import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { workbenchIntegrations } from "../src/messaging/integrations/index.ts";
import { museHistory, museIntegration } from "../src/messaging/integrations/muse.ts";
import { musePeer } from "./fixtures/muse-peer.ts";

// A fixture directory stands in for the host's data folder. No test reads a
// real profile, and the reader has no default location.
function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "muse-history-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "home"),
    workspace = join(base, "project"),
    elsewhere = join(base, "elsewhere");
  for (const dir of [join(root, "sessions"), workspace, elsewhere, join(base, "other-project")]) mkdirSync(dir, { recursive: true });
  const peer = musePeer();
  peer.scenario.home = root;
  let n = 0;
  const stored = (id: string, extra: object = {}) => {
    const path = join(root, "sessions", id + ".jsonl");
    writeFileSync(path, "");
    const at = new Date(Date.UTC(2026, 0, 1, 0, 0, n++)).toISOString();
    return {
      sessionId: id,
      workspaceRoot: workspace,
      path,
      modelId: "muse-test-1",
      providerId: null,
      activeTurnId: null,
      forkedFrom: null,
      status: "unloaded",
      turnCount: 1,
      createdAt: at,
      updatedAt: at,
      name: "Session " + id,
      firstUserPrompt: "private first prompt",
      ...extra,
    };
  };
  let changes = 0;
  const open = (options: object = {}) =>
    museHistory({ root, workspace, input: peer.input, output: peer.output, changed: () => changes++, timeoutMs: 2000, ...options });
  return { base, root, workspace, elsewhere, peer, stored, open, changes: () => changes };
}

test("history lists only top-level sessions of the selected workspace whose log is inside the injected root", async (t) => {
  const f = fixture(t);
  const outside = join(f.elsewhere, "outside.jsonl");
  writeFileSync(outside, "");
  f.peer.scenario.sessions = [
    f.stored("first"),
    f.stored("other-workspace", { workspaceRoot: join(f.base, "other-project") }),
    f.stored("missing-workspace", { workspaceRoot: null }),
    f.stored("outside-root", { path: outside }),
    f.stored("no-log", { path: "" }),
    f.stored("missing-log", { path: join(f.root, "sessions", "absent.jsonl") }),
    f.stored("child", { parentSessionId: "first" }),
    f.stored("subagent", { kind: "subagent" }),
    { ...f.stored("placeholder"), sessionId: "bad:id" },
    { ...f.stored("numeric"), sessionId: 7 },
    "not an object",
    f.stored("second", { name: undefined, title: "  Derived title  ", modelId: null, kind: "root" }),
    f.stored("first", { name: "Duplicate" }),
  ];
  const history = await f.open();
  t.after(history.close);
  assert.deepEqual(f.peer.methods, ["initialize", "initialized", "session/list"]);
  assert.deepEqual(f.peer.calls[2].params, { workspaceRoot: f.workspace, limit: 50 });
  const rows = history.list(10);
  assert.deepEqual(
    rows.map((r) => [r.key, r.title, r.model]),
    [
      ["muse:second", "Derived title", null],
      ["muse:first", "Session first", "muse-test-1"],
    ],
  );
  for (const row of rows) {
    assert.equal(row.agent, "muse");
    assert.equal(row.cwd, f.workspace);
    assert.equal(row.state, "closed");
    assert.equal(row.reachable, false);
    assert.equal(row.tokens.total, 0);
    assert.ok(row.startedAt && row.updatedAt);
  }
  assert.doesNotMatch(JSON.stringify(rows), /private first prompt/);
  assert.deepEqual(
    history.list(10, "first").map((r) => r.sessionId),
    ["first"],
  );
  assert.deepEqual(history.list(1).length, 1);
  assert.deepEqual(history.list(0), []);
  assert.deepEqual(history.list(10, "child"), []);
  assert.equal(history.conversation("child", 10), null);
  assert.equal(history.conversation("outside-root", 10), null);
  assert.equal(f.changes(), 1);
});

test("history pages with the host cursor, stops at its bound and drops sessions that disappear", async (t) => {
  const f = fixture(t);
  f.peer.scenario.sessions = Array.from({ length: 230 }, (_, i) => f.stored("s" + i));
  const history = await f.open();
  t.after(history.close);
  const lists = f.peer.calls.filter((c) => c.method === "session/list");
  assert.deepEqual(
    lists.map((c) => c.params.cursor),
    [undefined, "50", "100", "150"],
  );
  assert.equal(history.list(1000).length, 200);
  assert.equal(history.list(1)[0].sessionId, "s199");
  f.peer.scenario.sessions = [f.stored("only")];
  await history.refresh();
  assert.deepEqual(
    history.list(10).map((r) => r.sessionId),
    ["only"],
  );
  assert.equal(history.conversation("s1", 10), null);
});

test("a conversation shows committed owner and agent text from one bounded read and nothing else", async (t) => {
  const f = fixture(t);
  f.peer.scenario.sessions = [f.stored("one"), f.stored("two"), f.stored("three")];
  f.peer.scenario.items = {
    one: [
      { itemId: "u1", kind: "userMessage", text: "question" },
      { itemId: "r1", kind: "reasoning", text: "hidden reasoning" },
      { itemId: "t1", kind: "shell", command: "hidden command", text: "hidden output" },
      { itemId: "a1", kind: "agentMessage", text: "x".repeat(40000) },
      { itemId: "a2", kind: "agentMessage", text: "" },
      { itemId: 5, kind: "agentMessage", text: "no id" },
      "junk",
      { itemId: "a3", kind: "agentMessage", text: "answer" },
    ],
    two: "not a list",
  };
  const history = await f.open();
  t.after(history.close);
  assert.deepEqual(history.conversation("one", 10), []);
  assert.deepEqual(history.conversation("one", 10), []);
  await setImmediate();
  const reads = () => f.peer.calls.filter((c) => c.method === "session/read");
  assert.deepEqual(
    reads().map((c) => c.params),
    [{ sessionId: "one", excludeItems: false }],
  );
  const items = history.conversation("one", 10)!;
  assert.deepEqual(
    items.map((i) => [i.id, i.role, i.text?.length]),
    [
      ["u1", "user", 8],
      ["a1", "assistant", 32000],
      ["a3", "assistant", 6],
    ],
  );
  assert.doesNotMatch(JSON.stringify(items), /hidden/);
  assert.deepEqual(
    history.conversation("one", 1)!.map((i) => i.id),
    ["a3"],
  );
  // A malformed or refused read leaves an empty view and is not repeated.
  history.conversation("two", 10);
  f.peer.scenario.refuse = "session/read";
  history.conversation("three", 10);
  await setImmediate();
  f.peer.scenario.refuse = undefined;
  assert.deepEqual(history.conversation("two", 10), []);
  assert.deepEqual(history.conversation("three", 10), []);
  await setImmediate();
  assert.equal(reads().length, 3);
  assert.ok(f.changes() >= 3);
  // The cache outlives the connection as display only. Nothing new is requested.
  history.close();
  assert.equal(history.conversation("one", 10)!.length, 3);
  await assert.rejects(history.refresh(), /closed/);
  assert.equal(history.list(10).length, 3);
});

test("a read for another session than the one requested is discarded", async (t) => {
  const f = fixture(t);
  f.peer.scenario.sessions = [f.stored("one")];
  f.peer.scenario.items = { one: [{ itemId: "a", kind: "agentMessage", text: "foreign" }] };
  const history = await f.open();
  t.after(history.close);
  f.peer.scenario.sessions = [f.stored("substitute")];
  history.conversation("one", 10);
  await setImmediate();
  assert.deepEqual(history.conversation("one", 10), []);
});

test("the reader refuses a missing root, another profile, an unidentified host and any host request", async (t) => {
  const f = fixture(t);
  f.peer.scenario.sessions = [f.stored("one")];
  await assert.rejects(f.open({ root: join(f.base, "absent") }), /canonical root/);
  await assert.rejects(f.open({ root: f.root + "\\" }), /canonical root/);
  await assert.rejects(f.open({ root: "relative" }), /canonical root/);
  await assert.rejects(f.open({ workspace: join(f.base, "absent") }), /canonical root/);
  assert.deepEqual(f.peer.methods, []);

  f.peer.scenario.home = f.elsewhere;
  await assert.rejects(f.open(), /different profile/);
  assert.deepEqual(f.peer.methods, ["initialize", "initialized"]);

  for (const fingerprint of [undefined, "sha256:short", 5]) {
    const other = fixture(t);
    other.peer.scenario.fingerprint = fingerprint;
    await assert.rejects(other.open(), /did not identify its schema/);
    assert.deepEqual(other.peer.methods, ["initialize"]);
  }

  const asking = fixture(t);
  asking.peer.scenario.sessions = [asking.stored("one")];
  const history = await asking.open();
  asking.peer.request("approval/request", { approvalId: "a" });
  await setImmediate();
  assert.equal(asking.peer.answers[0].error.code, -32601);
  await assert.rejects(history.refresh(), /closed/);

  for (const page of [{ sessions: "none", nextCursor: null }, { sessions: [] }, { sessions: [], nextCursor: 5 }]) {
    const bad = fixture(t);
    bad.peer.scenario.onMethod = (method) => {
      if (method === "session/list") bad.peer.scenario.stall = "session/list";
    };
    const opening = bad.open();
    await setImmediate();
    bad.peer.send({ id: bad.peer.calls.find((c) => c.method === "session/list")!.id, result: page });
    await assert.rejects(opening, /invalid session page/);
  }

  const abort = new AbortController();
  const stalled = fixture(t);
  stalled.peer.scenario.stall = "initialize";
  const opening = stalled.open({ signal: abort.signal });
  await setImmediate();
  abort.abort();
  await assert.rejects(opening, /closed/);
});

test("the history integration is display only, and the engine registers nothing without a source", async (t) => {
  const f = fixture(t);
  f.peer.scenario.sessions = [f.stored("one")];
  const history = await f.open();
  t.after(history.close);
  const db = openDb(":memory:");
  t.after(() => db.close());
  assert.equal(workbenchIntegrations(db).get("muse"), undefined);
  assert.equal(
    workbenchIntegrations(db)
      .all()
      .some((i) => i.billing?.provider === "muse" || /muse/i.test(i.id + (i.name ?? ""))),
    false,
  );
  const integrations = workbenchIntegrations(db, {}, { muse: history });
  const route = integrations.get("muse")!;
  for (const key of ["identity", "sessions", "delivery", "replies", "interrupt", "tools", "projectTrust"] as const) assert.equal(route[key], undefined);
  assert.equal(route.workbench?.desktopOnly, true);
  assert.equal(route.workbench?.nativeStart, undefined);
  const [row] = route.workbench!.list!(5);
  assert.equal(row.key, "muse:one");
  assert.equal(route.workbench!.footer!(row)?.kind, "readonly");
  assert.deepEqual(route.workbench!.conversation!("one", 5), []);
  assert.equal(route.workbench!.conversation!("unknown", 5), null);
  // History declares no queue, so no owner choice can open a billed route through it.
  const billing = new Billing(db);
  const all = integrations.all();
  const view = billing.view(all);
  const provider = view.providers.find((p) => p.id === "muse")!;
  assert.equal(provider.providerManaged, false);
  assert.deepEqual([provider.strict, provider.monitored], [[], []]);
  assert.match(provider.notes.join(" "), /cannot be verified/);
  assert.match(
    billing.change(
      { kind: "user" },
      {
        provider: "muse",
        revision: view.revision,
        rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
        acceptProviderBilling: true,
      },
      all,
    )!,
    /supported provider override/,
  );
  assert.equal(billing.providerReady("muse", route.billing), false);
  const empty = museIntegration();
  assert.deepEqual(empty.workbench!.list!(5), []);
  assert.equal(empty.workbench!.conversation!("one", 5), null);
});

const answer = (text: string) => [{ itemId: "a", kind: "agentMessage", text }];
const shown = (history: { conversation(id: string, limit: number): { text?: string }[] | null }, id = "one") =>
  history.conversation(id, 10)?.map((i) => i.text);

test("a read whose session is not the listed top-level session of this workspace and root shows nothing", async (t) => {
  for (const what of ["another workspace", "a log outside the root", "another log inside the root", "a child session", "a subagent"]) {
    const f = fixture(t);
    const listed = f.stored("one");
    f.peer.scenario.sessions = [listed];
    f.peer.scenario.items = { one: answer("foreign text") };
    const history = await f.open();
    t.after(history.close);
    const outside = join(f.elsewhere, "one.jsonl");
    const moved = join(f.root, "sessions", "moved.jsonl");
    for (const path of [outside, moved]) writeFileSync(path, "");
    // The host answers the read with the same id and a different identity.
    f.peer.scenario.sessions = [
      {
        ...listed,
        ...(what === "another workspace" && { workspaceRoot: join(f.base, "other-project") }),
        ...(what === "a log outside the root" && { path: outside }),
        ...(what === "another log inside the root" && { path: moved }),
        ...(what === "a child session" && { parentSessionId: "parent" }),
        ...(what === "a subagent" && { kind: "subagent" }),
      },
    ];
    assert.deepEqual(shown(history), [], what);
    await setImmediate();
    assert.deepEqual(shown(history), [], what);
    assert.doesNotMatch(JSON.stringify(history.conversation("one", 10)), /foreign/, what);
  }
});

test("a refresh drops cached text when the listed identity of a session changes", async (t) => {
  const f = fixture(t);
  const listed = f.stored("one");
  f.peer.scenario.sessions = [listed, f.stored("two")];
  f.peer.scenario.items = { one: answer("first log"), two: answer("unchanged") };
  const history = await f.open();
  t.after(history.close);
  shown(history, "one");
  shown(history, "two");
  await setImmediate();
  assert.deepEqual(shown(history, "one"), ["first log"]);
  assert.deepEqual(shown(history, "two"), ["unchanged"]);
  const moved = join(f.root, "sessions", "moved.jsonl");
  writeFileSync(moved, "");
  f.peer.scenario.sessions = [{ ...listed, path: moved }, f.peer.scenario.sessions[1]];
  f.peer.scenario.items = { one: answer("second log"), two: answer("never read again") };
  await history.refresh();
  // The same id now names another log. Its old text is gone and is read again.
  assert.deepEqual(shown(history, "one"), []);
  assert.deepEqual(shown(history, "two"), ["unchanged"]);
  await setImmediate();
  assert.deepEqual(shown(history, "one"), ["second log"]);
  assert.equal(f.peer.calls.filter((c) => c.method === "session/read").length, 3);
});

test("a read that completes after a refresh replaced the listing is rejected", async (t) => {
  const f = fixture(t);
  f.peer.scenario.sessions = [f.stored("one")];
  const history = await f.open();
  t.after(history.close);
  f.peer.scenario.stall = "session/read";
  assert.deepEqual(shown(history), []);
  await setImmediate();
  const read = f.peer.calls.at(-1)!;
  assert.equal(read.method, "session/read");
  f.peer.scenario.stall = undefined;
  await history.refresh();
  f.peer.send({ id: read.id, result: { session: f.peer.scenario.sessions[0], items: answer("late text") } });
  await setImmediate();
  f.peer.scenario.items = { one: answer("current text") };
  assert.deepEqual(shown(history), []);
  await setImmediate();
  assert.deepEqual(shown(history), ["current text"]);
});

for (const packed of [true, false]) {
  const how = packed ? "in one write" : "one frame at a time";
  const emit = async (peer: ReturnType<typeof musePeer>, frames: (() => void)[]) => {
    if (packed)
      peer.pack(() => {
        for (const frame of frames) frame();
      });
    else
      for (const frame of frames) {
        frame();
        await setImmediate();
      }
    await setImmediate();
  };

  test("a list that follows a host request is never shown, and one that precedes it is, " + how, async (t) => {
    for (const requestFirst of [true, false]) {
      const f = fixture(t);
      f.peer.scenario.sessions = [f.stored("one")];
      const history = await f.open();
      t.after(history.close);
      f.peer.scenario.stall = "session/list";
      const refreshing = history.refresh().then(
        () => "listed",
        () => "rejected",
      );
      await setImmediate();
      const list = f.peer.calls.at(-1)!;
      assert.equal(list.method, "session/list");
      const result = () => f.peer.send({ id: list.id, result: { sessions: [f.stored("two")], nextCursor: null } });
      const request = () => f.peer.request("approval/request", { approvalId: "a" });
      await emit(f.peer, requestFirst ? [request, result] : [result, request]);
      assert.equal(await refreshing, requestFirst ? "rejected" : "listed");
      assert.deepEqual(
        history.list(10).map((row) => row.sessionId),
        [requestFirst ? "one" : "two"],
      );
      await assert.rejects(history.refresh(), /closed/);
    }
  });

  test("text that follows a host request is never shown, " + how, async (t) => {
    const f = fixture(t);
    f.peer.scenario.sessions = [f.stored("one")];
    const history = await f.open();
    t.after(history.close);
    f.peer.scenario.stall = "session/read";
    assert.deepEqual(shown(history), []);
    await setImmediate();
    const read = f.peer.calls.at(-1)!;
    assert.equal(read.method, "session/read");
    await emit(f.peer, [
      () => f.peer.request("approval/request", { approvalId: "a" }),
      () => f.peer.send({ id: read.id, result: { session: f.peer.scenario.sessions[0], items: answer("text after a request") } }),
    ]);
    assert.deepEqual(shown(history), []);
  });
}
