// The owner's task forms in the Workbench (web/src/taskForms.ts): what each one sends and at which revision, what it says
// the change does, and what happens to a draft when the task changed elsewhere, the engine refuses, or an answer is
// lost. The engine is the real one over a temporary ledger. Its sessions are made up.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Board, BoardTask, TaskInput, TaskPlacementSubject } from "../src/api-types.ts";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { type AgentCaller, WorkClaims } from "../src/working-claims.ts";
import { TASK_FILE_SCHEMA, TASK_LIMITS, TaskError, WorkingState } from "../src/working-state.ts";
import { ApiWriteError } from "../web/src/api.ts";
import { nothingToShow } from "../web/src/organization.ts";
import {
  applies,
  draftOf,
  effects,
  FORM_LIMITS,
  held,
  importTaskFile,
  inputFrom,
  ownerRecord,
  problem,
  standing,
  TASK_FILE,
  TaskForms,
  unfinished,
  wanted,
} from "../web/src/taskForms.ts";

const P = "C:\\synthetic\\alpha";
const OTHER = "C:\\synthetic\\beta";
const task = (id: string, extra: Partial<TaskInput> = {}): TaskInput => ({
  id,
  title: `Task ${id}`,
  objective: `Do ${id}.`,
  acceptance: [`${id} works`],
  assignee: null,
  dependencies: [],
  status: "open",
  blocker: null,
  evidence: [],
  project: P,
  ...extra,
});

function setup() {
  const db = openDb(":memory:");
  const ws = new WorkingState(db);
  let now = 1_000_000;
  const claims = new WorkClaims(db, ws, {
    access: new AgentAccess(db),
    projectOf: () => P,
    sessionNow: async (p) => ({ workspace: p.workspace }),
    clock: () => ++now,
  });
  claims.setSettings(P, { mode: "allow" });
  let requests = 0;
  const caller = (session: string, trust: "corroborated" | "routing" = "corroborated"): AgentCaller => ({
    principal: { kind: "agent-session", agent: "claude", sessionId: session, workspace: "ws", evidence: [], trust },
    integration: "claude",
    request: `r${++requests}`,
  });
  const board = () => JSON.parse(JSON.stringify(claims.board(true))) as Board;
  const find = (id: string) => board().tasks.find((t) => t.id === id) as BoardTask;
  /** As the owner's route does it (src/server.ts). */
  const route = <T>(run: () => T): T => {
    try {
      return JSON.parse(JSON.stringify(run()));
    } catch (error) {
      if (!(error instanceof TaskError)) throw error;
      throw new ApiWriteError(error.message, 409);
    }
  };
  /** One page: what it sent, and how its next answers go wrong. */
  const page = () => {
    const sent: unknown[] = [];
    const placed: Array<TaskPlacementSubject & { workstream: string; milestone: string }> = [];
    const net: { lose?: "before" | "after"; place?: () => void } = {};
    const answer = <T>(run: () => T): T => {
      const { lose } = net;
      if (lose === "before") throw new TypeError("Failed to fetch");
      const result = route(run);
      if (lose === "after") throw new TypeError("Failed to fetch");
      return result;
    };
    const forms = new TaskForms({
      add: async (file) => {
        sent.push(file);
        return answer(() => ({ added: ws.importFile(file).map((t) => t.id) }));
      },
      update: async (input, expectedRevision) => {
        sent.push({ task: input, expectedRevision });
        return answer(() => ({ task: ws.update(input, expectedRevision) }));
      },
      board: async () => board(),
      place: async (subject, to) => {
        net.place?.();
        placed.push({ ...subject, ...to });
      },
    });
    const look = () => forms.observe(board().tasks);
    look();
    const form = () => forms.get().form!;
    return { forms, sent, placed, net, look, form, why: () => held(form(), forms.get().tasks), stands: () => standing(form(), forms.get().tasks) };
  };
  /** The owner's edit in another window. */
  const elsewhere = (id: string, change: Partial<TaskInput>) => {
    const { input, revision } = ownerRecord(find(id))!;
    return ws.update({ ...input, ...change }, revision);
  };
  return { db, ws, claims, caller, find, page, elsewhere, done: () => db.close() };
}
const evidence = [{ label: "PR", ref: "#1" }];

