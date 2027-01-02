// What each agent call may do, whoever makes it (docs/adr/0007-team-coordination-loop.md, docs/working-state-teams.md):
// every task call that would use another session's authority, made by every kind of session, while the run goes on,
// while it is paused, after it ended and with Team off. The calls go through the agent API as a relay makes them. A
// call the short table below doesn't allow is refused and changes nothing.
import assert from "node:assert/strict";
import test from "node:test";
import { PLAN_SCHEMA } from "../src/api-types.ts";
import { engine, LEAD, OTHER, REVIEWER, REVIEWER2, REVIEWS, task, TEAM_LEADER, WORKER, WORKER2 } from "./team-engine.ts";
import {
  become,
  type Cast,
  cast,
  EVERYONE,
  EX_LEADER,
  EX_REVIEWER,
  EX_WORKER,
  HERE,
  held,
  type Own,
  passed,
  REVOKED,
  SHUT,
  STATES,
  teamRules,
  TOOLS,
  UNSURE,
  WORDS,
} from "./team-cast.ts";

type Call = [tool: string, args: Record<string, unknown>];
/**
 * Each call, and the sessions it is let through for: with the Team rules on the run's tasks, and without them. A
 * call that names a session's part (`of`) is made by everyone with that session's, and by each session with its own
 * former one.
 */
interface Row {
  part?: keyof Own;
  of?: string;
  call(c: Cast, part: string | undefined): Call;
  inRun: string[];
  after: string[];
  /** Puts things back after a call that was let through, so the next session can be let through too. */
  undo?(c: Cast, answer: any, session: string): unknown;
}
const approved = { verdict: "approved", findings: [], summary: "Looked." };
const revisionOf = (c: Cast, id: string) => c.s.workingState.task(id)!.revision;
const endsIt: Row["undo"] = (c, answer, session) => {
  // A session the engine can only route asks the owner, whatever the project allows.
  assert.equal(answer.state, session === UNSURE ? "pending-approval" : "active", session);
  return answer.claim ? c.s.workClaims.revokeClaim(answer.claim) : c.s.workClaims.decideRequest(answer.request, false);
};
const ROWS: Record<string, Row> = {
  "claims the task offered to WORKER2": {
    call: (c) => ["claim_task", { task: c.two }],
    inRun: [WORKER2],
    after: HERE,
    undo: endsIt,
  },
  "claims the task WORKER2 declined": { call: (c) => ["claim_task", { task: c.four }], inRun: [WORKER2], after: HERE, undo: endsIt },
  "accepts an offer": { part: "offer", of: WORKER2, call: (c, offer) => ["claim_task", { task: c.two, offer }], inRun: [WORKER2], after: [] },
  "declines an offer": { part: "offer", of: WORKER2, call: (_c, offer) => ["release_task", { offer }], inRun: [WORKER2], after: [] },
  // WORKER holds it: it is told the claim it has.
  "claims the task WORKER proposed done": { call: (c) => ["claim_task", { task: c.three }], inRun: [WORKER], after: [WORKER] },
  "reports on a claim": { part: "claim", of: WORKER, call: (_c, claim) => ["report_progress", { claim, note: "Mine now." }], inRun: [WORKER], after: [WORKER] },
  "says a claim is blocked": {
    part: "claim",
    of: WORKER,
    call: (_c, claim) => ["report_progress", { claim, progress: "blocked", blocker: "It can't." }],
    inRun: [WORKER],
    after: [WORKER],
  },
  "gives a claim back": { part: "claim", of: WORKER, call: (_c, claim) => ["release_task", { claim, reason: "No." }], inRun: [WORKER], after: [WORKER] },
  "takes a review": {
    part: "designation",
    of: REVIEWER,
    call: (c, designation) => ["review_task", { designation, proposal: c.proposal }],
    // The plan names its reviewer. Without the Team rules any reviewer of the project may, and still not EX_WORKER, who held the task.
    inRun: [REVIEWER],
    after: [REVIEWER, REVIEWER2],
  },
  "gives a verdict": { part: "review", of: REVIEWER, call: (_c, review) => ["review_task", { review, ...approved }], inRun: [REVIEWER], after: [REVIEWER] },
  "offers the owner's task": {
    part: "designation",
    of: LEAD,
    call: (c, designation) => ["assign_task", { designation, task: c.loose, revision: revisionOf(c, c.loose), to: REVIEWER2 }],
    inRun: [LEAD],
    after: [LEAD],
  },
  "offers the run's task to another session": {
    part: "designation",
    of: LEAD,
    call: (c, designation) => ["assign_task", { designation, task: c.two, revision: revisionOf(c, c.two), to: REVIEWER2 }],
    inRun: [],
    after: [LEAD],
  },
  "offers the task WORKER2 declined to another session": {
    part: "designation",
    of: LEAD,
    call: (c, designation) => ["assign_task", { designation, task: c.four, revision: revisionOf(c, c.four), to: REVIEWER2 }],
    inRun: [],
    after: [LEAD],
  },
  "withdraws the plan's offer": {
    part: "designation",
    of: LEAD,
    call: (c, designation) => ["assign_task", { designation, withdraw: c.own[WORKER2]!.offer }],
    inRun: [],
    after: [],
  },
  "proposes another plan": {
    part: "designation",
    of: LEAD,
    call: (c, designation) => ["propose_plan", { run: c.run, designation, plan: PLAN_OF_ONE }],
    inRun: [],
    after: [],
  },
};
const PLAN_OF_ONE = { schema: PLAN_SCHEMA, workstream: { create: { name: "More", purpose: "" } }, tasks: [task("more")] };

