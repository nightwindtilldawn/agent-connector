// Made-up data for the Team page, one set for each state it has to show. Used only by the development switch
// (`?team-sample=<state>`, web/src/team-source.ts) and by tests: a page opened without the switch never loads this
// module. Every name, title and sentence here is invented.
import type { PlanTask, TeamPlan, TeamRun, TeamWake, TurnRecord } from "../../src/api-types.ts";
import {
  type CriterionClaim,
  type CriterionFinding,
  TEAM_PAGE_SCHEMA,
  type TeamEntry,
  type TeamPageData,
  type TeamSession,
  type TeamTask,
} from "./team-contract.ts";

export const SAMPLE_STATES = [
  "run",
  "no-run",
  "no-leader",
  "leader-closed",
  "reappoint",
  "subscription-only",
  "paused",
  "paused-all",
  "limit",
  "nothing",
  "ended",
] as const;
export type SampleState = (typeof SAMPLE_STATES)[number];
export const isSampleState = (value: string | null): value is SampleState => (SAMPLE_STATES as readonly string[]).includes(value ?? "");

const AT = Date.UTC(2026, 11, 23, 14, 0, 0);
const min = (n: number) => AT + n * 60_000;

const LEADER = "claude:sample-lead";
const AUTH = "codex:sample-auth";
const MOBILE = "codex:sample-mobile";
const DOCS = "claude:sample-docs";
const OLD_LEADER = "codex:sample-old-lead";

const session = (key: string, agentName: string, title: string, extra: Partial<TeamSession> = {}): TeamSession => ({
  session: key,
  agent: key.split(":")[0],
  agentName,
  title,
  open: true,
  working: false,
  trust: key.startsWith("claude") ? "corroborated" : "routing",
  ...extra,
});

const criterion = (text: string, worker: CriterionClaim | null = null, reviewer: CriterionFinding | null = null) => ({
  text,
  worker,
  reviewer,
});

const task = (id: string, title: string, workstream: string, extra: Partial<TeamTask>): TeamTask => ({
  id,
  title,
  objective: `${title}.`,
  workstream,
  column: "waiting",
  revision: 1,
  approvedRevision: 1,
  dependencies: [],
  holder: null,
  reviewer: null,
  needsOwner: [],
  criteria: [],
  blocker: null,
  proposal: null,
  lastTurn: null,
  ...extra,
});

const planTask = (key: string, title: string, agent: string, reviewer: string, extra: Partial<PlanTask> = {}): PlanTask => ({
  key,
  title,
  objective: `${title}.`,
  acceptance: ["It works for a new account.", "Tests cover it."],
  dependencies: [],
  agent,
  reviewer,
  ...extra,
});

function run(extra: Partial<TeamRun> = {}): TeamRun {
  return {
    id: "run-sample",
    project: "C:\\Example\\my-app",
    leader: "designation-sample",
    leaderSession: LEADER,
    goal: "Get login stable by Friday, and keep the mobile build moving.",
    state: "running",
    reason: null,
    turnLimit: 30,
    turnsUsed: 14,
    startedAt: min(-48),
    pausedAt: null,
    endedAt: null,
    ...extra,
  };
}

const firstPlan: TeamPlan = {
  id: "plan-1",
  run: "run-sample",
  revision: 1,
  state: "approved",
  reason: null,
  author: { session: LEADER, designation: "designation-sample" },
  proposal: {
    schema: "plan/1",
    workstream: { existing: "ws-login" },
    tasks: [
      planTask("reset", "Fix the reset email bug", AUTH, DOCS),
      planTask("stay", "Keep people signed in after an update", AUTH, DOCS, { dependencies: ["reset"] }),
    ],
  },
  workstream: "ws-login",
  tasks: { reset: "t-reset", stay: "t-stay" },
  proposedAt: min(-46),
  decidedAt: min(-44),
};

