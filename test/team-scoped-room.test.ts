// Scope changes are conditional on the server's snapshot. No real sessions or project data.
import assert from "node:assert/strict";
import { test } from "node:test";
import { composeTeam, runsFor } from "../web/src/team-compose.ts";
import type { TeamAnswers, TeamTarget } from "../web/src/team-contract.ts";
import { againAs, feed, NO_FILTER, outgoingAs, recipient, roster, sendAgain, sendOn, sentStep } from "../web/src/team-room.ts";
import { leaderChange, pressOn, startLeaders, streamRows } from "../web/src/team-view.ts";
import { expectedRuns, modeEffects, openRunOf } from "../web/src/project-settings.ts";
import { threadIndex, threadMessage } from "../web/src/team-thread.ts";

const project = "C:/example/store";
const context = { project, sessions: [], placed: new Map(), requests: [], agentName: (id: string) => id };
const grant = (scope: string | null) => ({
  id: `d-${scope}`,
  project,
  session: `test:${scope}`,
  scope,
  actions: [{ action: "propose" }, { action: "offer" }],
  role: "lead",
  label: "Leader",
  state: "live",
  createdAt: 1,
  endedAt: null,
});
const streams = ["a", "b", "c"];
const targets: TeamTarget[] = [null, ...streams].map((scope, i) => ({
  project,
  scope,
  designation: grant(scope).id,
  session: grant(scope).session,
  run: scope && "r-" + scope,
  epoch: 100 + i,
}));
function fixture(scope: string | null): TeamAnswers {
  return {
    scope,
    board: {
      projects: [{ project, mode: "ask", team: "ask" }],
      roles: [{ id: "lead", label: "Leader", actions: ["propose", "offer"] }],
      designations: [grant(null)],
      roleScopes: { grants: streams.map(grant), ended: [], tasks: [] },
      tasks: [],
    },
    runs: {
      execution: { mode: "workstreams", revision: 1, targets: structuredClone(targets) },
      pausedAll: { paused: false, at: 0 },
      runs: streams.map((id, i) => ({
        id: "r-" + id,
        project,
        state: i === 1 ? "paused" : "running",
        goal: "goal-" + id,
        startedAt: 10,
        endedAt: null,
        pausedAt: i === 1 ? 20 : null,
        tasks: [],
        leader: grant(id).id,
        leaderSession: grant(id).session,
        leaderScope: id,
        leaderLacks: [],
        leaders: [{ designation: grant(id).id, session: grant(id).session, from: 10, until: null }],
        turnsUsed: i,
        turnLimit: [12, 20, 32][i],
        latestPlan: { revision: 1, state: "proposed" },
      })),
    },
    plans: null,
    workstreams: streams.map((id) => ({ id, name: "stream-" + id, state: "active", purpose: "" })),
    wakes: null,
    projectWakes: [],
    messaging: true,
    updates: null,
    candidates: [],
    unlisted: [],
    talks: Object.fromEntries(
      streams.map((id) => [grant(id).session, { items: [{ id: "m-" + id, role: "assistant", at: 25, text: "message-" + id }], cut: false }]),
    ),
  } as unknown as TeamAnswers;
}

test("All is never an address. Each workstream has its own immutable run, leader, plan, goal, feed and budget", () => {
  const initial = fixture(null);
  const all = composeTeam(initial, context);
  assert.deepEqual(
    all.streams?.map(({ run }) => [run?.state, run?.latestPlan?.revision, run && run.turnLimit - run.turnsUsed]),
    [
      ["running", 1, 12],
      ["paused", 1, 19],
      ["running", 1, 30],
    ],
  );
  assert.equal(all.run, null);
  assert.equal(recipient(all).session, null);
  assert.equal(leaderChange(all, "test:z")?.label, null);
  assert.deepEqual(startLeaders(all).leaders, []);
  assert.equal(roster(all).sessions.filter((s) => s.leader).length, 4);
  for (const [i, scope] of streams.entries()) {
    const answers = fixture(scope);
    const data = composeTeam(answers, context);
    assert.equal(data.run?.id, "r-" + scope);
    assert.equal(data.leader?.session, "test:" + scope);
    assert.deepEqual(recipient(data).leading, targets[i + 1]);
    assert.deepEqual(data.earlier, []);
    assert.deepEqual(
      data.history?.map((r) => r.id),
      ["r-" + scope],
    );
    assert.deepEqual(
      startLeaders(data).leaders.map((l) => l.designation),
      ["d-" + scope],
    );
    const transcript = feed(data, { ...NO_FILTER, stream: scope }).flatMap((item) => (item.kind === "owner" || item.kind === "said" ? [item.text] : []));
    assert.deepEqual(transcript, ["goal-" + scope, "message-" + scope]);
    assert.deepEqual(leaderChange(data, "test:z"), {
      label: "Review leader change",
      action: { to: "preview-leader", request: { kind: "grant", scope, project, role: "lead", session: "test:z", epoch: 101 + i } },
    });
  }
  const rolledBack = fixture(null);
  rolledBack.runs.execution = { mode: "single", revision: 2, targets: [] };
  for (const run of rolledBack.runs.runs) run.state = "ended";
  const previous = composeTeam(rolledBack, context);
  assert.equal(previous.history?.length, 3, "Keep the stopped runs available to settle worker requests");
  assert.equal(previous.streams, undefined);
  const open = openRunOf(initial.runs);
  assert.deepEqual(expectedRuns(open), ["r-a", "r-b", "r-c"]);
  for (const scope of streams) assert.match(modeEffects(initial.board, project, "off", open).join(" "), new RegExp("goal-" + scope));
});