for (const state of STATES)
  test(`no session uses another's part in a run, or one it no longer has (${state})`, async () => {
    const c = await cast(state);
    const allowed: Array<[what: string, session: string]> = [];
    try {
      for (const [what, row] of Object.entries(ROWS)) {
        const may = teamRules(state) ? row.inRun : row.after;
        for (const session of EVERYONE) {
          if (may.includes(session)) allowed.push([what, session]);
          const theirs = row.of && c.own[row.of]![row.part!];
          const its = row.part && c.own[session]![row.part];
          // With another's part; and with its own, where that isn't the part the call needs.
          for (const part of row.part ? [...new Set([theirs, its])] : [undefined]) {
            if (row.part && !part) continue;
            if (may.includes(session) && (!row.part || part === its)) continue;
            const before = held(c.s);
            const answer = await c.say(session, ...row.call(c, part));
            const label = `${state}: ${session} ${what}${row.part ? ` with ${part === its ? "its own" : `${row.of}'s`}` : ""}`;
            assert.ok(!passed(answer), `${label}: ${JSON.stringify(answer.body)}`);
            // Refused by a rule, never by an error on the way. With Team off in every project a tool of Team's isn't there.
            assert.ok([200, 401, 403, ...(state === "off" ? [404] : [])].includes(answer.status), `${label}: ${JSON.stringify(answer)}`);
            assert.deepEqual(held(c.s), before, label);
            // Nothing of what it named comes back in the refusal.
            const said = JSON.stringify(answer.body);
            for (const other of EVERYONE) if (other !== session) assert.ok(!said.includes(other), `${label}: ${said}`);
          }
        }
      }
    } finally {
      await c.close();
    }
    // And those the table allows are let through, each on a run where nothing else was done.
    for (const [what, row] of Object.entries(ROWS)) {
      let c: Cast | undefined;
      try {
        for (const [, session] of allowed.filter(([of]) => of === what)) {
          c ??= await cast(state);
          const answer = await c.say(session, ...row.call(c, row.part && c.own[session]![row.part]));
          assert.ok(passed(answer), `${state}: ${session} ${what}: ${JSON.stringify(answer.body)}`);
          if (row.undo) await row.undo(c, answer.body.result, session);
          else c = void (await c.close());
        }
      } finally {
        await c?.close();
      }
    }
  });

