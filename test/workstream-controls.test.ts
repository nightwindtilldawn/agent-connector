// The owner's controls in the Workbench (web/src/Workstreams.tsx), as far as they decide anything: what is sent and at
// which revision, what a preview confirms, and where a session is said to be shown (web/src/organization.ts,
// web/src/workspace.ts). The engine is the real one over a temporary ledger. Its checkouts, sessions and browsers are made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Board, BoardTask, SessionView, WorkstreamAction, WorkstreamsChange, WorkstreamsSnapshot } from "../src/api-types.ts";
import { BROWSER_GROUPING } from "../src/browser-grouping.ts";
import { openDb } from "../src/db.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import type { Checkout } from "../src/workstream-checkouts.ts";
import { sessionStanding, WorkstreamError, Workstreams } from "../src/workstreams.ts";
import { ApiWriteError } from "../web/src/api.ts";
import { arrange, nothingToShow, Organization, placeTarget, placeValue, insertBeside, reordered } from "../web/src/organization.ts";
import { initiativeKey } from "../src/workstream-name.ts";
import { defaultStream, workspace } from "../web/src/workspace.ts";

const P = "C:\\synthetic\\alpha";
const TREE = "C:\\synthetic\\alpha-tree";

function setup() {
  const db = openDb(":memory:");
  let now = 10_000;
  /** The checkouts that stand now, by root. */
  const standing = new Map<string, Checkout>([[TREE, { root: TREE, project: P, since: 1_000, identity: "first" }]]);
  const streams = new Workstreams(db, {
    projects: { contactProject: (folder) => (folder === P ? { id: P, kind: "git" } : null) },
    sessions: sessionStanding(db, ledgerOwners(db, [])),
    checkouts: { verify: (folder) => standing.get(folder) ?? null, inside: (folder, roots) => roots.includes(folder) },
    clock: () => ++now,
  });
  const route = (action: WorkstreamAction): WorkstreamsChange => {
    try {
      return JSON.parse(JSON.stringify(streams.apply(JSON.parse(JSON.stringify(action)))));
    } catch (error) {
      if (!(error instanceof WorkstreamError)) throw error;
      throw new ApiWriteError(error.message, error.code === "invalid" ? 400 : 409, { code: error.code, snapshot: streams.snapshot() });
    }
  };
  /** One browser window, what it sent and stored, and how its next writes are answered. */
  const browser = async (raw?: string) => {
    const stored = new Map<string, string>(raw === undefined ? [] : [[BROWSER_GROUPING, raw]]);
    const sent: WorkstreamAction[] = [];
    const net: { write?: (action: WorkstreamAction) => WorkstreamsChange } = {};
    const org = new Organization(
      { getItem: (k) => stored.get(k) ?? null, setItem: (k, v) => void stored.set(k, v) },
      {
        read: async () => JSON.parse(JSON.stringify(streams.snapshot())),
        write: async (action) => {
          sent.push(action);
          return (net.write ?? route)(action);
        },
      },
    );
    await org.refresh();
    const create = async (name: string, project: string | null = P) => (await org.change({ action: "create", project, name })).workstream as string;
    return { org, stored, sent, net, create, now: () => org.get().snapshot as WorkstreamsSnapshot };
  };
  const session = (key: string, cwd = TREE, parent: string | null = null) =>
    db
      .prepare("INSERT INTO sessions(key, agent, session_id, cwd, started_at, updated_at, parent, classified) VALUES (?, 'claude', ?, ?, 2000, 2000, ?, 1)")
      .run(key, key.slice(7), cwd, parent);
  const act = (action: string, fields: Record<string, unknown>) => streams.apply({ action, expectedRevision: streams.snapshot().revision, ...fields });
  return { db, streams, standing, route, browser, session, act, done: () => db.close() };
}
const unreachable = () => {
  throw new TypeError("Failed to fetch");
};
const named = (snapshot: WorkstreamsSnapshot) => snapshot.workstreams.map((w) => [w.name, w.state]);