const secondPlan: TeamPlan = {
  id: "plan-2",
  run: "run-sample",
  revision: 2,
  state: "proposed",
  reason: null,
  author: { session: LEADER, designation: "designation-sample" },
  proposal: {
    schema: "plan/1",
    workstream: { existing: "ws-login" },
    tasks: [
      planTask("signup", "Fix the signup time check", AUTH, DOCS),
      planTask("signup-migration", "Add the column the signup fix needs", AUTH, DOCS, { dependencies: ["signup"], ownerOnly: true }),
    ],
  },
  workstream: null,
  tasks: null,
  proposedAt: min(-6),
  decidedAt: null,
};

const tasks: TeamTask[] = [
  task("t-reset", "Fix the reset email bug", "ws-login", {
    column: "in_progress",
    holder: AUTH,
    reviewer: DOCS,
    proposal: { id: "proposal-reset", verdict: null },
    lastTurn: "finished",
    criteria: [
      criterion("A reset link works for the full 60 minutes in any time zone.", "met", "confirmed"),
      criterion("An expired link shows a clear message.", "met"),
      criterion("New tests cover both cases, and all login tests pass.", "met"),
    ],
  }),
  task("t-stay", "Keep people signed in after an update", "ws-login", {
    column: "waiting",
    holder: null,
    reviewer: DOCS,
    dependencies: ["t-reset"],
    criteria: [criterion("Updating the app does not sign anyone out."), criterion("Signing out still ends the session at once.")],
  }),
  task("t-sessions", "Move sessions to the new table", "ws-login", {
    column: "in_progress",
    holder: AUTH,
    reviewer: DOCS,
    needsOwner: ["sensitive-change"],
    proposal: { id: "proposal-sessions", verdict: "approved" },
    lastTurn: "finished",
    criteria: [criterion("Existing sessions survive the move.", "met", "confirmed"), criterion("The old table is no longer read.", "met", "confirmed")],
  }),
  task("t-upload", "Build the photo upload screen", "ws-mobile", {
    column: "blocked",
    holder: MOBILE,
    reviewer: DOCS,
    blocker: "Taking a new picture needs the camera package, and installing it needs your approval. I stopped there and made no other changes.",
    lastTurn: "finished",
    criteria: [
      criterion("Someone can choose an existing photo and upload it.", "met"),
      criterion("Someone can take a new photo and upload it.", "in-progress"),
    ],
  }),
  task("t-progress", "Show upload progress", "ws-mobile", {
    column: "waiting",
    dependencies: ["t-upload"],
    revision: 2,
    criteria: [criterion("Progress is visible until the upload ends."), criterion("Cancelling stops the upload.")],
  }),
  task("t-retry", "Retry failed uploads", "ws-mobile", {
    column: "in_progress",
    holder: MOBILE,
    reviewer: DOCS,
    needsOwner: ["disagreement"],
    proposal: { id: "proposal-retry", verdict: "changes-requested" },
    lastTurn: "interrupted",
    criteria: [criterion("A failed upload can be retried without choosing the photo again.", "met", "not-met")],
  }),
  task("t-guide", "Check the setup guide", "ws-docs", {
    column: "done",
    holder: null,
    reviewer: LEADER,
    lastTurn: "finished",
    criteria: [criterion("Every step works on a clean computer.", "met", "confirmed"), criterion("Commands match the current app.", "met", "confirmed")],
  }),
];