test("the forms keep the engine's limits, and what they call missing the engine refuses too", () => {
  const { id, title, objective, assignee, blocker, evidenceLabel, evidenceRef, project } = TASK_LIMITS;
  assert.deepEqual(FORM_LIMITS, { id, title, objective, assignee, blocker, evidenceLabel, evidenceRef, project });
  assert.equal(TASK_FILE, TASK_FILE_SCHEMA);
  const s = setup();
  try {
    const whole = task("a");
    assert.equal(problem(whole), null);
    for (const change of [
      { id: "" },
      { title: "" },
      { objective: "" },
      { acceptance: [] },
      { status: "blocked" as const },
      { status: "done" as const },
      { evidence: [{ label: "PR", ref: "" }] },
    ]) {
      assert.ok(problem({ ...whole, ...change }), JSON.stringify(change));
      assert.throws(() => s.ws.create([{ ...whole, ...change }]), TaskError, JSON.stringify(change));
    }
  } finally {
    s.done();
  }
});

test("a new task is one import of one task, and a refused one keeps what was typed until the board is read again", async () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    const p = s.page();
    p.forms.openNew(P);
    assert.equal(unfinished(p.form()), false);
    await p.forms.save();
    assert.deepEqual([p.sent.length, p.why()], [0, "Give the task an ID."]);
    p.forms.change({ id: " a ", title: " New ", objective: "Line one\nLine two", acceptance: "First\n\n  Second  ", dependencies: ["a"] });
    await p.forms.save();
    assert.match(p.form().message!, /^Not saved\. Task 1: A task can't depend on itself/);
    assert.equal(p.form().draft.title, " New ");
    // Nothing more is sent before the board was read.
    await p.forms.save();
    assert.equal(p.sent.length, 1);
    p.look();
    p.forms.change({ dependencies: [] });
    await p.forms.save();
    assert.match(p.form().message!, /Task a already exists/);
    p.look();
    p.forms.change({ id: "b", dependencies: ["a"] });
    await p.forms.save();
    const made = task("b", { title: "New", objective: "Line one\nLine two", acceptance: ["First", "Second"], dependencies: ["a"] });
    assert.deepEqual(p.sent.at(-1), { schema: "tasks/1", tasks: [made] });
    assert.deepEqual([p.forms.get().form, p.forms.get().outcome], [null, { task: "b", message: "Added b." }]);
    assert.equal(s.find("b").column, "waiting");
  } finally {
    s.done();
  }
});