test("the shared name key preserves schema 32 Unicode validation and its UTF-16 limit", () => {
  const oldKey = (name: string) =>
    name.length > 80 || !name.isWellFormed() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name)
      ? null
      : name.normalize("NFKC").trim().replace(/\s+/gu, " ").toUpperCase().toLowerCase().normalize("NFC") || null;
  for (const name of [
    "",
    "\u0000",
    "a\u0085",
    "\u2028",
    "\u2029",
    "\u200f",
    "\ud800",
    "\udfff",
    "\ud800a\udfff",
    "  straße   A ",
    "𝒜".repeat(40),
    "𝒜".repeat(40) + "a",
    "a".repeat(80),
    "a".repeat(81),
  ])
    assert.equal(initiativeKey(name), oldKey(name));
});

test("Create & Join honors Automatic, records one owner audit and checks the no-project scope", async () => {
  const s = setup();
  try {
    const b = await s.browser(),
      session = "claude:auto";
    s.session(session, P);
    for (const kind of ["unassigned", "automatic"] as const) await b.org.change({ action: "place-sessions", sessions: [session], target: { kind } });
    assert.equal(b.now().sessions.length, 0);
    const make = { action: "create-and-join", session, project: null, name: "Loose ends", replaceChoice: false } as const;
    const first = await b.org.change(make, b.now().revision);
    assert.equal(first.snapshot.workstreams[0].project, "");
    const audit = () => s.db.prepare("SELECT actor,subject FROM audit_log WHERE action='workstream-create-and-join'").all();
    assert.deepEqual(
      audit().map((r) => [r.actor, r.subject]),
      [['{"kind":"user"}', first.workstream]],
    );
    await assert.rejects(b.org.change({ ...make, name: "Loose   ENDS", replaceChoice: true }), /already uses/);
    assert.equal(audit().length, 1);
    assert.deepEqual(b.now(), first.snapshot);
  } finally {
    s.done();
  }
});

test("Create & Join commits one owner change, refuses stale, duplicate and unconfirmed replacements", async () => {
  const s = setup();
  try {
    const owner = await s.browser();
    const session = "claude:one";
    s.session(session, P);
    const make = { action: "create-and-join", project: P, session, name: "Release checks", replaceChoice: false } as const;
    const start = owner.now().revision;
    const first = await owner.org.change(make, start);
    const id = first.workstream!;
    assert.equal(first.snapshot.revision, start + 1);
    assert.equal(first.snapshot.workstreams[0].id, id);
    assert.deepEqual(
      first.snapshot.sessions.map((r) => [r.session, r.target]),
      [[session, { kind: "workstream", workstream: id }]],
    );
    await assert.rejects(owner.org.change(make, start));
    await assert.rejects(owner.org.change({ ...make, name: "Another" }));
    const confirmed = { ...make, replaceChoice: true };
    for (const name of [" RELEASE   checks ", "Ｒelease checks", "Bad\u202ename", "  "]) {
      await assert.rejects(owner.org.change({ ...confirmed, name }));
    }
    assert.deepEqual(owner.now(), first.snapshot);
    const newer = await s.browser();
    await newer.org.change({ action: "place-sessions", sessions: [session], target: { kind: "unassigned" } });
    await assert.rejects(owner.org.change({ ...confirmed, name: "Another" }, first.snapshot.revision));
    assert.deepEqual(owner.now().sessions[0].target, { kind: "unassigned" });
    const replacement = await owner.org.change({ ...confirmed, name: "Another" }, owner.now().revision);
    assert.deepEqual(replacement.snapshot.sessions[0].target, { kind: "workstream", workstream: replacement.workstream });
    await owner.org.change({ action: "rename", workstream: id, name: "Checks renamed" });
    await owner.org.change({ action: "archive", workstream: id });
    for (const name of ["release checks", "Checks Renamed"]) await assert.rejects(owner.org.change({ ...confirmed, name }), /already uses|previously used/);
    assert.equal(owner.now().workstreams.length, 2);
    assert.deepEqual(owner.now().sessions, replacement.snapshot.sessions);
  } finally {
    s.done();
  }
});