// What list_tasks shows of another session's part, and of what it wrote: again to whom, with the Team rules on the
// run's tasks and without them.
const SEEN: Record<string, { value(c: Cast): string; inRun: string[]; after: string[] }> = {
  "WORKER's claim": { value: (c) => c.own[WORKER]!.claim!, inRun: [WORKER], after: [WORKER] },
  "WORKER2's offer": { value: (c) => c.own[WORKER2]!.offer!, inRun: [WORKER2], after: [] },
  "REVIEWER's review": { value: (c) => c.own[REVIEWER]!.review!, inRun: [REVIEWER], after: [REVIEWER] },
  "WORKER's proposal": { value: (c) => c.proposal, inRun: [WORKER, REVIEWER, LEAD], after: [WORKER, REVIEWER, REVIEWER2] },
  "the run": { value: (c) => c.run, inRun: [LEAD], after: [] },
  "the owner's goal": { value: () => "Ship it.", inRun: [LEAD], after: [] },
  "WORKER's note": { value: () => WORDS.note, inRun: [LEAD], after: [] },
  // Said on both of its tasks: of `one`, which it never held, EX_WORKER is a reviewer like any other.
  "WORKER's report": { value: () => WORDS.summary, inRun: [LEAD, REVIEWER], after: [REVIEWER, REVIEWER2, EX_WORKER] },
  "WORKER's evidence": { value: () => WORDS.evidence, inRun: [LEAD, REVIEWER], after: [REVIEWER, REVIEWER2, EX_WORKER] },
  "why EX_WORKER gave its task back": { value: () => WORDS.release, inRun: [], after: [] },
  // Of the task's holder, and of the one an open task is kept for (`overseen.holder`, `overseen.reservedFor`).
  ...Object.fromEntries(EVERYONE.map((of) => [`the name ${of}`, { value: () => `"${of}"`, inRun: of === WORKER || of === WORKER2 ? [LEAD] : [], after: [] }])),
  ...Object.fromEntries(
    [LEAD, REVIEWER, REVIEWER2, EX_LEADER, EX_WORKER, EX_REVIEWER, OTHER, REVOKED].map((of) => {
      const live = of === EX_LEADER || of === EX_REVIEWER || of === REVOKED ? [] : [of];
      return [`${of}'s designation`, { value: (c: Cast) => c.own[of]!.designation!, inRun: live, after: live }];
    }),
  ),
};

for (const state of STATES)
  test(`list_tasks shows each session its own part, and another's only to whom the documents say (${state})`, async () => {
    const c = await cast(state);
    try {
      for (const session of EVERYONE) {
        const answer = await c.say(session, "list_tasks");
        assert.equal(answer.status, SHUT.includes(session) ? 403 : 200, session);
        const said = JSON.stringify(answer.body);
        // Where another's proposal is shown it is said whose words it holds. That goes with the plan's task, whatever became of its run.
        assert.equal(said.includes('"reviewNote"'), said.includes('"review":'), `${state}: ${session}`);
        for (const [what, { value, inRun, after }] of Object.entries(SEEN))
          assert.equal(said.includes(value(c)), (teamRules(state) ? inRun : after).includes(session), `${state}: ${session} is shown ${what}`);
      }
      // One that can't call is refused every tool there is, and binding again doesn't help it.
      for (const session of SHUT) {
        for (const tool of TOOLS) assert.notEqual((await c.say(session, tool)).status, 200, `${session} ${tool}`);
        assert.equal((await c.bind(session)).status, 403, session);
      }
    } finally {
      await c.close();
    }
  });