test("when only the placement of a new task fails, only the placement is repeated", async () => {
  const s = setup();
  try {
    const p = s.page();
    p.forms.openNew(P, "stream-1");
    p.forms.change({ id: "a", title: "A", objective: "Do it.", acceptance: "Works" });
    p.forms.choose({ milestone: "First" });
    p.net.place = () => {
      throw new Error("The shared grouping changed.");
    };
    await p.forms.save();
    assert.deepEqual([p.form().step, p.sent.length, p.placed.length], ["unplaced", 1, 0]);
    assert.match(p.form().message!, /a was added, but its place wasn't confirmed\. The shared grouping changed\./);
    // The task itself can't be changed or sent from here any more.
    p.forms.change({ title: "Other" });
    await p.forms.save();
    p.look();
    assert.deepEqual([p.form().step, p.form().draft.title, p.sent.length], ["unplaced", "A", 1]);
    p.net.place = undefined;
    p.forms.choose({ stream: "stream-2" });
    await p.forms.place();
    const { createdAt } = s.find("a");
    assert.deepEqual(p.placed, [{ project: P, id: "a", createdAt, expectedTaskRevision: 1, workstream: "stream-2", milestone: "First" }]);
    assert.equal(p.sent.length, 1);
    assert.equal(p.forms.get().form, null);

    // A workstream belongs to one project: another project asks for the place again.
    p.forms.openNew(P, "stream-1");
    p.forms.change({ project: OTHER });
    assert.equal(p.form().stream, "");
  } finally {
    s.done();
  }
});

test("an edit starts from the owner's own record: an agent's blocker is never written into it, and nothing else changes", async () => {
  const s = setup();
  try {
    // Text a form can't show exactly as it is stored: an untouched part is sent as it was.
    s.ws.create([task("z"), task("a", { objective: "One\r\nTwo", evidence, assignee: "Someone", dependencies: [] })]);
    const claim = s.claims.claim(s.caller("one"), "a") as unknown as { claim: string };
    s.claims.report(s.caller("one"), { claim: claim.claim, progress: "blocked", blocker: "Waiting for a key." });
    const shown = s.find("a");
    assert.deepEqual([shown.claim?.blocker, shown.blocker, shown.column], ["Waiting for a key.", null, "blocked"]);
    const p = s.page();
    p.forms.openFor("edit", shown);
    assert.equal(p.why(), "Nothing is changed.");
    await p.forms.save();
    assert.equal(p.sent.length, 0);
    p.forms.change({ title: "Better title" });
    await p.forms.save();
    const { schema: _s, createdAt: _c, updatedAt: _u, revision, ...stored } = s.ws.task("a")!;
    assert.deepEqual(p.sent, [{ task: stored, expectedRevision: 1 }]);
    assert.deepEqual([revision, stored.title, stored.blocker, stored.objective], [2, "Better title", null, "One\r\nTwo"]);
    assert.deepEqual([stored.evidence, stored.assignee, stored.status], [evidence, "Someone", "open"]);

    // A blocker belongs to Blocked, and Done needs evidence.
    p.look();
    p.forms.openFor("edit", s.find("z"));
    p.forms.change({ status: "blocked" });
    assert.equal(p.why(), "Say what blocks the task.");
    p.forms.change({ blocker: "A decision" });
    assert.equal(wanted(p.form()).blocker, "A decision");
    p.forms.change({ status: "done" });
    assert.deepEqual([wanted(p.form()).blocker, p.why()], [null, "Add completion evidence, or choose another status."]);
    p.forms.change({ evidence: [...evidence, { label: "", ref: "" }] });
    assert.equal(p.why(), null);
    await p.forms.save();
    assert.deepEqual([s.ws.task("z")!.status, s.ws.task("z")!.evidence], ["done", evidence]);
  } finally {
    s.done();
  }
});

test("nothing opens on a record that can't be read whole, or where the form doesn't apply", () => {
  const s = setup();
  try {
    s.ws.create([task("a", { evidence })]);
    const whole = s.find("a");
    assert.ok(ownerRecord(whole));
    const { project: _p, ...older } = whole;
    for (const part of [
      older,
      { ...whole, schema: "task/3" },
      { ...whole, acceptance: undefined },
      { ...whole, status: "paused" },
      { ...whole, evidence: [{ label: "PR", ref: "#1", by: "someone" }] },
    ]) {
      const read = part as unknown as BoardTask;
      assert.equal(ownerRecord(read), null);
      const p = s.page();
      p.forms.openFor("edit", read);
      assert.equal(p.forms.get().form, null);
    }
    assert.deepEqual(
      (["open", "in_progress", "blocked", "done", "cancelled"] as const).map((x) => [applies("edit", x), applies("cancel", x), applies("reopen", x)]),
      [
        [true, true, false],
        [true, true, false],
        [true, true, false],
        [true, false, true],
        [true, false, true],
      ],
    );
  } finally {
    s.done();
  }
});

test("cancelling ends the claim and reopening brings nothing back, as the forms say", async () => {
  const s = setup();
  try {
    s.ws.create([task("a", { evidence }), task("b", { dependencies: ["a"] })]);
    s.elsewhere("a", { status: "blocked", blocker: "A decision" });
    s.elsewhere("a", { status: "open", blocker: null });
    const { claim } = s.claims.claim(s.caller("one"), "a") as unknown as { claim: string };
    s.claims.report(s.caller("one"), { claim, proposal: { revision: 3, evidence } });
    s.elsewhere("b", { assignee: "Someone" });
    const p = s.page();
    p.forms.openFor("cancel", s.find("a"));
    const says = effects(s.find("a"), wanted(p.form()), (id) => s.ws.task(id)?.status).join(" ");
    assert.match(says, /The active claim ends\. Its waiting proposal closes without your confirmation\. The agent's session isn't stopped\./);
    assert.match(says, /1 task \(b\) will keep waiting/);
    await p.forms.save();
    assert.equal(p.forms.get().outcome?.message, "Cancelled a.");
    let now = s.find("a");
    assert.deepEqual([now.status, now.blocker, now.claim, now.proposal, now.evidence], ["cancelled", null, null, null, evidence]);
    assert.deepEqual([now.endedClaims.length, s.find("b").waitingOn], [1, ["a"]]);

    p.look();
    p.forms.openFor("cancel", now);
    assert.equal(p.forms.get().form, null, "a cancelled task has no Cancel");
    p.forms.openFor("reopen", now);
    assert.match(effects(now, wanted(p.form()), (id) => s.ws.task(id)?.status).join(" "), /It will show as Ready/);
    await p.forms.save();
    now = s.find("a");
    assert.deepEqual([now.status, now.column, now.claim, now.proposal, now.evidence], ["open", "ready", null, null, evidence]);

    // A blocked task is cancelled without its blocker, which the engine would refuse.
    s.elsewhere("b", { status: "blocked", blocker: "A decision" });
    p.look();
    p.forms.openFor("cancel", s.find("b"));
    await p.forms.save();
    assert.deepEqual([s.find("b").status, s.find("b").blocker], ["cancelled", null]);
  } finally {
    s.done();
  }
});

test("what an edit is said to do to a claim, its proposal and a request is what the engine does", async () => {
  const s = setup();
  try {
    const cases: Array<[string, Partial<TaskInput>, RegExp, boolean]> = [
      ["title", { title: "Other" }, /claim continues\. Its waiting proposal becomes stale/, true],
      ["done", { status: "done", evidence }, /claim ends as completed\./, false],
      ["moved", { project: OTHER }, /claim ends, because the task leaves its project/, false],
      ["waits", { dependencies: ["need"] }, /claim ends, because the task now waits for need/, false],
    ];
    s.ws.create([task("need"), ...cases.map(([id]) => task(id))]);
    for (const [id, change, says, stays] of cases) {
      const { claim } = s.claims.claim(s.caller(id), id) as unknown as { claim: string };
      s.claims.report(s.caller(id), { claim, proposal: { revision: 1, evidence } });
      const before = s.find(id);
      const { input } = ownerRecord(before)!;
      const said = effects(before, { ...input, ...change }, (x) => s.ws.task(x)?.status).join(" ");
      assert.match(said, says);
      assert.equal(/It will show as Waiting/.test(said), id === "waits");
      s.elsewhere(id, change);
      const after = s.find(id);
      assert.deepEqual([!!after.claim, after.proposal], [stays, null], id);
    }
    // A request made before the dependencies changed can't be approved. One that only met a new title still can.
    s.claims.setSettings(P, { mode: "ask" });
    s.ws.create([task("r1"), task("r2")]);
    const asked: Array<[string, Partial<TaskInput>, RegExp, string]> = [
      ["r1", { title: "Other" }, /1 claim request still waiting for you/, "approved"],
      ["r2", { dependencies: ["need"] }, /can't be approved any more/, "stale"],
    ];
    for (const [id, change, says, state] of asked) {
      const { request } = s.claims.claim(s.caller(id), id) as unknown as { request: string };
      const before = s.find(id);
      const next = { ...ownerRecord(before)!.input, ...change };
      assert.match(effects(before, next, (x) => s.ws.task(x)?.status).join(" "), says);
      s.elsewhere(id, change);
      assert.equal((await s.claims.decideRequest(request, true)).state, state, id);
    }
  } finally {
    s.done();
  }
});

test("a task changed elsewhere is never saved over: the draft waits, is reconciled field by field, and is saved once", async () => {
  const s = setup();
  try {
    s.ws.create([task("a", { assignee: "First" })]);
    const p = s.page();
    p.forms.openFor("edit", s.find("a"));
    p.forms.change({ title: "Mine", objective: "My objective.", acceptance: "a works\nMore" });
    s.elsewhere("a", { title: "Theirs", assignee: "Second" });
    // This page doesn't know yet: the engine refuses, and the draft stays.
    await p.forms.save();
    assert.match(p.form().message!, /^Not saved\. Task a changed since you opened it \(revision 2\)/);
    await p.forms.save();
    assert.equal(p.sent.length, 1);
    p.look();
    assert.deepEqual([p.stands(), p.why(), p.form().draft.title], ["changed", "Load the latest record first.", "Mine"]);
    await p.forms.save();
    assert.equal(p.sent.length, 1);

    p.forms.reload();
    assert.deepEqual([p.form().conflicts, p.form().taken, p.form().base?.revision], [["title"], ["assignee"], 2]);
    assert.deepEqual([p.form().draft.title, p.form().draft.assignee, p.form().draft.objective], ["Mine", "Second", "My objective."]);
    assert.match(p.why()!, /Choose what to keep/);
    await p.forms.save();
    assert.equal(p.sent.length, 1);
    // It changes once more, in another field: what the owner decided holds.
    s.elsewhere("a", { evidence });
    p.look();
    p.forms.resolve("title", "mine");
    p.forms.reload();
    assert.deepEqual([p.form().conflicts, p.form().taken], [[], ["evidence"]]);
    // The decided field itself changes again: it is asked again, and stays undecided whatever else changes.
    s.elsewhere("a", { title: "Theirs again" });
    p.look();
    p.forms.reload();
    s.elsewhere("a", { assignee: "Third" });
    p.look();
    p.forms.reload();
    assert.deepEqual(p.form().conflicts, ["title"], "a second reload doesn't decide it");
    p.forms.resolve("title", "latest");
    assert.equal(p.why(), null);
    await p.forms.save();
    const now = s.ws.task("a")!;
    assert.deepEqual([p.sent.length, now.revision], [2, 6]);
    assert.deepEqual([now.title, now.objective, now.assignee], ["Theirs again", "My objective.", "Third"]);
    assert.deepEqual([now.acceptance, now.evidence], [["a works", "More"], evidence]);
  } finally {
    s.done();
  }
});

test("a task closed elsewhere keeps that status: an edit never reopens it, and a second cancel has nothing to do", async () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b")]);
    const p = s.page();
    p.forms.openFor("edit", s.find("a"));
    p.forms.change({ status: "in_progress", title: "Mine" });
    s.elsewhere("a", { status: "cancelled" });
    p.look();
    p.forms.reload();
    assert.deepEqual([p.form().draft.status, p.form().conflicts, p.form().taken], ["cancelled", [], ["status"]]);
    await p.forms.save();
    assert.deepEqual([s.ws.task("a")!.status, s.ws.task("a")!.title], ["cancelled", "Mine"]);

    p.look();
    p.forms.openFor("cancel", s.find("b"));
    s.elsewhere("b", { status: "cancelled" });
    p.look();
    p.forms.reload();
    assert.equal(p.why(), "The task is cancelled already.");
    await p.forms.save();
    assert.equal(p.sent.length, 1);
  } finally {
    s.done();
  }
});