test("Create & Join rolls back after creation if placement fails and never duplicates a lost success", async () => {
  const s = setup();
  try {
    const b = await s.browser();
    const session = "claude:parent";
    s.session(session, P);
    s.session("claude:child", P, session);
    const request = { action: "create-and-join", project: P, name: "Shipping", session, replaceChoice: false } as const;
    const before = b.now();
    for (const bad of ["claude:child", "claude:missing"]) {
      await assert.rejects(b.org.change({ ...request, session: bad }));
      assert.deepEqual(s.streams.snapshot(), before);
    }
    await assert.rejects(b.org.change({ ...request, project: P + "-missing" }));
    await assert.rejects(b.org.change({ ...request, replaceChoice: true }));
    assert.deepEqual(s.streams.snapshot(), before);
    b.net.write = (action) => {
      s.route(action);
      return unreachable();
    };
    await assert.rejects(b.org.change(request, before.revision), /may or may not/);
    const committed = s.streams.snapshot();
    assert.equal(committed.workstreams.length, 1);
    assert.deepEqual(committed.sessions[0].target, { kind: "workstream", workstream: committed.workstreams[0].id });
    delete b.net.write;
    await assert.rejects(b.org.change(request, before.revision));
    assert.deepEqual(b.now(), committed);
    assert.equal(committed.revision, before.revision + 1);
  } finally {
    s.done();
  }
});

test("an empty workstream is made, named, ordered, archived and restored on one id, with or without a project", async () => {
  const s = setup();
  try {
    const b = await s.browser();
    assert.equal(nothingToShow(0, b.org.get(), false), true);
    const [one, two, three] = [await b.create("One"), await b.create("Two"), await b.create("Three")];
    const loose = await b.create("Loose", null);

    const order = [one, two, three];
    assert.deepEqual(insertBeside(order, three, one, false), [three, one, two]);
    assert.deepEqual(insertBeside(order, one, three, true), [two, three, one]);
    assert.equal(insertBeside(order, one, two, false), null);
    assert.equal(insertBeside(order, two, two, true), null);
    assert.equal(insertBeside(order, loose, two, true), null);
    assert.equal(insertBeside(order, two, loose, true), null);
    // A step passes the neighbour it is listed with, and names every active workstream of the project only.
    assert.deepEqual(
      reordered(b.now(), three, -1, () => true),
      [one, three, two],
    );
    assert.deepEqual(
      reordered(b.now(), three, -1, (id) => id !== two),
      [three, one, two],
    );
    assert.deepEqual(
      reordered(b.now(), one, 1, () => true),
      [two, one, three],
    );
    for (const [id, by] of [
      [one, -1],
      [three, 1],
      [loose, 1],
    ] as const)
      assert.equal(
        reordered(b.now(), id, by, () => true),
        null,
      );
    await b.org.change({ action: "reorder", project: P, order: reordered(b.now(), three, -1, () => true)! });
    await b.org.change({ action: "rename", workstream: two, name: "Second" });
    assert.deepEqual(named(b.now()), [
      ["Loose", "active"],
      ["One", "active"],
      ["Three", "active"],
      ["Second", "active"],
    ]);

    // Its name is taken while it is archived: it comes back on the same id, under a name the owner gives.
    await b.org.change({ action: "archive", workstream: one });
    assert.equal(
      reordered(b.now(), one, 1, () => true),
      null,
    );
    const again = await b.create("One");
    await assert.rejects(b.org.change({ action: "restore", workstream: one }), /already named "One"/);
    await b.org.change({ action: "restore", workstream: one, name: "One, earlier" });
    const back = b.now().workstreams.find((w) => w.id === one)!;
    assert.deepEqual([back.name, back.state, again === one], ["One, earlier", "active", false]);

    // A bare landing page opens the Workbench for them without a task, archived ones included, and waits to know.
    const { snapshot } = b.org.get();
    assert.equal(nothingToShow(0, { snapshot, problem: null }, false), false);
    assert.equal(nothingToShow(0, { snapshot: { ...snapshot!, workstreams: [{ ...back, state: "archived" }] }, problem: null }, false), false);
    assert.equal(nothingToShow(0, { snapshot: null, problem: null }, false), null);
    assert.equal(nothingToShow(0, { snapshot: null, problem: null }, true), true);
    assert.equal(nothingToShow(0, { snapshot: null, problem: "unavailable" }, false), true);
    assert.equal(nothingToShow(1, { snapshot: null, problem: null }, false), false);
  } finally {
    s.done();
  }
});

