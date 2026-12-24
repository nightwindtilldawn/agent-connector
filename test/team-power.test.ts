// What each agent call may do, whoever makes it (docs/adr/0007-team-coordination-loop.md, docs/working-state-teams.md):
// every task call that would use another session's authority, made by every kind of session, while the run goes on,
// while it is paused, after it ended and with Team off. The calls go through the agent API as a relay makes them. A
// call the short table below doesn't allow is refused and changes nothing.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import test, { mock } from "node:test";
import { PLAN_SCHEMA } from "../src/api-types.ts";
import { handleAgentApi } from "../src/messaging/agent-api.ts";
import { engine, LEAD, OTHER, REVIEWER, REVIEWER2, REVIEWS, type Setup, task, TEAM_LEADER, WORKER, WORKER2 } from "./team-engine.ts";

// The agent API says on the console who bound: not what these tests are about.
mock.method(console, "log", () => {});

const TASK_TOOLS = ["list_tasks", "claim_task", "report_progress", "release_task", "assign_task", "review_task", "propose_plan"];
const TOOLS = ["whoami", "list_sessions", "send_message", "get_replies", "publish_plan", "get_guidelines", ...TASK_TOOLS];

// Who else there is. Each of these had a part that ended, or never had one.
const [EX_LEADER, EX_WORKER, EX_REVIEWER] = ["test:exleader", "test:exworker", "test:exreviewer"];
/** A session of the project with no part in the run, and one whose identity the engine can only route. */
const [PLAIN, UNSURE] = ["test:plain", "test:unsure"];
/** Sessions that can't call: ones that work for the leader, a worker and the reviewer, and one whose access was revoked. */
const [LEADS_OWN, WORKERS_OWN, REVIEWERS_OWN, REVOKED] = ["test:leadsown", "test:workersown", "test:reviewersown", "test:revoked"];
const SHUT = [LEADS_OWN, WORKERS_OWN, REVIEWERS_OWN, REVOKED];
const HERE = [LEAD, WORKER, WORKER2, REVIEWER, REVIEWER2, EX_LEADER, EX_WORKER, EX_REVIEWER, PLAIN, UNSURE];
const EVERYONE = [...HERE, OTHER, ...SHUT];
const idOf = (session: string) => session.slice("test:".length);

const STATES = ["running", "paused", "ended", "off"] as const;
type State = (typeof STATES)[number];
/** Whether the Team rules apply to the run's tasks. Pausing holds what the engine sends, and no call. */
const teamRules = (state: State) => state !== "ended" && state !== "off";

/** A session's own designations, claims, offers and reviews: what it holds now, and what it held. */
interface Own {
  designation?: string;
  claim?: string;
  offer?: string;
  review?: string;
}
interface Cast {
  s: Setup;
  run: string;
  /** WORKER holds `one`, which REVIEWER is reviewing. */
  one: string;
  /** Offered to WORKER2 for the plan. */
  two: string;
  /** WORKER holds it and proposed it done. EX_WORKER held it before. Nobody took its review. */
  three: string;
  /** The plan names WORKER2 for it, which declined its offer: Ready, and offered to nobody. */
  four: string;
  /** The owner's own task: no run's. */
  loose: string;
  proposal: string;
  own: Record<string, Own>;
  bind(session: string): Promise<{ status: number }>;
  say(session: string, tool: string, args?: Record<string, unknown>): Promise<{ status: number; body: any }>;
  close(): Promise<void>;
}

/** What agents wrote, each in its own words: to be found wherever it comes out again. */
const WORDS = { note: "WORDS-NOTE", summary: "WORDS-SUMMARY", evidence: "WORDS-EVIDENCE", release: "WORDS-RELEASE", finding: "WORDS-FINDING" };