test("a lost answer is settled by the board, and nothing is sent again by itself", async () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    const p = s.page();
    const edit = (title: string) => {
      p.look();
      p.forms.openFor("edit", s.find("a"));
      p.forms.change({ title });
    };
    // Recorded, and the answer lost.
    edit("One");
    p.net.lose = "after";
    await p.forms.save();
    assert.deepEqual([p.form().step, unfinished(p.form())], ["unknown", true]);
    await p.forms.save();
    assert.equal(p.sent.length, 1);
    p.look();
    assert.deepEqual([p.forms.get().form, p.forms.get().outcome?.message], [null, "Saved a, now at revision 2."]);
    // Never arrived: the draft stays, and only the owner sends it again.
    edit("Two");
    p.net.lose = "before";
    await p.forms.save();
    p.look();
    assert.deepEqual([p.form().step, p.form().draft.title, p.sent.length], ["open", "Two", 2]);
    assert.match(p.form().message!, /the board doesn't show the change/);
    p.net.lose = undefined;
    await p.forms.save();
    assert.deepEqual([s.ws.task("a")!.revision, p.sent.length], [3, 3]);

    // A new task whose answer was lost goes on to its place, without being added twice.
    p.look();
    p.forms.openNew(P, "stream-1");
    p.forms.change({ id: "n", title: "N", objective: "Do it.", acceptance: "Works" });
    p.net.lose = "after";
    await p.forms.save();
    p.net.lose = undefined;
    p.look();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([p.forms.get().form, p.placed.map((x) => x.id), p.sent.length], [null, ["n"], 4]);
  } finally {
    s.done();
  }
});