test("a binding is previewed without a write, confirmed once as shown, and leaves earlier matches until they are moved", async () => {
  const s = setup();
  try {
    const owner = await s.browser();
    const [a, other] = [await owner.create("Alpha"), await owner.create("Other")];
    s.session("claude:new");
    s.session("claude:chosen");
    s.act("place-sessions", { sessions: ["claude:chosen"], target: { kind: "unassigned" } });

    const b = await s.browser();
    const ask = { action: "bind", workstream: a, path: TREE } as const;
    const { revision } = b.now();
    const shown = await b.org.previewCheckout(ask);
    assert.deepEqual(
      [shown.request, shown.revision, shown.placed, shown.affected],
      [ask, revision, ["claude:new"], []],
      "a session the owner placed is left out",
    );
    assert.deepEqual([s.streams.snapshot().revision, b.stored.size], [revision, 0], "nothing is written, in the engine or in this browser");

    // Another window changes the grouping. One this window has read about isn't sent, and one it hasn't is refused.
    s.act("rename", { workstream: other, name: "Renamed" });
    await assert.rejects(b.org.confirmCheckout(shown), /changed in another window/);
    const { length } = b.sent;
    await assert.rejects(b.org.confirmCheckout(shown), /changed since this preview/);
    assert.deepEqual([b.sent.length, s.streams.snapshot().bindings], [length, []]);

    // Two clicks are one write, at the preview's own revision and with its fingerprint.
    const bind = await b.org.previewCheckout(ask);
    const [bound, second] = await Promise.allSettled([b.org.confirmCheckout(bind), b.org.confirmCheckout(bind)]);
    assert.deepEqual(bound, { status: "fulfilled", value: { changed: true, affected: [], placed: ["claude:new"] } });
    assert.equal(second.status, "rejected");
    assert.deepEqual(
      b.sent.filter((x) => "fingerprint" in x && x.expectedRevision === bind.revision),
      [{ ...ask, expectedRevision: bind.revision, fingerprint: bind.fingerprint }],
    );
    const [{ id: binding }] = b.now().bindings;

    // A rebind decides new matches. The one made before stays until a move of its own.
    const rebind = await b.org.previewCheckout({ action: "rebind", binding, workstream: other });
    assert.deepEqual([rebind.affected, rebind.placed], [["claude:new"], []]);
    assert.deepEqual(await b.org.confirmCheckout(rebind), { changed: true, affected: ["claude:new"], placed: [] });
    assert.deepEqual(
      b.now().matches.map((m) => [m.session, m.workstream]),
      [["claude:new", a]],
    );
    const unbind = await b.org.previewCheckout({ action: "unbind", binding });
    assert.deepEqual([unbind.fingerprint, unbind.affected], [null, ["claude:new"]]);
    assert.deepEqual(await b.org.confirmCheckout(unbind), { changed: true, affected: ["claude:new"], placed: [] });
    await b.org.change({ action: "place-sessions", sessions: ["claude:new"], target: { kind: "general", project: P } });
    assert.deepEqual((await b.org.previewCheckout({ action: "unbind", binding })).affected, []);
  } finally {
    s.done();
  }
});