const conversation: TeamEntry[] = [
  { kind: "owner", id: "c1", at: min(-48), text: "Get login stable by Friday, and keep the mobile build moving." },
  { kind: "run", id: "c2", at: min(-48), event: "started" },
  { kind: "leader-changed", id: "c3", at: min(-47), to: LEADER },
  {
    kind: "leader-said",
    id: "c4",
    at: min(-46),
    session: LEADER,
    workstream: null,
    text: "Login comes first. Mobile keeps going alongside it, and the docs only need a review.",
  },
  { kind: "run", id: "c5", at: min(-44), event: "plan-approved" },
  {
    kind: "update",
    id: "c6",
    at: min(-18),
    session: AUTH,
    task: "t-reset",
    workstream: "ws-login",
    summary: "Reset email bug fixed. Ready for review.",
    original:
      "The reset link expired early because the server compared local time with UTC. I changed the check, added two tests, and all login tests pass. Files changed: reset.ts and reset.test.ts.",
  },
  {
    kind: "update",
    id: "c7",
    at: min(-17),
    session: MOBILE,
    task: "t-upload",
    workstream: "ws-mobile",
    summary: null,
    original:
      "The photo upload screen is done except for taking a new picture.\nThat needs the camera package, and installing it requires approval.\nI stopped there and made no other changes.",
  },
  {
    kind: "update",
    id: "c8",
    at: min(-15),
    session: DOCS,
    task: "t-guide",
    workstream: "ws-docs",
    summary: "Setup guide reviewed. Every step works.",
    original: "I followed the guide from start to finish on a clean computer. Every command matches the current app.",
  },
  {
    kind: "leader-said",
    id: "c9",
    at: min(-6),
    session: LEADER,
    workstream: "ws-login",
    text: "The reset bug is fixed. Signup has the same time problem, so I propose two more tasks. One adds a column, so I marked it as yours to confirm.",
  },
];

const wakes: TeamWake[] = [
  {
    id: "wake-uncertain",
    run: "run-sample",
    recipient: DOCS,
    causes: [{ reason: "review-ready", subject: "proposal-reset", task: "t-reset", at: min(-17) }],
    state: "uncertain",
    hold: null,
    messageId: "message-sample",
    createdAt: min(-17),
    sentAt: min(-17),
    settledAt: null,
  },
  {
    id: "wake-held",
    run: "run-sample",
    recipient: DOCS,
    causes: [{ reason: "review-ready", subject: "proposal-sessions", task: "t-sessions", at: min(-9) }],
    state: "waiting",
    hold: "outstanding",
    messageId: null,
    createdAt: min(-9),
    sentAt: null,
    settledAt: null,
  },
];

const turns: TurnRecord[] = [
  { id: 41, session: MOBILE, startedAt: min(-12), endedAt: min(-10), ended: "interrupted", claim: "claim-retry", branch: "mobile/retry", commit: "3f9c2ab" },
  { id: 44, session: AUTH, startedAt: min(-3), endedAt: null, ended: null, claim: "claim-reset", branch: null, commit: null },
];

function base(): TeamPageData {
  return {
    schema: TEAM_PAGE_SCHEMA,
    at: AT,
    project: "C:\\Example\\my-app",
    team: "ask",
    pausedAll: false,
    run: run(),
    leader: { designation: "designation-sample", session: LEADER, actions: ["offer", "review", "propose", "oversee"] },
    candidates: [LEADER, AUTH, DOCS],
    sessions: [
      session(LEADER, "Claude Code", "Lead the login work"),
      session(AUTH, "Codex", "Auth", { working: true }),
      session(MOBILE, "Codex", "Mobile"),
      session(DOCS, "Claude Code", "Docs and reviews"),
      session(OLD_LEADER, "Codex", "Earlier lead", { open: false }),
    ],
    workstreams: [
      { id: "ws-login", name: "Login fixes", purpose: "Sign-in, sign-up and password reset", hiddenFromAgents: false, turns: 8 },
      { id: "ws-mobile", name: "Mobile app", purpose: "The phone app's upload screens", hiddenFromAgents: false, turns: 4 },
      { id: "ws-docs", name: "Docs cleanup", purpose: "Setup and install guides", hiddenFromAgents: false, turns: 2 },
      { id: "ws-private", name: "Pricing ideas", purpose: null, hiddenFromAgents: true, turns: null },
    ],
    plans: [
      { plan: firstPlan, warnings: [] },
      {
        plan: secondPlan,
        warnings: [
          { code: "routing-worker", subject: "Codex · Auth" },
          { code: "reviews-advisory", subject: "Codex" },
        ],
      },
    ],
    tasks: structuredClone(tasks),
    conversation: structuredClone(conversation),
    wakes: structuredClone(wakes),
    turns: structuredClone(turns),
    permissions: [{ id: "permission-camera", session: MOBILE, task: "t-upload", title: "Run a command: install the camera package" }],
    billingHeld: [],
  };
}