test("an unfinished form is kept when its dialog closes or another is asked for, and is gone only when discarded", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b")]);
    const p = s.page();
    p.forms.openFor("edit", s.find("a"));
    p.forms.close();
    assert.equal(p.forms.get().form, null, "nothing typed, nothing kept");
    p.forms.openFor("edit", s.find("a"));
    p.forms.change({ title: "Mine" });
    p.forms.close();
    p.forms.openFor("cancel", s.find("b"));
    assert.deepEqual([p.form().kind, p.form().draft.title], ["edit", "Mine"]);
    assert.match(p.form().message!, /Save it or discard it/);
    // The task is gone, or another has its ID: nothing can be saved, and the draft can still be read.
    p.forms.observe(
      s
        .page()
        .forms.get()
        .tasks.map((t) => (t.id === "a" ? { ...t, createdAt: t.createdAt + 1 } : t)),
    );
    assert.deepEqual([p.stands(), p.why(), p.form().draft.title], ["gone", "This task can't be saved from here any more.", "Mine"]);
    p.forms.discard();
    assert.equal(p.forms.get().form, null);
    assert.equal(p.sent.length, 0);
  } finally {
    s.done();
  }
});

test("a draft untouched in a part sends that part exactly as it is stored", () => {
  const base = task("a", { acceptance: ["One", "Two"], evidence, dependencies: ["b"], status: "blocked", blocker: "Line\r\nline", project: null });
  assert.deepEqual(inputFrom(draftOf(base), base), base);
  assert.deepEqual(inputFrom({ ...draftOf(base), acceptance: "One\r\nTwo\n" }, base).acceptance, ["One", "Two"]);
});