test("a workstream's goal that the coordinator wrote is the coordinator's in the conversation, by the run's own record", () => {
  const coordinator = "test:coordinator";
  const act = {
    seq: 1,
    revision: 1,
    kind: "start-run",
    session: coordinator,
    detail: { run: "r-b", workstream: "b" },
    reason: "It keeps the work moving.",
    at: 10,
  };
  const written = (acts: object[]) => {
    const answers = fixture("b");
    // The run's record says whose words its goal is. The coordinator's own record, while listed, says which session.
    for (const run of answers.runs.runs) Object.assign(run, { goalBy: run.id === "r-b" ? "delegated" : "owner" });
    Object.assign(answers, { coordination: { project, coordinator: null, authority: null, acts, escalations: [] } });
    const data = composeTeam(answers, context);
    return { goal: data.conversation.find((e) => e.kind === "owner"), items: feed(data, { ...NO_FILTER, stream: "b" }) };
  };
  const named = written([act]);
  assert.deepEqual(named.goal, { kind: "owner", id: "goal", at: 10, text: "goal-b", delegated: { session: coordinator } });
  assert.deepEqual(
    named.items.filter((i) => i.kind === "owner" || i.kind === "note").map((i) => [i.kind, i.text, i.kind === "note" && i.goal]),
    [["note", "goal-b", { by: coordinator }]],
    "it is no message of the owner's",
  );
  // Once that record is no longer listed the goal is still the coordinator's, unnamed: never the owner's again.
  assert.deepEqual(written([]).goal, { kind: "owner", id: "goal", at: 10, text: "goal-b", delegated: { session: null } });
  assert.deepEqual(written([{ ...act, detail: { run: "r-a" } }]).goal, { kind: "owner", id: "goal", at: 10, text: "goal-b", delegated: { session: null } });
  // An earlier run of the workstream keeps its author too: the coordinator's goal then, the owner's now, each as it was.
  const earlier = fixture("b");
  const [, now] = earlier.runs.runs;
  earlier.runs.runs.push({ ...now, id: "r-b0", state: "ended", goal: "old-b", startedAt: 1, endedAt: 5, pausedAt: null, goalBy: "delegated" } as never);
  Object.assign(now, { goalBy: "owner" });
  Object.assign(earlier, {
    coordination: { project, coordinator: null, authority: null, acts: [{ ...act, detail: { run: "r-b0" }, at: 1 }], escalations: [] },
  });
  assert.deepEqual(
    composeTeam(earlier, context).conversation.filter((e) => e.kind === "owner"),
    [
      { kind: "owner", id: "goal:r-b0", at: 1, text: "old-b", delegated: { session: coordinator } },
      { kind: "owner", id: "goal", at: 10, text: "goal-b" },
    ],
  );
  // A run the owner started is the owner's, whatever the coordinator did elsewhere.
  const own = composeTeam(
    Object.assign(fixture("a"), { coordination: { project, coordinator: null, authority: null, acts: [act], escalations: [] } }),
    context,
  );
  assert.deepEqual(
    own.conversation.find((e) => e.kind === "owner"),
    { kind: "owner", id: "goal", at: 10, text: "goal-a" },
  );
});

