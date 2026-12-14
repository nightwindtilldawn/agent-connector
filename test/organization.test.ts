// The Workbench's side of the workstreams (web/src/organization.ts, web/src/workspace.ts): which grouping a browser
// shows and where it saves, and the import of its own. The engine here is the real one over a temporary ledger, and
// each browser is a made-up storage. Nothing reads a real browser or profile.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Board, BoardTask, SessionView, WorkstreamAction, WorkstreamImportEntry, WorkstreamsChange, WorkstreamsSnapshot } from "../src/api-types.ts";
import { BROWSER_GROUPING } from "../src/browser-grouping.ts";
import { openDb } from "../src/db.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import { WorkingState } from "../src/working-state.ts";
import { sessionStanding, WorkstreamError, Workstreams } from "../src/workstreams.ts";
import { ApiReadError, ApiWriteError } from "../web/src/api.ts";
import { arrange, confirmable, FOLLOWS_ENGINE, Organization, outdated, pageStorage } from "../web/src/organization.ts";
import { defaultStream, type Layout, placementKey, workspace } from "../web/src/workspace.ts";

const P = "C:\\work\\alpha";
const at = (name: string) => JSON.stringify([P, name]);
type Named = { project: string | null; id: string; createdAt: number };
const key = (t: Named) => placementKey(t as BoardTask);
const saved = (tasks: Array<[Named, string, string?]>, sessions: Record<string, string> = {}) =>
  JSON.stringify({ tasks: Object.fromEntries(tasks.map(([t, stream, milestone = "Tasks"]) => [key(t), { stream, milestone }])), sessions });
const boardTask = (t: Named, change: Partial<BoardTask> = {}) =>
  ({ ...t, title: t.id, column: "ready", notes: [], offers: [], requests: [], endedClaims: [], endedOffers: [], earlierReviews: [], ...change }) as BoardTask;
const board = (...tasks: BoardTask[]) => ({ tasks, projects: [], designations: [] }) as unknown as Board;
const keys = (rows: { key: string }[]) => rows.map((r) => r.key);

function setup() {
  const db = openDb(":memory:");
  let now = 1_000;
  const streams = new Workstreams(db, {
    projects: { contactProject: (folder: string) => (folder === P ? { id: P, kind: "git" as const } : null) },
    sessions: sessionStanding(db, ledgerOwners(db, [{ id: "codex", reportsOwnership: true }])),
    clock: () => ++now,
  });
  const work = new WorkingState(db);
  const act = (action: string, fields: Record<string, unknown>) => streams.apply({ action, expectedRevision: streams.snapshot().revision, ...fields });
  /** The engine's route, as the page meets it: JSON both ways, and a refusal with its code and the organization. */
  const route = (action: WorkstreamAction): WorkstreamsChange => {
    try {
      return JSON.parse(JSON.stringify(streams.apply(JSON.parse(JSON.stringify(action)))));
    } catch (error) {
      if (!(error instanceof WorkstreamError)) throw error;
      if (error.code === "invalid") throw new ApiWriteError(error.message, 400, { code: error.code });
      throw new ApiWriteError(error.message, 409, { code: error.code, snapshot: streams.snapshot() });
    }
  };
  /** One browser: its storage, what it sent, and how its connection fails now. */
  const browser = (raw: string | null = null, stored = new Map<string, string>()) => {
    if (raw !== null) stored.set(BROWSER_GROUPING, raw);
    const sent: WorkstreamAction[] = [];
    const written: string[] = [];
    const net: { read?: () => unknown; write?: (action: WorkstreamAction) => WorkstreamsChange | Promise<WorkstreamsChange>; blocked?: boolean } = {};
    const storage = {
      getItem: (k: string) => {
        if (net.blocked) throw new DOMException("Access is denied", "SecurityError");
        return stored.get(k) ?? null;
      },
      setItem: (k: string, v: string) => {
        written.push(k);
        stored.set(k, v);
      },
    };
    const org = new Organization(storage, {
      read: async () => (net.read ? net.read() : JSON.parse(JSON.stringify(streams.snapshot()))),
      write: async (action) => {
        sent.push(action);
        return (net.write ?? route)(action);
      },
    });
    return {
      org,
      stored,
      sent,
      written,
      net,
      now: () => arrange(org.get()),
      draft: () => org.get().draft!,
      imports: () => sent.filter((a) => "fingerprint" in a),
    };
  };
  const task = (id: string, project: string | null = P): Named => {
    const [made] = work.create([{ id, title: id, objective: "Do it.", acceptance: ["It works."], project }], ++now);
    return { project, id, createdAt: made.createdAt };
  };
  const session = (name: string, parent: string | null = null) =>
    db
      .prepare("INSERT INTO sessions(key, agent, session_id, updated_at, parent, classified) VALUES (?, ?, ?, 1, ?, 1)")
      .run(name, name.slice(0, name.indexOf(":")), name.slice(name.indexOf(":") + 1), parent);
  return {
    ...{ streams, act, route, browser, task, session, done: () => db.close() },
    create: (name: string) => act("create", { project: P, name }).workstream as string,
    place: (t: Named, workstream: string | null) =>
      act("place-tasks", { tasks: [{ ...t, expectedTaskRevision: work.task(t.id)!.revision }], workstream }).snapshot,
    homes: () => Object.fromEntries(streams.snapshot().tasks.map((t) => [t.task, t.workstream])),
    count: (table: string) => Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n),
  };
}
const outcomes = (entries: WorkstreamImportEntry[]) => entries.map((e) => [e.kind === "task" ? e.id : e.session, e.outcome, e.reason]);
const entry = (entries: WorkstreamImportEntry[], id: string) => entries.find((e) => (e.kind === "task" ? e.id : e.session) === id)!;
const unreachable = () => {
  throw new TypeError("Failed to fetch");
};

// ---- which grouping a browser shows, and where it saves ----