test("a file is added all or none, and what became of it is said without guessing", async () => {
  const s = setup();
  try {
    const add = async (file: unknown) => {
      try {
        return { added: s.ws.importFile(file).map((t) => t.id) };
      } catch (error) {
        throw new ApiWriteError((error as Error).message, 409);
      }
    };
    const file = (content: unknown) => ({ text: async () => (typeof content === "string" ? content : JSON.stringify(content)) });
    assert.equal(await importTaskFile(file("{"), add), "That file isn’t JSON.");
    assert.equal(await importTaskFile(file({ schema: "tasks/1", tasks: [task("a"), task("b", { dependencies: ["a"] })] }), add), "Added 2 tasks.");
    assert.match(await importTaskFile(file({ schema: "tasks/1", tasks: [task("c"), task("a")] }), add), /^Nothing was added\. Task a already exists\./);
    assert.equal(s.ws.task("c"), null);
    const lost = async () => {
      throw new TypeError("Failed to fetch");
    };
    assert.match(await importTaskFile(file({}), lost), /may or may not be added/);
  } finally {
    s.done();
  }
});

test("an open operation alone is something to show on a bare landing page", () => {
  const read = { snapshot: null, problem: "missing" as const };
  assert.equal(nothingToShow(0, read, false, 1), false);
  assert.equal(nothingToShow(0, read, false, 0), true);
  assert.equal(nothingToShow(0, read, false, null), null, "not answered yet");
  assert.equal(nothingToShow(0, read, true, null), true);
});