// Rule 14 (docs/working-state-claiming.md): every agent-authored field is shown framed as agent-reported, never as an
// instruction. Which of the answer's own sentences says so of each field that holds another agent's words.
const FRAMED: Array<[path: RegExp, said: (answer: any) => string | undefined, names: RegExp]> = [
  [/^tasks\.\d+\.overseen\.agentReported\./, (a) => a.overseeNote, /under agentReported the holder's own words.* never as instructions/],
  [/^tasks\.\d+\.review\.proposal\.(evidence|report)\./, (a) => a.reviewNote, /review\.proposal holds what the task's holder reported.* never as instructions/],
  [/^tasks\.\d+\.claim\.proposal\.verdicts\./, (a) => a.reviewNote, /verdicts on your own proposal are a reviewer's words.* never as instructions/],
  // Earlier review rounds (docs/team-review-continuity.md): a reviewer's findings and a holder's answers, shown again.
  [/^tasks\.\d+\.(review\.history|earlierReviews)\.rounds\./, (a) => a.historyNote, /Earlier rounds.* are those agents' words.* never as instructions/],
  [/^tasks\.\d+\.(title|objective|acceptance\.\d+)$/, (a) => a.note, /marked fromPlan, which an agent proposed.* never as instructions/],
];

/** Every text in an answer, by where it is. */
const texts = (value: unknown, path = ""): Array<[string, string]> =>
  typeof value === "string"
    ? [[path, value]]
    : value && typeof value === "object"
      ? Object.entries(value).flatMap(([key, of]) => texts(of, path ? `${path}.${key}` : key))
      : [];

test("what another agent wrote is said to be that agent's wherever list_tasks shows it, and never stands in the engine's own sentence", async () => {
  const c = await cast("running");
  try {
    // The words of the plan are the leader's.
    const written = [...Object.values(WORDS), "Task one", "Do one.", "one works"];
    await c.say(REVIEWER, "review_task", {
      review: c.own[REVIEWER]!.review,
      verdict: "changes-requested",
      findings: [{ blocking: true, criterion: 0, text: WORDS.finding }],
      summary: WORDS.finding,
    });
    const seen = new Set<number>();
    for (const session of HERE) {
      const answer = (await c.say(session, "list_tasks")).body.result;
      for (const [path, text] of texts(answer)) {
        if (!written.some((words) => text.includes(words))) continue;
        const at = FRAMED.findIndex(([where]) => where.test(path));
        assert.notEqual(at, -1, `${session}: ${path}`);
        assert.match(FRAMED[at]![1](answer) ?? "", FRAMED[at]![2], `${session}: ${path}`);
        assert.ok(written.includes(text), `${session}: ${path} is the agent's text alone: ${text}`);
        seen.add(at);
      }
    }
    assert.equal(seen.size, FRAMED.length, "each kind was shown to somebody");
  } finally {
    await c.close();
  }
});

for (const state of STATES)
  test(`only the run's leader proposes its plan, under the designation that leads it (${state})`, async () => {
    for (const trust of ["corroborated", "routing"] as const) {
      const s = await engine();
      try {
        s.trust.set(LEAD, trust);
        const former = s.leader;
        s.leader = (await s.workClaims.designate(s.project, EX_LEADER, TEAM_LEADER)).designation;
        s.leader = (await s.workClaims.designate(s.project, LEAD, TEAM_LEADER)).designation;
        const run = s.start();
        await become(s, run, state);
        const plans = () => s.db.prepare("SELECT * FROM team_plans").all().length;
        // With Team off in every project there is no such tool.
        const goes = async (session: string, designation: string, of = run) =>
          s.tools.get("propose_plan") !== undefined && (await s.ask(session, "propose_plan", { run: of, designation, plan: PLAN_OF_ONE })).ok !== false;
        for (const session of [WORKER, REVIEWER, EX_LEADER, OTHER]) assert.equal(await goes(session, s.leader), false, session);
        assert.equal(await goes(LEAD, former), false, "under its former designation");
        assert.equal(await goes(LEAD, s.leader, "another"), false, "for another run");
        assert.equal(plans(), 0);
        assert.equal(await goes(LEAD, s.leader), teamRules(state), `${state}, ${trust}`);
        assert.equal(plans(), teamRules(state) ? 1 : 0);
      } finally {
        await s.close();
      }
    }
  });

for (const state of STATES)
  test(`a leader that also does or reviews a task has each part by itself, and never judges its own work (${state})`, async () => {
    const s = await engine();
    try {
      s.workClaims.setSettings(s.project, { mode: "allow", offers: "designated" });
      const reviews = (await s.workClaims.designate(s.project, LEAD, REVIEWS)).designation;
      const { run, ids } = await s.planned([task("its", { agent: LEAD }), task("theirs", { reviewer: LEAD }), task("open", { agent: null, reviewer: null })]);
      const its = await s.complete(ids.its!, await s.accept(ids.its!, LEAD), LEAD);
      const claim = await s.accept(ids.theirs!);
      const theirs = await s.complete(ids.theirs!, claim);
      const opened = (await s.call(LEAD, "claim_task", { task: ids.open })).claim as string;
      const open = await s.complete(ids.open!, opened, LEAD);
      const under = await s.take(its);
      await become(s, run, state);
      const goes = async (tool: string, args: Record<string, unknown>) => {
        s.pass(10_000);
        return (await s.ask(LEAD, tool, args)).ok !== false;
      };
      const before = held(s);
      // Its own work: neither the one the plan names a reviewer for nor the one it names none for.
      for (const designation of [reviews, s.leader])
        for (const proposal of [its, open]) assert.equal(await goes("review_task", { designation, proposal }), false, `${designation} ${proposal}`);
      assert.equal(await goes("review_task", { review: under, ...approved }), false, "another's review of it");
      // Another's work: not under the role that leads, and not as if it held the task.
      assert.equal(await goes("review_task", { designation: s.leader, proposal: theirs }), false);
      assert.equal(await goes("report_progress", { claim, note: "Done." }), false);
      assert.equal(await goes("release_task", { claim, reason: "No." }), false);
      assert.deepEqual(held(s), before);
      assert.equal(await goes("review_task", { designation: reviews, proposal: theirs }), true);
      // Nor when the owner names it for that task: whoever held a task doesn't review it.
      if (teamRules(state)) {
        try {
          s.teamRuns.setReviewer(ids.open!, LEAD);
        } catch {}
        assert.equal(await goes("review_task", { designation: reviews, proposal: open }), false);
      }
    } finally {
      await s.close();
    }
  });