/** A run with nothing left open: every task done, nothing proposed, nobody working. */
function quiet(data: TeamPageData): TeamPageData {
  data.plans = data.plans.slice(0, 1);
  data.tasks = data.tasks
    .filter((t) => t.workstream !== "ws-mobile")
    .map((t) => ({ ...t, column: "done" as const, holder: null, proposal: null, needsOwner: [], lastTurn: "finished" as const }));
  // One task still waits on the owner's next plan: the run isn't complete, and nothing can move.
  data.tasks.push(task("t-later", "Tidy the sign-in page copy", "ws-login", { column: "waiting", dependencies: ["t-outside"] }));
  data.permissions = [];
  data.wakes = [];
  data.turns = [];
  data.sessions = data.sessions.map((s) => ({ ...s, working: false }));
  return data;
}

/** The page's data in one of its states. Each call returns a fresh copy. */
export function teamSample(state: SampleState): TeamPageData {
  const data = base();
  switch (state) {
    case "run":
      return data;
    case "no-run":
      return { ...data, run: null, plans: [], tasks: [], conversation: [], wakes: [], turns: [], permissions: [] };
    case "no-leader":
      return {
        ...data,
        leader: null,
        run: run({ leader: null, leaderSession: null }),
        wakes: [
          ...data.wakes,
          {
            id: "wake-leader",
            run: "run-sample",
            recipient: LEADER,
            causes: [{ reason: "task-blocked", subject: "claim-upload", task: "t-upload", at: min(-16) }],
            state: "waiting",
            hold: "not-permitted",
            messageId: null,
            createdAt: min(-16),
            sentAt: null,
            settledAt: null,
          },
        ],
      };
    case "leader-closed":
      return { ...data, sessions: data.sessions.map((s) => (s.session === LEADER ? { ...s, open: false, working: false } : s)) };
    case "reappoint":
      return { ...data, leader: { designation: "designation-sample", session: LEADER, actions: ["offer", "review"] } };
    case "subscription-only":
      return {
        ...data,
        billingHeld: [
          { agent: "codex", agentName: "Codex", reason: "This project is on Subscription Only, and Codex's plan allowance is used up until 6:00 PM." },
        ],
        sessions: data.sessions.map((s) => ({ ...s, working: false })),
      };
    case "paused":
      return {
        ...data,
        run: run({ state: "paused", pausedAt: min(-2) }),
        conversation: [...data.conversation, { kind: "run", id: "c10", at: min(-2), event: "paused" }],
      };
    case "paused-all":
      return { ...data, pausedAll: true };
    case "limit":
      return {
        ...data,
        run: run({ turnsUsed: 30 }),
        workstreams: data.workstreams.map((w) => (w.turns === null ? w : { ...w, turns: w.id === "ws-login" ? 18 : w.id === "ws-mobile" ? 9 : 3 })),
        conversation: [...data.conversation, { kind: "run", id: "c10", at: min(-1), event: "limit-reached" }],
      };
    case "nothing":
      return quiet(data);
    case "ended": {
      const done = quiet(data);
      done.tasks = done.tasks.filter((t) => t.id !== "t-later");
      return {
        ...done,
        run: run({ state: "ended", reason: "completed", endedAt: min(-1), turnsUsed: 22 }),
        conversation: [...done.conversation.filter((c) => c.id !== "c9"), { kind: "run", id: "c10", at: min(-1), event: "ended" }],
      };
    }
  }
}