test("a checkout replaced since its preview isn't bound, a lost answer isn't taken for a refusal, and a read-only window sends nothing", async () => {
  const s = setup();
  try {
    const b = await s.browser();
    const a = await b.create("Alpha");
    const ask = { action: "bind", workstream: a, path: TREE } as const;
    const shown = await b.org.previewCheckout(ask);
    s.standing.set(TREE, { root: TREE, project: P, since: 3_000, identity: "second" });
    await assert.rejects(b.org.confirmCheckout(shown), /isn't what the preview showed/);
    assert.deepEqual(b.now().bindings, []);

    b.net.write = unreachable;
    await assert.rejects(b.org.previewCheckout(ask), /Nothing was changed/);
    b.net.write = (action) => ({ ...s.route(action), fingerprint: undefined });
    await assert.rejects(b.org.previewCheckout(ask), /Nothing was changed/);
    b.net.write = undefined;
    const again = await b.org.previewCheckout(ask);
    b.net.write = (action) => {
      s.route(action);
      return unreachable();
    };
    await assert.rejects(b.org.confirmCheckout(again), /may or may not be saved/);
    b.net.write = undefined;
    await b.org.refresh();
    const { length } = b.sent;
    await assert.rejects(b.org.confirmCheckout(again), /changed since this preview/);
    assert.deepEqual([b.sent.length, b.now().bindings.length, b.org.get().busy], [length, 1, false]);

    // Restored after its checkout was gone, the binding stays inactive and says why.
    await b.org.change({ action: "archive", workstream: a });
    s.standing.delete(TREE);
    await b.org.change({ action: "restore", workstream: a });
    assert.deepEqual(
      b.now().bindings.map((x) => [x.state, x.reason]),
      [["inactive", "missing"]],
    );

    // A browser that has yet to choose between its own grouping and the shared one.
    const own = JSON.stringify({ tasks: {}, sessions: { "claude:x": "" } });
    const pending = await s.browser(own);
    assert.equal(arrange(pending.org.get()).pending, true);
    await assert.rejects(pending.org.previewCheckout(ask), /can't be changed now/);
    await assert.rejects(pending.org.change({ action: "archive", workstream: a }), /can't be changed now/);
    assert.deepEqual([pending.sent, [...pending.stored]], [[], [[BROWSER_GROUPING, own]]]);
  } finally {
    s.done();
  }
});

test("a session's place names what decided it, and Automatic promises only what is known here", async () => {
  const s = setup();
  try {
    const b = await s.browser();
    const a = await b.create("Alpha");
    for (const key of ["claude:matched", "claude:outside", "claude:worker", "claude:none"]) s.session(key, key === "claude:matched" ? TREE : P);
    s.session("claude:child", P, "claude:outside");
    const row = (key: string, change: Partial<SessionView> = {}) =>
      ({ key, agent: "claude", sessionId: key.slice(7), state: "idle", title: key, cwd: P, project: P, updatedAt: 1, ...change }) as SessionView;
    const rows = [
      row("claude:matched"),
      row("claude:outside"),
      row("claude:child", { parentKey: "claude:outside" }),
      row("claude:worker"),
      row("claude:none", { project: null }),
    ];
    const held = {
      ...{ id: "t", project: P, createdAt: 1, title: "t", column: "in_progress", claim: { id: "c", holder: "claude:worker", acquiredAt: 1 } },
      ...{ notes: [], offers: [], requests: [], endedClaims: [], endedOffers: [], earlierReviews: [] },
    } as unknown as BoardTask;
    const board = { tasks: [held], projects: [], designations: [] } as unknown as Board;
    const view = () => workspace(board, rows, [], b.now());
    const move = (sessions: string[], value: string) => b.org.change({ action: "place-sessions", sessions, target: placeTarget(value) });
    const general = placeValue({ kind: "general", project: P });

    const before = view();
    assert.deepEqual(
      ["claude:outside", "claude:worker", "claude:none"].map((key) => before.placementOf(key)),
      [{ source: "folder", project: P }, { source: "work", stream: defaultStream(P) }, { source: "none" }],
    );
    // With nothing bound and no earlier match, what Automatic comes to is known.
    await move(["claude:outside"], "");
    assert.deepEqual(view().placementOf("claude:outside"), { source: "choice", stream: "" });
    const folder = { source: "folder", project: P };
    assert.deepEqual(view().automaticOf("claude:outside"), { retained: undefined, unverified: false, otherwise: folder });

    await b.org.confirmCheckout(await b.org.previewCheckout({ action: "bind", workstream: a, path: TREE }));
    assert.deepEqual(view().placementOf("claude:matched"), { source: "match", stream: a });
    assert.equal(view().automaticOf("claude:outside").unverified, true, "the engine looks at its folder again");

    // Several at once, by one choice. One that isn't a top session refuses the whole move.
    await assert.rejects(move(["claude:matched", "claude:child"], a), /works for another session/);
    await move(["claude:matched", "claude:outside"], general);
    assert.deepEqual(
      view()
        .general(P)
        .map((x) => [x.key, view().placementOf(x.key).source]),
      [
        ["claude:matched", "choice"],
        ["claude:outside", "choice"],
      ],
    );
    // The earlier match is kept, and only the engine can say whether it holds.
    assert.deepEqual(view().automaticOf("claude:matched"), { retained: a, unverified: false, otherwise: folder });
    await move(["claude:matched", "claude:outside"], "auto");
    assert.deepEqual(view().placementOf("claude:matched"), { source: "match", stream: a });
    assert.deepEqual(view().placementOf("claude:outside"), folder);

    for (const choice of [{ kind: "workstream", workstream: a }, { kind: "general", project: P }, { kind: "unassigned" }] as const)
      assert.deepEqual(placeTarget(placeValue(choice)), choice);
    assert.deepEqual(placeTarget(placeValue(undefined)), { kind: "automatic" });
  } finally {
    s.done();
  }
});