test("each workstream counts every run member and only the approved revision, even from All", () => {
  const initial = fixture(null);
  const run = initial.runs.runs[0];
  run.latestPlan = { revision: 1, state: "approved" };
  const records = ["done", "cancelled", "changed", "moved"];
  run.tasks = records.map((task) => ({ run: run.id, task, key: task, revision: 1, agent: null, reviewer: null, reviewCutoff: null, needsOwner: [] }));
  initial.board.tasks = records.map((id) => ({
    id,
    project: id === "moved" ? "other" : project,
    revision: id === "done" ? 1 : 2,
    column: id === "cancelled" ? "cancelled" : "done",
    requests: [],
    offers: [],
    notes: [],
    acceptance: [],
  })) as unknown as TeamAnswers["board"]["tasks"];
  const note = "1 of 4 done, 2 set aside, 1 changed after approval";
  for (const scope of [null, "a", "b"]) {
    const data = composeTeam({ ...initial, scope }, context);
    const first = roster(data).workstreams.find((w) => w.id === "a")!;
    assert.deepEqual([first.tasks.done, first.tasks.total, first.note, first.needs], [1, 4, note, 1]);
    if (scope === "a")
      assert.deepEqual(
        streamRows(data).map((r) => r.note),
        [note, note],
      );
    else assert.equal(streamRows(data)[0].total, 0, "no tasks of another run leak into the selected one");
  }
  run.state = "ended";
  for (const scope of [null, "a", "b"]) {
    const data = composeTeam({ ...initial, scope }, context);
    const first = roster(data).workstreams.find((w) => w.id === "a")!;
    assert.deepEqual([first.tasks.done, first.tasks.total, first.needs], [2, 4, 0], "use the task's own run, even when another is selected");
    if (scope === "a") assert.equal(streamRows(data)[0].note, "2 of 4 done, 2 set aside");
  }
});

test("scope and epoch changes invalidate held presses and persisted retries even when the session is unchanged", () => {
  const data = composeTeam(fixture("a"), context);
  const to = { ...recipient(data), stream: "a" };
  const [record] = sentStep(sentStep([], { type: "send", local: "temp", target: data.target, session: "test:a", stream: "a", at: 31, text: "ping" }), {
    type: "accepted",
    local: "temp",
    id: "out",
  });
  assert.deepEqual(record.target, data.target);
  const retry = sendAgain(data, record);
  assert.equal(retry.session, to.session);
  for (const part of [{ scope: "b" }, { epoch: 501 }, { designation: "new" }, { run: "new" }, { project: "other" }, { session: "test:b" }]) {
    const changed = { ...data, target: { ...data.target!, ...part } };
    const now = { ...recipient(changed), stream: "a" };
    assert.notEqual(sendOn(to, "ping"), sendOn(now, "ping"));
    assert.notEqual(pressOn(data, {}), pressOn(changed, {}));
    assert.equal(outgoingAs(to, now, "ping"), null);
    const next = sendAgain(changed, record);
    assert.equal(next.session, null);
    assert.equal(againAs(retry, next, record), null);
  }
  assert.equal(sendAgain(data, { ...record, target: undefined }).session, null);
});

test("a missing or stale scoped leader never falls back to the project leader or a different run", async () => {
  const answers = fixture("b");
  const address = answers.runs.execution!.targets[2];
  address.designation = null;
  address.session = null;
  const mixed = composeTeam(answers, context);
  assert.equal(mixed.target, undefined);
  assert.equal(recipient(mixed).session, null);
  assert.equal(leaderChange(mixed, "test:z")?.label, null);
  const run = answers.runs.runs[1];
  run.leader = null;
  run.leaderSession = null;
  answers.board.roleScopes!.grants.splice(1, 1);
  const vacant = composeTeam(answers, context);
  assert.equal(recipient(vacant).session, null);
  assert.equal(leaderChange(vacant, "test:z")?.label, "Review leader change");
  answers.runs.runs.splice(1, 1);
  address.run = null;
  const idle = composeTeam(answers, context);
  assert.equal(idle.run, null);
  assert.equal(recipient(idle).session, null);
  assert.deepEqual(runsFor(answers.runs, "b"), []);
  const between = fixture("a");
  between.runs.runs.shift();
  between.runs.execution!.targets[1].run = null;
  between.threads = await threadIndex(between.workstreams);
  between.talks["test:a"] = {
    cut: false,
    items: [
      { role: "user", id: "legacy", at: 11, text: "other native chat" },
      { role: "user", id: "tag-b", at: 12, text: await threadMessage("b", "message B") },
      { role: "user", id: "tag-a", at: 13, text: await threadMessage("a", "message A") },
    ],
  };
  const beforeRun = composeTeam(between, context);
  assert.equal(beforeRun.leader?.session, "test:a");
  assert.deepEqual(
    beforeRun.conversation.flatMap((e) => ("text" in e ? [e.text] : [])),
    ["message A"],
  );
});