/** The agent API on a port of its own, and a relay for each session. */
async function api(s: Setup) {
  const readBody = async (req: IncomingMessage) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    return JSON.parse(text);
  };
  const server = createServer((req, res) => {
    const json = (_res: unknown, status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    handleAgentApi(req, res, req.url!, req.method!, { ...s.messaging, integrations: s.integrations, agentKey: () => "key", readBody, json } as never).catch(
      (error) => json(res, 500, { error: String(error?.stack ?? error) }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/agent`;
  const grants = new Map<string, string>();
  let calls = 0;
  const post = async (path: string, session: string, body: Record<string, unknown>, grant = "") => {
    const answer = await fetch(`${url}${path}`, {
      method: "POST",
      headers: { "x-agent-key": "key", "x-agent-grants": grant, "content-type": "application/json" },
      body: JSON.stringify({ integration: "test", relayId: `r-${idOf(session)}`, envSessionId: idOf(session), ...body }),
    });
    return { status: answer.status, body: (await answer.json()) as any };
  };
  return {
    async bind(session: string) {
      // One relay's own rate of binding, and the writes a session has a minute, are other tests' matter.
      s.pass(7000);
      const bound = await post("/bind", session, {});
      if (bound.status === 200) grants.set(session, bound.body.grant);
      return bound;
    },
    async say(session: string, tool: string, args: Record<string, unknown> = {}) {
      s.pass(7000);
      const answer = await post(`/tools/${tool}`, session, { arguments: args, idempotencyKey: `k${++calls}` }, grants.get(session));
      await s.workClaims.teamSettled();
      return answer;
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await once(server, "close");
      await s.close();
    },
  };
}

/** The run as the owner leaves it. Paused is both of the owner's pauses: this run, and everything. */
async function become(s: Setup, run: string, state: State) {
  if (state === "paused") [s.teamRuns.pause(run), s.teamRuns.pauseAll()];
  if (state === "ended") s.teamRuns.stop(run);
  if (state === "off") s.workClaims.setSettings(s.project, { team: "off" });
  await s.workClaims.teamSettled();
}

const passed = ({ status, body }: { status: number; body: any }) => status === 200 && body.result?.ok !== false;

/** A run in which each session has the part its name says, and then the state asked for. */
async function cast(state: State): Promise<Cast> {
  const s = await engine({ relayTools: TOOLS });
  const relay = await api(s);
  const own: Record<string, Own> = Object.fromEntries(EVERYONE.map((session) => [session, {}]));
  const must = async (session: string, tool: string, args: Record<string, unknown> = {}) => {
    const answer = await relay.say(session, tool, args);
    assert.ok(passed(answer), `${session} ${tool}: ${JSON.stringify(answer.body)}`);
    return answer.body.result;
  };
  // The most an owner can let agents do: a claim needs no approval, and the leader may offer.
  s.workClaims.setSettings(s.project, { mode: "allow", offers: "designated" });
  s.db.exec("PRAGMA synchronous = OFF");
  for (const session of EVERYONE) s.writesLog(session);
  const elsewhere = join(s.folder, "..", "elsewhere");
  s.opens(OTHER, elsewhere);
  const there = s.projects.register(elsewhere);
  assert.ok(there.ok);
  s.workClaims.setSettings(there.root, { mode: "allow", team: "ask" });
  await s.moves(OTHER, elsewhere);
  s.trust.set(UNSURE, "routing");
  for (const session of EVERYONE) assert.equal((await relay.bind(session)).status, 200, session);

  // The leader before this one, and reviewers whose part ends below.
  own[EX_LEADER]!.designation = (await s.workClaims.designate(s.project, EX_LEADER, TEAM_LEADER)).designation;
  s.leader = own[LEAD]!.designation = (await s.workClaims.designate(s.project, LEAD, TEAM_LEADER)).designation;
  own[REVIEWER]!.designation = s.reviews.get(REVIEWER);
  own[REVIEWER2]!.designation = s.reviews.get(REVIEWER2);
  for (const session of [EX_WORKER, EX_REVIEWER, REVOKED]) own[session]!.designation = (await s.workClaims.designate(s.project, session, REVIEWS)).designation;
  own[OTHER]!.designation = (await s.workClaims.designate(there.root, OTHER, TEAM_LEADER)).designation;

  const run = s.start();
  await must(LEAD, "propose_plan", {
    run,
    designation: s.leader,
    plan: {
      schema: PLAN_SCHEMA,
      workstream: { create: { name: "Work", purpose: "" } },
      tasks: [task("one", { reviewer: EX_REVIEWER }), task("two", { agent: WORKER2 }), task("three", { agent: EX_WORKER }), task("four", { agent: WORKER2 })],
    },
  });
  s.decide(run, "approve");
  await s.workClaims.teamSettled();
  const { one, two, three, four } = s.idsOf(run) as { one: string; two: string; three: string; four: string };
  const accept = async (session: string, id: string) => {
    const offer = s.offerOf(id)!;
    return { offer, claim: (await must(session, "claim_task", { task: id, offer })).claim as string };
  };
  const propose = async (claim: string, id: string) => {
    await must(WORKER, "report_progress", { claim, note: WORDS.note });
    const { revision } = s.workingState.task(id)!;
    const report = { revision, summary: WORDS.summary, criteria: [{ index: 0, status: "met", evidence: [0] }] };
    return (await must(WORKER, "report_progress", { claim, proposal: { revision, evidence: [{ label: "check", ref: WORDS.evidence }], report } }))
      .proposal as string;
  };
  // `three` was EX_WORKER's: it gave it back, and the owner named WORKER.
  Object.assign(own[EX_WORKER]!, await accept(EX_WORKER, three));
  await must(EX_WORKER, "release_task", { claim: own[EX_WORKER]!.claim, reason: WORDS.release });
  s.teamRuns.setAgent(three, WORKER);
  await s.workClaims.teamSettled();
  const proposal = await propose((await accept(WORKER, three)).claim, three);
  // `one` was EX_REVIEWER's to review: the owner named REVIEWER while it was at it, and then ended its role.
  own[WORKER]!.claim = (await accept(WORKER, one)).claim;
  const first = await propose(own[WORKER]!.claim!, one);
  own[EX_REVIEWER]!.review = (await must(EX_REVIEWER, "review_task", { designation: own[EX_REVIEWER]!.designation, proposal: first })).review;
  s.teamRuns.setReviewer(one, REVIEWER);
  s.workClaims.removeDesignation(own[EX_REVIEWER]!.designation);
  own[REVIEWER]!.review = (await must(REVIEWER, "review_task", { designation: own[REVIEWER]!.designation, proposal: first })).review;
  await must(WORKER2, "release_task", { offer: s.offerOf(four) });
  assert.equal(s.offerOf(four), undefined);
  own[WORKER2]!.offer = s.offerOf(two);
  s.workingState.create([
    {
      id: "loose",
      title: "Loose",
      objective: "Loose.",
      acceptance: ["It is done."],
      assignee: null,
      dependencies: [],
      status: "open",
      blocker: null,
      evidence: [],
      project: s.project,
    } as never,
  ]);

  s.access.revoke({ kind: "session", agent: "test", sessionId: idOf(REVOKED) });
  for (const [sub, owner] of [
    [LEADS_OWN, LEAD],
    [WORKERS_OWN, WORKER],
    [REVIEWERS_OWN, REVIEWER],
  ])
    s.db.prepare("UPDATE sessions SET parent = ? WHERE key = ?").run(owner!, sub!);

  await become(s, run, state);
  return { s, run, one, two, three, four, loose: "loose", proposal, own, bind: relay.bind, say: relay.say, close: relay.close };
}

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

/** What the ledger holds of tasks, claims, offers, reviews, roles, runs and plans. Records of refused calls are none of it. */
function held(s: Setup) {
  const tables = [
    "work_tasks",
    "work_claims",
    "work_claim_requests",
    "work_claim_notes",
    "work_proposals",
    "work_offers",
    "work_reviews",
    "team_runs",
    "team_run_tasks",
    "team_task_work",
    "team_plans",
    "workstreams",
  ];
  const rows = Object.fromEntries(
    tables.map((t) => [
      t,
      s.db
        .prepare(`SELECT * FROM ${t}`)
        .all()
        .map((r) => ({ ...r })),
    ]),
  );
  // When a designated session last read its tasks is no part of its role.
  return {
    ...rows,
    roles: s.db
      .prepare("SELECT id, session, project, state, actions FROM work_designations ORDER BY id")
      .all()
      .map((r) => ({ ...r })),
  };
}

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
  ...Object.fromEntries(EVERYONE.map((of) => [`the name ${of}`, { value: () => `"${of}"`, inRun: of === WORKER ? [LEAD] : [], after: [] }])),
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
