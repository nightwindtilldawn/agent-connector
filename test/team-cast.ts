// A run in which every kind of session has a part, with the agent API in front of it as a relay calls it: for the
// tables of what each agent call may do (team-power.test.ts) and of what a call is compared with (team-stale.test.ts).
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { mock } from "node:test";
import { PLAN_SCHEMA } from "../src/api-types.ts";
import { handleAgentApi } from "../src/messaging/agent-api.ts";
import { engine, LEAD, OTHER, REVIEWER, REVIEWER2, REVIEWS, type Setup, task, TEAM_LEADER, WORKER, WORKER2 } from "./team-engine.ts";

// The agent API says on the console who bound: not what these tests are about.
mock.method(console, "log", () => {});

export const TASK_TOOLS = ["list_tasks", "claim_task", "report_progress", "release_task", "assign_task", "review_task", "propose_plan"];
export const TOOLS = ["whoami", "list_sessions", "send_message", "get_replies", "publish_plan", "get_guidelines", ...TASK_TOOLS];

// Who else there is. Each of these had a part that ended, or never had one.
export const [EX_LEADER, EX_WORKER, EX_REVIEWER] = ["test:exleader", "test:exworker", "test:exreviewer"];
/** A session of the project with no part in the run, and one whose identity the engine can only route. */
export const [PLAIN, UNSURE] = ["test:plain", "test:unsure"];
/** Sessions that can't call: ones that work for the leader, a worker and the reviewer, and one whose access was revoked. */
export const [LEADS_OWN, WORKERS_OWN, REVIEWERS_OWN, REVOKED] = ["test:leadsown", "test:workersown", "test:reviewersown", "test:revoked"];
export const SHUT = [LEADS_OWN, WORKERS_OWN, REVIEWERS_OWN, REVOKED];
export const HERE = [LEAD, WORKER, WORKER2, REVIEWER, REVIEWER2, EX_LEADER, EX_WORKER, EX_REVIEWER, PLAIN, UNSURE];
export const EVERYONE = [...HERE, OTHER, ...SHUT];
export const idOf = (session: string) => session.slice("test:".length);

export const STATES = ["running", "paused", "ended", "off"] as const;
export type State = (typeof STATES)[number];
/** Whether the Team rules apply to the run's tasks. Pausing holds what the engine sends, and no call. */
export const teamRules = (state: State) => state !== "ended" && state !== "off";

/** A session's own designations, claims, offers and reviews: what it holds now, and what it held. */
export interface Own {
  designation?: string;
  claim?: string;
  offer?: string;
  review?: string;
}
export interface Cast {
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
  say(session: string, tool: string, args?: Record<string, unknown>, key?: string): Promise<{ status: number; body: any }>;
  close(): Promise<void>;
}

/** What agents wrote, each in its own words: to be found wherever it comes out again. */
export const WORDS = { note: "WORDS-NOTE", summary: "WORDS-SUMMARY", evidence: "WORDS-EVIDENCE", release: "WORDS-RELEASE", finding: "WORDS-FINDING" };

/** The agent API on a port of its own, and a relay for each session. */
export async function api(s: Setup) {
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
    /** `key`: the relay's request id for the call, where a test sends one again. */
    async say(session: string, tool: string, args: Record<string, unknown> = {}, key = `k${++calls}`) {
      s.pass(7000);
      const answer = await post(`/tools/${tool}`, session, { arguments: args, idempotencyKey: key }, grants.get(session));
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
export async function become(s: Setup, run: string, state: State) {
  if (state === "paused") [s.teamRuns.pause(run), s.teamRuns.pauseAll()];
  if (state === "ended") s.teamRuns.stop(run);
  if (state === "off") s.workClaims.setSettings(s.project, { team: "off" });
  await s.workClaims.teamSettled();
}

export const passed = ({ status, body }: { status: number; body: any }) => status === 200 && body.result?.ok !== false;

/** A run in which each session has the part its name says, and then the state asked for. */
export async function cast(state: State): Promise<Cast> {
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

/** What the ledger holds of tasks, claims, offers, reviews, roles, runs and plans. Records of refused calls are none of it. */
export function held(s: Setup) {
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