test("a browser with its own grouping keeps showing it, read-only, and sends and stores nothing until the owner chooses", async () => {
  const s = setup();
  try {
    const raw = saved([[s.task("t1"), "Alpha"]]);
    const b = s.browser(raw);
    assert.deepEqual([b.now().saves, b.now().pending], [null, false], "nothing is decided before the engine answers");
    await b.org.refresh();
    const { layout, ...shown } = b.now();
    assert.deepEqual([layout, shown.saves, shown.pending, shown.importable], [JSON.parse(raw), null, true, true]);
    assert.throws(() => b.org.saveLocal((l) => l), /can't be changed now/);
    await assert.rejects(b.org.change({ action: "create", project: P, name: "Early" }), /can't be changed now/);
    assert.deepEqual([b.sent, b.written], [[], []]);

    // The choice to use the shared grouping holds after a reload, and this browser's text stays as it was.
    b.org.chooseShared();
    assert.deepEqual([b.now().saves, b.now().importable, b.written], ["engine", true, [FOLLOWS_ENGINE]]);
    const reloaded = s.browser(null, b.stored);
    await reloaded.org.refresh();
    assert.deepEqual([reloaded.now().saves, reloaded.now().pending, b.stored.get(BROWSER_GROUPING)], ["engine", false, raw]);

    // With nothing of its own a browser follows the engine at once. An empty grouping is nothing. Nothing is stored.
    for (const none of [null, saved([])]) {
      const fresh = s.browser(none);
      await fresh.org.refresh();
      assert.deepEqual([fresh.now().saves, fresh.now().importable, fresh.written, fresh.sent], ["engine", false, [], []]);
    }
  } finally {
    s.done();
  }
});

test("only a confirmed missing route leaves a browser saving for itself; a browser that follows the engine never does again", async () => {
  const s = setup();
  try {
    const t1 = s.task("t1");
    const raw = saved([[t1, "Alpha"]]);
    const failing: Array<[string, () => unknown]> = [
      ["unavailable", unreachable],
      ["unavailable", () => Promise.reject(new DOMException("timed out", "TimeoutError"))],
      ["unavailable", () => Promise.reject(new ApiReadError("/", 500))],
      ["denied", () => Promise.reject(new ApiReadError("/", 403))],
      ["denied", () => Promise.reject(new ApiReadError("/", 401))],
      ["incompatible", () => ({ schema: "workstreams/2", revision: 1 })],
      ["missing", () => Promise.reject(new ApiReadError("/", 404))],
    ];
    for (const [problem, read] of failing) {
      const own = s.browser(raw);
      own.net.read = read;
      await own.org.refresh();
      assert.deepEqual([own.org.get().problem, own.now().saves, own.now().layout], [problem, problem === "missing" ? "browser" : null, JSON.parse(raw)]);
      assert.ok(own.now().notice);

      // After the cutover: what was last read stays shown, and after a reload nothing local is taken for it.
      const follower = s.browser(raw);
      await follower.org.refresh();
      follower.org.chooseShared();
      follower.net.read = read;
      await follower.org.refresh();
      assert.deepEqual([follower.now().saves, "schema" in follower.now().layout], [null, true], problem);
      const reloaded = s.browser(null, follower.stored);
      reloaded.net.read = read;
      await reloaded.org.refresh();
      assert.deepEqual([reloaded.now().saves, reloaded.now().layout], [null, { tasks: {}, sessions: {} }], problem);
      for (const one of [follower, reloaded]) assert.throws(() => one.org.saveLocal((l) => l), /can't be changed now/);
      assert.equal(follower.stored.get(BROWSER_GROUPING), raw);
      // A browser that had nothing of its own followed the engine it saw, too.
      const fresh = s.browser();
      await fresh.org.refresh();
      fresh.net.read = read;
      await fresh.org.refresh();
      assert.equal(fresh.now().saves, null, problem);
      // It recovers by itself.
      follower.net.read = undefined;
      await follower.org.refresh();
      assert.deepEqual([follower.now().saves, follower.now().notice], ["engine", null]);
    }

    // With an older engine the browser works as it did, unless that would lose what it can't read.
    const older = s.browser(raw);
    older.net.read = failing.at(-1)![1];
    await older.org.refresh();
    older.org.saveLocal((l: Layout) => ({ ...l, sessions: { "claude:one": "" } }));
    assert.deepEqual(JSON.parse(older.stored.get(BROWSER_GROUPING)!), { ...JSON.parse(raw), sessions: { "claude:one": "" } });
    const twice = raw.replace('"sessions":{}', '"sessions":{"claude:one":"","claude:one":""}');
    for (const broken of ["{", "[]", '{"tasks":{"x":1},"sessions":{}}', twice]) {
      const b = s.browser(broken);
      b.net.read = older.net.read;
      await b.org.refresh();
      assert.throws(() => b.org.saveLocal((l) => l), /left as it is/);
      assert.deepEqual([b.stored.get(BROWSER_GROUPING), b.written], [broken, []]);
    }
  } finally {
    s.done();
  }
});

// ---- the import ----

test("an import is previewed on request, applied once, and recorded; every decision needs a new preview, and the source stays", async () => {
  const s = setup();
  try {
    const [t1, t2, t3] = [s.task("t1"), s.task("t2"), s.task("t3")];
    const same = s.create("Same");
    s.place(t3, same);
    s.session("claude:one");
    const gone = { project: P, id: "gone", createdAt: 1 };
    const raw = saved(
      [
        [t1, "Alpha", "First"],
        [t2, "Same"],
        [t3, "Alpha"],
        [gone, "Alpha"],
      ],
      { "claude:one": at("Only sessions"), junk: "" },
    );
    const b = s.browser(raw);
    await b.org.refresh();
    await b.org.preview();
    assert.deepEqual([b.draft().step, b.sent.length, "preview" in b.sent[0], b.written], ["ready", 1, true, []]);
    assert.deepEqual(outcomes(b.draft().view!.entries), [
      ["gone", "unavailable", "unknown-task"],
      ["t1", "placed", null],
      ["t2", "skipped", "group"],
      ["t3", "kept", "engine-choice"],
      ["claude:one", "placed", null],
    ]);
    assert.deepEqual(b.draft().view!.problems, [{ kind: "session", key: "junk", reason: "key" }]);

    // A decision takes the confirmation away until a new preview shows what it does.
    b.org.decideGroup({ project: P, name: "Same" }, { use: "workstream", workstream: same });
    assert.deepEqual([b.draft().step, b.draft().confirm], ["changed", null]);
    await b.org.apply();
    assert.equal(b.imports().length, 0);
    b.org.decideEntry(entry(b.draft().view!.entries, "t3"), "replace");
    b.org.decideEntry(entry(b.draft().view!.entries, "claude:one"), "keep");
    await b.org.preview();
    assert.deepEqual(outcomes(b.draft().view!.entries).slice(2), [
      ["t2", "placed", null],
      ["t3", "placed", "engine-choice"],
      ["claude:one", "skipped", "owner"],
    ]);
    // Another target for a group asks again what is to be replaced in it.
    b.org.decideGroup({ project: P, name: "Alpha" }, { use: "create", as: "Same" });
    await b.org.preview();
    assert.deepEqual([b.draft().step, b.draft().confirm], ["changed", null]);
    assert.match(b.draft().message!, /already named "Same"/);
    b.org.decideGroup({ project: P, name: "Alpha" }, { use: "create", as: " " });
    const before = b.sent.length;
    await b.org.preview();
    assert.match(b.draft().message!, /Type a name/);
    assert.equal(b.sent.length, before);
    b.org.decideGroup({ project: P, name: "Alpha" }, { use: "create", as: "Alpha, here" });
    await b.org.preview();
    assert.equal(entry(b.draft().view!.entries, "t3").outcome, "kept");

    // Two clicks are one import.
    await Promise.all([b.org.apply(), b.org.apply()]);
    await b.org.apply();
    assert.deepEqual([b.imports().length, b.draft().step, s.count("workstream_imports"), s.count("workstreams")], [1, "done", 1, 2]);
    const alpha = s.streams.snapshot().workstreams.find((w) => w.name === "Alpha, here")!.id;
    assert.deepEqual(s.homes(), { t1: alpha, t2: same, t3: same });
    assert.deepEqual([b.now().saves, b.now().pending, b.org.get().snapshot!.revision], ["engine", false, s.streams.snapshot().revision]);
    assert.deepEqual([b.stored.get(BROWSER_GROUPING), b.written], [raw, [FOLLOWS_ENGINE]]);
    b.org.close();
    assert.equal(b.org.get().draft, null);

    // Imported again: everything is where it is, and nothing is made twice.
    await b.org.preview();
    assert.ok(b.draft().view!.groups.every((g) => g.outcome !== "created" || g.name === "Only sessions"));
    assert.deepEqual([entry(b.draft().view!.entries, "t1").outcome, entry(b.draft().view!.entries, "t2").outcome], ["same", "same"]);
  } finally {
    s.done();
  }
});

test("a grouping that can't be read is explained here and never sent, and is no empty one", async () => {
  const s = setup();
  try {
    for (const [raw, said] of [
      ["{", /can't be read/],
      ["", /can't be read/],
      [" ".repeat(1_000_001), /too large/],
    ] as const) {
      const b = s.browser(raw);
      await b.org.refresh();
      assert.deepEqual([b.now().pending, b.now().importable], [true, true]);
      await b.org.preview();
      assert.match(b.draft().message!, said);
      assert.deepEqual([b.draft().view, b.sent, b.written, b.stored.get(BROWSER_GROUPING)], [null, [], [], raw]);
    }
  } finally {
    s.done();
  }
});

test("a lost answer is asked for again with the same request, and is never taken for a refusal or applied twice", async () => {
  const s = setup();
  try {
    const raw = saved([[s.task("t1"), "Alpha"]]);
    const b = s.browser(raw);
    await b.org.refresh();
    await b.org.preview();
    const lost: Array<(action: WorkstreamAction) => WorkstreamsChange> = [
      // Recorded, and the answer lost on its way. Then several failures that say nothing about it.
      (action) => {
        s.route(action);
        return unreachable();
      },
      unreachable,
      () => ({}) as WorkstreamsChange,
      () => {
        throw new ApiWriteError("busy", 503);
      },
      () => {
        throw new ApiWriteError("sign in first", 401);
      },
      () => {
        throw new ApiWriteError("not found", 404);
      },
    ];
    for (const [i, write] of lost.entries()) {
      b.net.write = write;
      await (i ? b.org.retry() : b.org.apply());
      assert.deepEqual([b.draft().step, b.now().pending], ["unknown", true]);
      // Nothing else can be done with it meanwhile, and closing it doesn't forget it.
      b.org.close();
      b.org.decideGroup({ project: P, name: "Alpha" }, { use: "skip" });
      await b.org.preview();
      await b.org.apply();
      assert.equal(b.imports().length, i + 1);
    }
    b.net.write = undefined;
    // The owner renamed the workstream in another window, and this browser's text changed, before the answer came.
    const [made] = s.streams.snapshot().workstreams;
    s.act("rename", { workstream: made.id, name: "Renamed" });
    b.stored.set(BROWSER_GROUPING, saved([]));
    await b.org.retry();
    assert.deepEqual([b.draft().step, b.draft().view!.groups[0].workstream, s.count("workstreams"), s.count("workstream_imports")], ["done", made.id, 1, 1]);
    assert.match(b.draft().message!, /changed since/);
    assert.equal(new Set(b.imports().map((a) => JSON.stringify(a))).size, 1, "every request is the same one");
    assert.equal(b.now().saves, "engine");

    // Lost before it arrived, and the organization moved on: the repeat is refused, so nothing was imported.
    const c = s.browser(saved([[s.task("t2"), "Beta"]]));
    await c.org.refresh();
    await c.org.preview();
    c.net.write = unreachable;
    await c.org.apply();
    s.create("Meanwhile");
    c.net.write = undefined;
    await c.org.retry();
    assert.deepEqual([c.draft().step, c.draft().confirm, c.now().pending, s.count("workstream_imports")], ["changed", null, true, 1]);
    assert.match(c.draft().message!, /^Nothing was imported/);
  } finally {
    s.done();
  }
});

test("a preview of what changed since, here or in another window, isn't imported, and a replacement is confirmed again", async () => {
  const s = setup();
  try {
    const [t1, t2] = [s.task("t1"), s.task("t2")];
    const [one, two] = [s.create("One"), s.create("Two")];
    s.place(t1, one);
    const b = s.browser(saved([[t1, "Alpha"]]));
    await b.org.refresh();
    await b.org.preview();
    // Another window of this browser saves: noticed by its storage event, and without one just as well.
    const more = saved([
      [t1, "Alpha"],
      [t2, "Alpha"],
    ]);
    b.stored.set(BROWSER_GROUPING, more);
    assert.equal(outdated(b.org.get()), null);
    await b.org.apply();
    assert.deepEqual([b.imports().length, b.draft().step], [0, "changed"]);
    assert.match(outdated(b.org.get())!, /grouping changed/);
    await b.org.preview();
    assert.deepEqual([b.draft().step, b.draft().view!.entries.length, outdated(b.org.get())], ["ready", 2, null]);

    // The owner confirms a replacement of One. The task then goes to Two in another window: that one wasn't confirmed.
    b.org.decideEntry(entry(b.draft().view!.entries, "t1"), "replace");
    await b.org.preview();
    assert.equal(entry(b.draft().view!.entries, "t1").outcome, "placed");
    s.place(t1, two);
    await b.org.apply();
    assert.deepEqual([b.draft().step, s.homes().t1, s.count("workstream_imports")], ["changed", two, 0]);
    await b.org.preview();
    assert.deepEqual([entry(b.draft().view!.entries, "t1").outcome, b.draft().step], ["kept", "ready"]);
    assert.match(b.draft().message!, /choose again what to replace/);
    // The same when the change is only found by the preview itself.
    b.org.decideEntry(entry(b.draft().view!.entries, "t1"), "replace");
    s.place(t1, one);
    await b.org.preview();
    assert.deepEqual([entry(b.draft().view!.entries, "t1").outcome, b.draft().step], ["kept", "ready"]);

    // An answer that arrives after the dialog was closed opens nothing.
    const late = b.org.preview();
    b.org.close();
    await late;
    assert.equal(b.org.get().draft, null);
  } finally {
    s.done();
  }
});

test("two browsers that disagree: the first import stands, the second's conflicts keep it, and neither text changes", async () => {
  const s = setup();
  try {
    const [t1, t2] = [s.task("t1"), s.task("t2")];
    s.session("claude:one");
    const texts = [
      saved([[t1, "Alpha"]], { "claude:one": "" }),
      saved(
        [
          [t1, "Beta"],
          [t2, "Alpha"],
        ],
        { "claude:one": at("Beta") },
      ),
    ];
    const [a, b] = texts.map((raw) => s.browser(raw));
    for (const one of [a, b]) {
      await one.org.refresh();
      await one.org.preview();
    }
    await a.org.apply();
    await b.org.apply();
    assert.deepEqual([a.draft().step, b.draft().step], ["done", "changed"]);
    await b.org.preview();
    await b.org.apply();
    assert.deepEqual(outcomes(b.draft().view!.entries), [
      ["t1", "kept", "engine-choice"],
      ["t2", "placed", null],
      ["claude:one", "kept", "engine-choice"],
    ]);
    assert.deepEqual([s.count("workstreams"), new Set(Object.values(s.homes())).size], [1, 1]);
    assert.deepEqual(
      [a, b].map((one) => one.stored.get(BROWSER_GROUPING)),
      texts,
    );
    await a.org.refresh();
    assert.deepEqual(a.now().layout, b.now().layout);
  } finally {
    s.done();
  }
});

// ---- changes after the cutover ----

test("saved groupings go to the ledger by id: a taken name is never matched, a stale or unanswered change is said, and none is stored locally", async () => {
  const s = setup();
  try {
    const t1 = s.task("t1");
    s.session("claude:one");
    const [taken, old] = [s.create("Taken"), s.create("Old")];
    s.act("archive", { workstream: old });
    const b = s.browser();
    await b.org.refresh();
    const subject = { ...t1, expectedTaskRevision: 1 };
    const to = (workstream: string | null, create = "", milestone = "") => b.org.placeTask(subject, { workstream, create, milestone });
    await assert.rejects(to(null, "Taken"), /exists already/);
    await assert.rejects(to(null, "Old"), /archived workstream/);
    assert.deepEqual(b.sent, []);
    const made = await to(null, "Editorial", "Writing");
    assert.deepEqual(
      b.org.get().snapshot!.tasks.map((t) => [t.task, t.workstream, t.milestone]),
      [["t1", made, "Writing"]],
    );
    // A browser that changed the shared grouping follows it after a reload too.
    assert.deepEqual([...b.stored.keys()], [FOLLOWS_ENGINE]);

    s.place(t1, taken);
    await assert.rejects(to(made), /changed in another window/);
    assert.deepEqual([s.homes().t1, b.org.get().snapshot!.tasks[0].workstream], [taken, taken], "the newer one stands, and is shown");
    assert.equal(await to(null), null);
    assert.deepEqual(s.homes(), {});
    // Held to an earlier revision, it isn't placed at the one shown now, and no workstream is made for it.
    const earlierRevision = b.org.get().snapshot!.revision - 1;
    for (const create of ["", "Late"])
      await assert.rejects(
        b.org.placeTask(subject, { workstream: create ? null : taken, create, milestone: "" }, earlierRevision),
        /changed in another window/,
      );
    assert.deepEqual([s.homes(), s.streams.snapshot().workstreams.some((w) => w.name === "Late")], [{}, false]);
    await assert.rejects(b.org.placeTask({ ...subject, expectedTaskRevision: 2 }, { workstream: taken, create: "", milestone: "" }), /edited or replaced/);

    await b.org.change({ action: "place-sessions", sessions: ["claude:one"], target: { kind: "workstream", workstream: taken } });
    assert.deepEqual(b.org.get().snapshot!.sessions[0].target, { kind: "workstream", workstream: taken });
    b.net.write = unreachable;
    await assert.rejects(b.org.change({ action: "place-sessions", sessions: ["claude:one"], target: { kind: "unassigned" } }), /may or may not be saved/);
    assert.equal(b.org.get().busy, false);
    assert.equal(b.stored.has(BROWSER_GROUPING), false);

    // A read that began before a write doesn't bring the older grouping back.
    b.net.write = undefined;
    const earlier: WorkstreamsSnapshot = s.streams.snapshot();
    let answer: (value: unknown) => void = () => {};
    b.net.read = () =>
      new Promise((resolve) => {
        answer = resolve;
      });
    const slow = b.org.refresh();
    const named = await b.org.change({ action: "create", project: P, name: "Newest" });
    answer(earlier);
    await slow;
    assert.ok(b.org.get().snapshot!.workstreams.some((w) => w.id === named.workstream));
  } finally {
    s.done();
  }
});

test("a task isn't moved into its new workstream over a change that another window made, and this one read, before the answer came", async () => {
  const s = setup();
  try {
    const t1 = s.task("t1");
    const other = s.create("Other");
    const b = s.browser();
    await b.org.refresh();
    const subject = { ...t1, expectedTaskRevision: 1 };
    const meanwhile = async (act: () => unknown, name: string) => {
      // The create is made, and its answer held back while the other window acts and this one reads the result.
      b.net.write = async (action) => {
        const answer = s.route(action);
        b.net.write = undefined;
        act();
        await b.org.refresh();
        assert.equal(b.org.get().snapshot!.revision, answer.snapshot.revision + 1);
        return answer;
      };
      return b.org.placeTask(subject, { workstream: null, create: name, milestone: "" });
    };
    await assert.rejects(
      meanwhile(() => s.place(t1, other), "Mine"),
      /“Mine” was made, but .*changed in another window/,
    );
    assert.deepEqual([s.homes().t1, b.org.get().snapshot!.tasks[0].workstream], [other, other], "the other window's placement stands, and is shown");
    const [create, place] = b.sent;
    assert.equal(place.expectedRevision, create.expectedRevision + 1, "the move names the revision the create left");
    assert.ok(b.org.get().snapshot!.workstreams.some((w) => w.name === "Mine"));

    // Any other change refuses it as well. Nothing is sent a second time on its own.
    await assert.rejects(
      meanwhile(() => s.act("rename", { workstream: other, name: "Renamed" }), "Again"),
      /“Again” was made, but/,
    );
    assert.deepEqual([s.homes().t1, b.sent.length, b.org.get().busy], [other, 4, false]);
    // An answer lost on the second step is said to be unknown, not refused.
    b.net.write = (action) => (action.action === "create" ? s.route(action) : unreachable());
    await assert.rejects(b.org.placeTask(subject, { workstream: null, create: "Third", milestone: "" }), /“Third” was made, but .*may or may not be saved/);
  } finally {
    s.done();
  }
});

// ---- storage that can't be read, late answers, and answers that can't be read ----

test("an import isn't previewed or confirmed while this browser's text can't be read, and a lost answer is still asked for", async () => {
  const s = setup();
  try {
    const raw = saved([[s.task("t1"), "Alpha"]]);
    const b = s.browser(raw);
    await b.org.refresh();
    b.net.blocked = true;
    await b.org.preview();
    assert.match(b.draft().message!, /storage can't be read now.*Nothing was sent/);
    assert.deepEqual([b.sent, b.draft().confirm], [[], null]);
    b.net.blocked = false;
    await b.org.preview();
    assert.equal(b.draft().step, "ready");

    // Between the preview and its confirmation.
    b.net.blocked = true;
    await b.org.apply();
    assert.match(b.draft().message!, /storage can't be read now.*Nothing was imported/);
    assert.deepEqual([b.draft().step, b.draft().confirm, b.imports().length], ["changed", null, 0]);
    assert.ok(outdated(b.org.get()));
    assert.deepEqual([b.org.get().follows, b.now().saves, b.now().pending, b.now().layout], [false, null, true, JSON.parse(raw)]);
    await b.org.refresh();
    assert.equal(b.org.get().follows, false);

    // Readable again, it goes on. Then the answer is lost, and the storage fails: the same request settles it.
    b.net.blocked = false;
    await b.org.preview();
    b.net.write = (action) => {
      s.route(action);
      return unreachable();
    };
    await b.org.apply();
    b.net.write = undefined;
    b.net.blocked = true;
    await b.org.retry();
    assert.deepEqual([b.draft().step, b.now().saves, s.count("workstream_imports")], ["done", "engine", 1]);
    const [sent, again] = b.imports();
    assert.deepEqual(again, sent);
    assert.equal(b.stored.get(BROWSER_GROUPING), raw);
  } finally {
    s.done();
  }
});

test("storage that can't be read is never taken for an empty grouping, or saved over, and the page still works", async () => {
  const s = setup();
  try {
    const raw = saved([[s.task("t1"), "Alpha"]]);
    // A window that never could read its storage knows nothing of what is there.
    const hidden = new Organization(
      { getItem: unreachable, setItem: unreachable },
      { read: async () => s.streams.snapshot(), write: async (action) => s.route(action) },
    );
    await hidden.refresh();
    const shown = arrange(hidden.get());
    assert.deepEqual([shown.saves, shown.pending, "schema" in shown.layout, hidden.get().follows], [null, true, true, false]);
    assert.match(shown.notice!, /storage can't be read now/);
    await assert.rejects(hidden.change({ action: "create", project: P, name: "Early" }), /can't be changed now/);
    // The owner can still use the shared grouping, for as long as the page is open.
    hidden.chooseShared();
    assert.equal(arrange(hidden.get()).saves, "engine");
    assert.match(arrange(hidden.get()).notice!, /ask again after a reload/);
    await hidden.change({ action: "create", project: P, name: "Shared" });

    // An older engine: what can't be read isn't written over, and saving works again once it can be.
    const b = s.browser(raw);
    b.net.read = () => Promise.reject(new ApiReadError("/", 404));
    await b.org.refresh();
    assert.equal(b.now().saves, "browser");
    b.net.blocked = true;
    assert.throws(() => b.org.saveLocal((l) => l), /storage can't be read now.*Nothing was saved/);
    assert.deepEqual([b.now().saves, b.written, b.stored.get(BROWSER_GROUPING)], [null, [], raw]);
    b.net.blocked = false;
    await b.org.refresh();
    b.org.saveLocal((l) => ({ ...l, sessions: { "claude:one": "" } }));
    assert.deepEqual(JSON.parse(b.stored.get(BROWSER_GROUPING)!), { ...JSON.parse(raw), sessions: { "claude:one": "" } });
  } finally {
    s.done();
  }
});

test("a browser that refuses even to name its storage doesn't stop the page", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    get() {
      throw new DOMException("Access is denied", "SecurityError");
    },
  });
  try {
    const org = new Organization(pageStorage, { read: unreachable, write: unreachable });
    assert.deepEqual([org.get().unread, org.get().raw, arrange(org.get()).saves], [true, null, null]);
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("a preview that was closed answers nothing to the one opened after it", async () => {
  const s = setup();
  try {
    const [t1, t2] = [s.task("t1"), s.task("t2")];
    const b = s.browser(saved([[t1, "Alpha"]]));
    await b.org.refresh();
    const held: Array<() => void> = [];
    b.net.write = (action) =>
      new Promise<WorkstreamsChange>((resolve, reject) => {
        held.push(() => {
          try {
            resolve(s.route(action));
          } catch (error) {
            reject(error);
          }
        });
      });
    const first = b.org.preview();
    b.org.close();
    b.stored.set(BROWSER_GROUPING, saved([[t2, "Beta"]]));
    const second = b.org.preview();
    held[0]();
    await first;
    assert.deepEqual([b.draft().step, b.draft().view], ["reading", null]);
    held[1]();
    await second;
    assert.deepEqual([b.draft().step, outcomes(b.draft().view!.entries)], ["ready", [["t2", "placed", null]]]);

    // A closed one that is refused as stale isn't asked again either.
    b.org.close();
    const third = b.org.preview();
    b.org.close();
    const fourth = b.org.preview();
    s.create("Meanwhile");
    held[2]();
    await third;
    assert.deepEqual([b.sent.length, b.draft().step], [4, "reading"]);
    b.net.write = undefined;
    held[3]();
    await fourth;
    assert.equal(b.draft().step, "ready");
  } finally {
    s.done();
  }
});

test("a replacement confirmed on an earlier text isn't carried to another one by a preview that failed between", async () => {
  const s = setup();
  try {
    const [t1, t2] = [s.task("t1"), s.task("t2")];
    s.place(t1, s.create("One"));
    const b = s.browser(saved([[t1, "Alpha"]]));
    await b.org.refresh();
    await b.org.preview();
    b.org.decideEntry(entry(b.draft().view!.entries, "t1"), "replace");
    b.org.decideGroup({ project: P, name: "Other" }, { use: "create", as: " " });
    const later = [
      [t1, "Beta"],
      [t2, "Other"],
    ] as Array<[Named, string]>;
    b.stored.set(BROWSER_GROUPING, saved(later));
    await b.org.preview();
    assert.match(b.draft().message!, /Type a name/);
    b.org.decideGroup({ project: P, name: "Other" }, null);
    await b.org.preview();
    assert.deepEqual([b.draft().step, entry(b.draft().view!.entries, "t1").outcome], ["ready", "kept"]);
    assert.match(b.draft().message!, /choose again what to replace/);
  } finally {
    s.done();
  }
});

test("a source that was absent, changed or unreadable ends what was confirmed to be replaced, even when the same one is back", async () => {
  const losses = ["unreadable", "absent", "malformed", "another"] as const;
  for (const lost of losses)
    for (const look of ["preview", "sync", "apply"] as const)
      for (const back of ["Alpha", "Beta"]) {
        const what = [lost, look, back].join(", ");
        const s = setup();
        try {
          const t1 = s.task("t1");
          const [one, two] = [s.create("One"), s.create("Two")];
          s.place(t1, one);
          const b = s.browser(saved([[t1, "Alpha"]]));
          await b.org.refresh();
          await b.org.preview();
          b.org.decideEntry(entry(b.draft().view!.entries, "t1"), "replace");
          await b.org.preview();
          assert.deepEqual([entry(b.draft().view!.entries, "t1").outcome, confirmable(b.org.get())], ["placed", true], what);

          if (lost === "unreadable") b.net.blocked = true;
          else if (lost === "absent") b.stored.delete(BROWSER_GROUPING);
          else b.stored.set(BROWSER_GROUPING, lost === "malformed" ? "{" : saved([[t1, "Gamma"]]));
          // Seen as a preview is asked for, by a storage event or a read of the engine, or as Import is pressed.
          await b.org[look]();
          if (lost === "another" && look === "preview") assert.equal(entry(b.draft().view!.entries, "t1").outcome, "kept", what);
          else assert.deepEqual([b.draft().step, b.draft().confirm], ["changed", null], what);
          assert.deepEqual(b.draft().decisions.tasks, [], what);

          // It is back, the same or with another target. With another, the task was moved in another window too.
          b.net.blocked = false;
          b.stored.set(BROWSER_GROUPING, saved([[t1, back]]));
          if (back === "Beta") s.place(t1, two);
          const held = back === "Beta" ? two : one;
          b.org.sync();
          await b.org.apply();
          assert.deepEqual([confirmable(b.org.get()), b.imports().length, s.homes().t1], [false, 0, held], what);
          await b.org.preview();
          assert.deepEqual([b.draft().step, entry(b.draft().view!.entries, "t1").outcome], ["ready", "kept"], what);
          if (lost !== "another" || look !== "preview") assert.match(b.draft().message!, /choose again what to replace/, what);

          // Chosen again on what is shown now, it is replaced.
          b.org.decideEntry(entry(b.draft().view!.entries, "t1"), "replace");
          await b.org.preview();
          assert.deepEqual([b.draft().message, confirmable(b.org.get())], [null, true], what);
          await b.org.apply();
          const made = s.streams.snapshot().workstreams.find((w) => w.name === back)!.id;
          assert.deepEqual([b.draft().step, s.homes().t1], ["done", made], what);
        } finally {
          s.done();
        }
      }
});

test("a replacement doesn't outlast a source lost while a request runs or a choice made meanwhile, nor another placement at the same revision", async () => {
  const s = setup();
  try {
    const t1 = s.task("t1");
    s.place(t1, s.create("One"));
    const b = s.browser(saved([[t1, "Alpha"]]));
    const replace = () => b.org.decideEntry(entry(b.draft().view!.entries, "t1"), "replace");
    const flicker = () => {
      b.net.blocked = true;
      b.org.sync();
      b.net.blocked = false;
      b.org.sync();
    };
    const asksAgain = (what: string) => {
      assert.deepEqual([b.draft().step, entry(b.draft().view!.entries, "t1").outcome, b.draft().decisions.tasks], ["ready", "kept", []], what);
      assert.match(b.draft().message!, /choose again what to replace/, what);
    };
    const confirmed = async (what: string) => {
      replace();
      await b.org.preview();
      assert.deepEqual([entry(b.draft().view!.entries, "t1").outcome, confirmable(b.org.get())], ["placed", true], what);
    };
    await b.org.refresh();
    await b.org.preview();

    // Unreadable for a moment while the preview is made.
    replace();
    b.net.write = (action) => {
      b.net.write = undefined;
      flicker();
      return s.route(action);
    };
    await b.org.preview();
    asksAgain("during a preview");

    // Chosen while the source can't be read.
    b.net.blocked = true;
    b.org.sync();
    replace();
    b.net.blocked = false;
    await b.org.preview();
    asksAgain("chosen while unreadable");

    // Unreadable for a moment while an import runs that the engine then refuses.
    await confirmed("before a refusal");
    b.net.write = () => {
      flicker();
      throw new ApiWriteError("Preview it again.", 409, { code: "preview-changed" });
    };
    await b.org.apply();
    b.net.write = undefined;
    assert.deepEqual([b.draft().step, b.draft().decisions.tasks], ["changed", []]);
    await b.org.preview();
    asksAgain("during a refused import");

    // A preview that only failed says nothing else is there: the choice holds for exactly what was shown.
    await confirmed("before a failure");
    b.net.write = unreachable;
    await b.org.preview();
    assert.deepEqual([b.draft().step, b.draft().confirm], ["changed", null]);
    b.net.write = undefined;
    await b.org.preview();
    assert.deepEqual([entry(b.draft().view!.entries, "t1").outcome, confirmable(b.org.get())], ["placed", true]);
    // After another failure the engine, at the same revision, finds the task edited.
    b.net.write = unreachable;
    await b.org.preview();
    const { revision } = b.draft();
    b.net.write = (action) => {
      const answer = s.route(action);
      const found = entry(answer.import!.entries, "t1");
      if (found.kind === "task") found.preview!.taskRevision = 99;
      return answer;
    };
    await b.org.preview();
    asksAgain("another placement");
    assert.deepEqual([b.draft().revision, b.imports().length, s.count("workstream_imports")], [revision, 1, 0]);
  } finally {
    s.done();
  }
});

test("a ready import can't be confirmed while the shared grouping can't be read, and one already sent is still asked about", async () => {
  const failing: Array<[string, () => unknown]> = [
    ["denied", () => Promise.reject(new ApiReadError("/", 403))],
    ["incompatible", () => ({ schema: "workstreams/2", revision: 1 })],
    ["unavailable", unreachable],
    ["missing", () => Promise.reject(new ApiReadError("/", 404))],
  ];
  for (const [problem, read] of failing) {
    const s = setup();
    try {
      const b = s.browser(saved([[s.task("t1"), "Alpha"]]));
      await b.org.refresh();
      await b.org.preview();
      assert.equal(confirmable(b.org.get()), true);
      const fail = async () => {
        b.net.read = read;
        await b.org.refresh();
        assert.equal(b.org.get().problem, problem);
      };

      // The button and the click agree. Once it can be read again, unchanged, the same preview can be imported.
      await fail();
      assert.deepEqual([confirmable(b.org.get()), b.draft().step], [false, "ready"], problem);
      assert.match(outdated(b.org.get())!, /Nothing can be imported until it can be read\. Choose Update preview to try again/);
      b.net.read = undefined;
      await b.org.refresh();
      assert.deepEqual([confirmable(b.org.get()), outdated(b.org.get())], [true, null], problem);

      await fail();
      await b.org.apply();
      assert.deepEqual([b.draft().step, b.draft().confirm, b.imports().length, s.count("workstream_imports")], ["changed", null, 0, 0], problem);
      // Update preview reads the shared grouping again first. Nothing is sent while that fails, or once it is closed.
      const sent = b.sent.length;
      await b.org.preview();
      assert.deepEqual([b.draft().step, b.draft().message, b.sent.length], ["changed", outdated(b.org.get()), sent], problem);
      b.net.read = undefined;
      const closed = b.org.preview();
      b.org.close();
      await closed;
      assert.deepEqual([b.org.get().draft, b.sent.length], [null, sent], problem);
      await b.org.preview();
      await fail();
      b.net.read = undefined;
      await b.org.preview();
      assert.equal(confirmable(b.org.get()), true, problem);

      // Sent, and its answer lost: the exact request is repeated, whatever can be read by then.
      b.net.write = (action) => {
        s.route(action);
        return unreachable();
      };
      await b.org.apply();
      b.net.write = undefined;
      await fail();
      assert.deepEqual([b.draft().step, confirmable(b.org.get()), outdated(b.org.get())], ["unknown", false, null], problem);
      await b.org.retry();
      const [first, again, ...more] = b.imports();
      assert.deepEqual([b.draft().step, again, more, s.count("workstream_imports")], ["done", first, [], 1], problem);
    } finally {
      s.done();
    }
  }
});

test("an engine answer with a row the page can't read is refused whole, and leaves what was last read", async () => {
  const s = setup();
  try {
    const t1 = s.task("t1");
    s.session("claude:one");
    const one = s.create("One");
    s.place(t1, one);
    s.act("place-sessions", { sessions: ["claude:one"], target: { kind: "workstream", workstream: one } });
    const good: WorkstreamsSnapshot = JSON.parse(JSON.stringify(s.streams.snapshot()));
    const match = { session: "claude:one", binding: "b", generation: 1, workstream: one, project: P, at: 1, applies: true };
    const bad: Array<[string, unknown]> = [
      ["no answer", null],
      ["no list", { ...good, tasks: undefined }],
      ["an empty row", { ...good, workstreams: [null] }],
      ["a workstream without a name", { ...good, workstreams: [{ ...good.workstreams[0], name: undefined }] }],
      ["an unknown state", { ...good, workstreams: [{ ...good.workstreams[0], state: "gone" }] }],
      ["a task's project", { ...good, tasks: [{ ...good.tasks[0], project: 1 }] }],
      ["a task in a workstream that isn't listed", { ...good, tasks: [{ ...good.tasks[0], workstream: "none" }] }],
      ["a choice without a target", { ...good, sessions: [{ ...good.sessions[0], target: null }] }],
      ["a target of another kind", { ...good, sessions: [{ ...good.sessions[0], target: { kind: "elsewhere" } }] }],
      ["a general target without a project", { ...good, sessions: [{ ...good.sessions[0], target: { kind: "general" } }] }],
      ["an empty match", { ...good, matches: [null] }],
      ["a match in a workstream that isn't listed", { ...good, matches: [{ ...match, workstream: "none" }] }],
      ["no bindings", { ...good, bindings: undefined }],
      ["a binding in an unknown state", { ...good, bindings: [{ id: "b", root: P, state: "gone", reason: null, workstream: one }] }],
      ["a suggestion without a project", { ...good, suggestions: [{ root: P }] }],
    ];
    const b = s.browser();
    b.net.read = () => ({ ...good, matches: [match] });
    await b.org.refresh();
    assert.equal(b.now().saves, "engine");
    const { snapshot } = b.org.get();
    for (const [what, answer] of bad) {
      b.net.read = () => answer;
      await b.org.refresh();
      assert.deepEqual([b.org.get().problem, b.now().saves], ["incompatible", null], what);
      assert.equal(b.org.get().snapshot, snapshot, what);
    }
    b.net.read = undefined;
    await b.org.refresh();
    b.net.write = (action) => ({ ...s.route(action), snapshot: bad[2][1] as WorkstreamsSnapshot });
    await assert.rejects(b.org.change({ action: "create", project: P, name: "Two" }), /may or may not be saved/);

    // The import's own answers: a preview isn't shown, and a confirmation stays unknown until it can be read.
    const c = s.browser(saved([[s.task("t2"), "Alpha"]]));
    await c.org.refresh();
    const broken =
      (change: (view: any) => void) =>
      (action: WorkstreamAction): WorkstreamsChange => {
        const answer = s.route(action);
        change(answer.import);
        return answer;
      };
    const breaks: Array<(view: any) => void> = [
      (v) => Object.assign(v, { groups: undefined }),
      (v) => v.entries.push(null),
      (v) => Object.assign(v.entries[0], { group: null }),
      (v) => Object.assign(v.entries[0], { preview: null }),
      (v) => Object.assign(v.groups[0].preview, { as: {} }),
      (v) => Object.assign(v, { problems: [{}] }),
    ];
    for (const change of breaks) {
      c.net.write = broken(change);
      await c.org.preview();
      assert.deepEqual([c.draft().step, c.draft().view, c.draft().confirm], ["changed", null, null], String(change));
      assert.match(c.draft().message!, /Nothing was imported/);
    }
    c.net.write = undefined;
    await c.org.preview();
    c.net.write = broken((v) => Object.assign(v, { entries: undefined }));
    await c.org.apply();
    assert.equal(c.draft().step, "unknown");
    c.net.write = undefined;
    await c.org.retry();
    assert.deepEqual([c.draft().step, s.count("workstream_imports")], ["done", 1]);
  } finally {
    s.done();
  }
});

// ---- what is drawn ----

test("the shared grouping is drawn by id: renamed, empty, session-only and archived workstreams, and a default plan apart from its namesake", () => {
  const s = setup();
  try {
    const [t1, t2, t3] = [s.task("t1"), s.task("t2"), s.task("t3")];
    for (const name of ["claude:only", "claude:kept", "claude:general", "claude:out", "claude:worker", "claude:hidden"]) s.session(name);
    s.session("claude:child", "claude:only");
    const [first, namesake, empty, people, old] = ["First", "Task plan", "Empty", "People", "Old"].map((name) => s.create(name));
    s.place(t1, first);
    s.place(t2, old);
    s.act("rename", { workstream: first, name: "Renamed" });
    const choose = (session: string, target: Record<string, unknown>) => s.act("place-sessions", { sessions: [session], target });
    choose("claude:only", { kind: "workstream", workstream: people });
    choose("claude:hidden", { kind: "workstream", workstream: people });
    choose("claude:kept", { kind: "workstream", workstream: old });
    choose("claude:general", { kind: "general", project: P });
    choose("claude:out", { kind: "unassigned" });
    const snapshot = s.act("archive", { workstream: old }).snapshot;
    const match = (session: string, applies = true) => ({ session, binding: "b", generation: 1, workstream: empty, project: P, at: 1, applies });
    const layout: WorkstreamsSnapshot = { ...snapshot, matches: [match("claude:worker"), match("claude:out", false)] };
    const row = (name: string, change: Partial<SessionView> = {}) =>
      ({ key: name, agent: "claude", sessionId: name.slice(7), state: "idle", title: name, cwd: P, project: P, updatedAt: 1, ...change }) as SessionView;
    const sessions = [
      row("claude:only"),
      row("claude:child", { parentKey: "claude:only" }),
      row("claude:kept"),
      row("claude:general"),
      row("claude:out"),
      row("claude:worker"),
      row("claude:hidden"),
      row("claude:loose"),
    ];
    const held = boardTask(t3, { claim: { id: "c", holder: "claude:worker", acquiredAt: 1 } as BoardTask["claim"] });
    const tasks = board(boardTask(t1), boardTask(t2, { requests: [{ id: "r" }] as BoardTask["requests"] }), held);
    const v = workspace(tasks, sessions, [], layout, { "claude:hidden": { hidden: true } });

    const fallback = defaultStream(P);
    assert.deepEqual(
      v.streams.map((x) => [x.id, x.name, x.archived]),
      [
        [first, "Renamed", false],
        [namesake, "Task plan", false],
        [empty, "Empty", false],
        [people, "People", false],
        [fallback, "Task plan · Not placed", false],
        [old, "Old", true],
      ],
    );
    assert.deepEqual(
      v.tasks.map((t) => [t.id, t.stream, t.milestone]),
      [
        ["t1", first, "Tasks"],
        ["t2", old, "Tasks"],
        ["t3", fallback, "Tasks"],
      ],
    );
    // The archived workstream keeps its task, with its waiting decision, and its session.
    assert.equal(v.scope(old)[0].requests.length, 1);
    assert.deepEqual(keys(v.members(old)), ["claude:kept"]);
    // The session archived on this device stays out of sight, and the child follows its parent.
    assert.deepEqual([keys(v.members(people)), keys(v.archived)], [["claude:only"], ["claude:hidden"]]);
    assert.equal(v.displayStream(v.sessions[1]), people);
    // A verified match comes before the session's current claim, and after the owner's choice.
    assert.deepEqual([keys(v.members(empty)), keys(v.members(fallback))], [["claude:worker"], []]);
    assert.deepEqual([keys(v.general(P)), keys(v.unassigned)], [["claude:general", "claude:loose"], ["claude:out"]]);
    const again = workspace(tasks, sessions, [], { ...layout, matches: [] });
    assert.equal(again.displayStream(again.sessions[5]), fallback);

    // A project known only by an archived workstream is listed, with a plan that can be opened.
    const elsewhere = { ...layout.workstreams.find((w) => w.id === old)!, id: "w", project: "C:\\work\\left" };
    const alone = workspace(board(), [], [], { ...layout, workstreams: [elsewhere], tasks: [], sessions: [], matches: [] });
    assert.deepEqual([alone.projects.map((p) => p.id), alone.streams.map((x) => x.archived)], [["C:\\work\\left"], [false, true]]);
  } finally {
    s.done();
  }
});
