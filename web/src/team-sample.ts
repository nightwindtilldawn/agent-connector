// Made-up data for the Team page, one set for each state it has to show. Used only by the development switch
// (`?team-sample=<state>`, web/src/team-source.ts) and by tests: a page opened without the switch never loads this
// module. Every name, title and sentence here is invented. It exists for pictures of many states at once and for
// tests of the wording; what the page shows of a project is always from the engine.
import type { PlanTask, TeamPlan, TeamRun, TeamTaskView, TeamWake, TurnRecord } from "../../src/api-types.ts";
import type { CriterionClaim, CriterionFinding, PlanCard, TeamEntry, TeamLeader, TeamPageData, TeamSession, TeamTask } from "./team-contract.ts";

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
  "waits-agent",
  "waits-ci",
  "waits-memory",
  "recovering",
  "turn-stuck",
  "circle",
  "ended",
  "stopped",
  "same-names",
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
/** Two sessions of one agent that were given the same long title: only the start of their ids tells them apart. */
const TWINS = ["codex:7f3a9c21-sample-review", "codex:b84e0d56-sample-review"];
const TWIN_TITLE = "Review the changes to the login screen and verify the mobile regression tests";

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
  by: null,
  reviewer,
});

const task = (id: string, title: string, workstream: string, extra: Partial<TeamTask>): TeamTask => ({
  id,
  key: id.slice(2),
  title,
  objective: `${title}.`,
  workstream,
  column: "waiting",
  revision: 1,
  approvedRevision: 1,
  moved: false,
  settling: false,
  dependencies: [],
  agent: extra.holder ?? null,
  holder: null,
  reviewer: null,
  part: null,
  suspended: false,
  needsOwner: [],
  disagreement: extra.needsOwner?.includes("disagreement") ?? false,
  criteria: [],
  blocker: null,
  proposal: null,
  asks: 0,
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

function run(extra: Partial<TeamRun> = {}): NonNullable<TeamPageData["run"]> {
  const of: TeamRun = {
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
  // The run's own record of who led it, as the engine keeps it: one leader, from its start, until it lost it or ended.
  const led = of.leaderSession === null ? of.startedAt : of.endedAt;
  return { ...of, leaders: [{ designation: "designation-sample", session: LEADER, from: of.startedAt, until: led }] };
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
    proposal: { id: "proposal-reset", verdict: null, confirmable: false },
    criteria: [
      criterion("A reset link works for the full 60 minutes in any time zone.", "met", "approved"),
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
    proposal: { id: "proposal-sessions", verdict: "approved", confirmable: true },
    criteria: [criterion("Existing sessions survive the move.", "met", "approved"), criterion("The old table is no longer read.", "met", "approved")],
  }),
  task("t-upload", "Build the photo upload screen", "ws-mobile", {
    column: "blocked",
    holder: MOBILE,
    reviewer: DOCS,
    blocker: "Taking a new picture needs the camera package, and installing it needs your approval. I stopped there and made no other changes.",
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
    proposal: { id: "proposal-retry", verdict: "changes-requested", confirmable: false },
    criteria: [criterion("A failed upload can be retried without choosing the photo again.", "met", "not-met")],
  }),
  task("t-guide", "Check the setup guide", "ws-docs", {
    column: "done",
    holder: null,
    reviewer: LEADER,
    criteria: [criterion("Every step works on a clean computer.", "met", "approved"), criterion("Commands match the current app.", "met", "approved")],
  }),
];

/** What the engine would say of such a task: enough of it for what the page draws. */
function workFor(t: TeamTask, open: boolean): TeamTaskView {
  const live = open && t.column !== "done";
  const marked = t.needsOwner.length > 0;
  const can = [
    ...(live && t.revision !== t.approvedRevision ? ["approve-task"] : []),
    ...(live && t.proposal ? [...(t.proposal.confirmable ? ["confirm"] : []), "decline"] : []),
    ...(live ? (t.holder ? ["end-claim"] : ["name-worker", ...(t.agent ? ["release"] : [])]) : []),
    ...(live ? ["name-reviewer"] : []),
    ...(marked ? ["clear-mark"] : []),
  ];
  return {
    run: "run-sample",
    task: t.id,
    key: t.key,
    title: t.title,
    status: t.column === "done" ? "done" : "open",
    revision: t.revision,
    approvedRevision: t.approvedRevision,
    applies: open,
    reservedFor: t.agent,
    reviewer: t.reviewer,
    needsOwner: t.needsOwner,
    mark: marked ? `mark-${t.id}` : null,
    found: t.needsOwner.includes("sensitive-change")
      ? [
          {
            reason: "sensitive-change",
            why: "files",
            session: t.holder,
            files: [{ path: "db/migrations/0007_sessions.sql", status: "A", concern: "migrations" }],
          },
        ]
      : [],
    phase: t.holder ? "claimed" : "waiting",
    queued: live && !t.holder && t.agent !== null,
    waits: null,
    folder: null,
    listed: null,
    offer: null,
    claim: t.holder ? { id: `claim-${t.key}`, session: t.holder, state: "active", progress: t.blocker ? "blocked" : "in_progress", basis: "plan-offer" } : null,
    proposal: t.proposal
      ? { id: t.proposal.id, by: t.holder ?? AUTH, state: "pending", revision: t.revision, at: min(-18), confirmNeeds: null, shown: `shown:${t.proposal.id}` }
      : null,
    rubric: t.criteria.map((c) => ({
      criterion: c.text,
      latest: c.worker && { status: c.worker, session: t.holder ?? AUTH, at: min(-18) },
      reported: c.worker === "met" ? { status: "met", evidence: [], note: null } : null,
      findings: [],
    })),
    reviews: [],
    sentBack: t.id === "t-retry" ? 2 : 0,
    completed: t.column === "done" ? { by: "rule", at: min(-10) } : null,
    late: null,
    can,
  };
}

const conversation: TeamEntry[] = [
  { kind: "owner", id: "c1", at: min(-48), text: "Get login stable by Friday, and keep the mobile build moving." },
  { kind: "run", id: "c2", at: min(-48), event: "started" },
  { kind: "leader-changed", id: "c3", at: min(-47), to: LEADER },
  {
    kind: "leader-said",
    id: "c4",
    at: min(-46),
    session: LEADER,
    text: "Login comes first. Mobile keeps going alongside it, and the docs only need a review.",
  },
  { kind: "run", id: "c5", at: min(-44), event: "plan-approved" },
  {
    kind: "update",
    id: "c6",
    at: min(-18),
    session: AUTH,
    did: "proposed",
    task: "t-reset",
    workstream: "ws-login",
    summary: "Reset email bug fixed. Ready for review.",
    original: null,
    report: {
      task: {
        revision: 1,
        acceptance: [
          "A reset link works for the full 60 minutes in any time zone.",
          "An expired link shows a clear message.",
          "New tests cover both cases, and all login tests pass.",
        ],
      },
      completion: {
        schema: "report/1",
        revision: 1,
        summary: "Reset email bug fixed. Ready for review.",
        criteria: [
          { index: 0, status: "met", evidence: [0], note: "The server compared local time with UTC." },
          { index: 1, status: "met", evidence: [0] },
          { index: 2, status: "met", evidence: [1] },
        ],
        verification: [{ what: "npm test -- login", result: "passed" }],
        limitations: "Not tried with a real mailbox.",
      },
      evidence: [
        { label: "The check", ref: "reset.ts" },
        { label: "Tests", ref: "reset.test.ts" },
      ],
    },
  },
  {
    kind: "update",
    id: "c7",
    at: min(-17),
    session: MOBILE,
    did: "blocked",
    task: "t-upload",
    workstream: "ws-mobile",
    summary: null,
    original:
      "The photo upload screen is done except for taking a new picture.\nThat needs the camera package, and installing it requires approval.\nI stopped there and made no other changes.",
    report: null,
  },
  {
    kind: "update",
    id: "c8",
    at: min(-15),
    session: DOCS,
    did: "approved",
    task: "t-guide",
    workstream: "ws-docs",
    summary: "Setup guide reviewed. Every step works.",
    original: "I followed the guide from start to finish on a clean computer. Every command matches the current app.",
    report: null,
  },
  {
    kind: "leader-said",
    id: "c9",
    at: min(-6),
    session: LEADER,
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
    heldBy: null,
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
    heldBy: null,
    messageId: null,
    createdAt: min(-9),
    sentAt: null,
    settledAt: null,
  },
];

const turns: TurnRecord[] = [
  { id: 41, session: MOBILE, startedAt: min(-12), endedAt: min(-10), ended: "interrupted", claims: ["claim-retry"], branch: "mobile/retry", commit: "3f9c2ab" },
  { id: 44, session: AUTH, startedAt: min(-3), endedAt: null, ended: null, claims: ["claim-reset"], branch: null, commit: null },
];

const LEADS: TeamLeader = { designation: "designation-sample", session: LEADER, scope: null, lacks: [], leads: true, offers: true };

const card: PlanCard = {
  plan: secondPlan,
  run: run(),
  workstream: { kind: "existing", id: "ws-login", name: "Login fixes" },
  taskIds: { signup: "rsample-signup", "signup-migration": "rsample-signup-migration" },
  sessions: [
    {
      session: AUTH,
      does: ["signup", "signup-migration"],
      reviews: [],
      listed: "yes",
      inProject: true,
      accessRevoked: false,
      trust: "routing",
      trustAt: AT - 600_000,
      trustFrom: "record",
      trustNote: null,
      reviewRole: "none",
      reviewerDesignated: false,
      verdictWouldCount: false,
      cannotActYet: [],
      cannotTell: [],
    },
    {
      session: DOCS,
      does: [],
      reviews: ["signup", "signup-migration"],
      listed: "yes",
      inProject: true,
      accessRevoked: false,
      trust: "corroborated",
      trustAt: AT - 600_000,
      trustFrom: "connection",
      trustNote: null,
      reviewRole: "usable",
      reviewerDesignated: true,
      verdictWouldCount: true,
      cannotActYet: [],
      cannotTell: [],
    },
  ],
  notes: [],
  conflicts: [],
  approvable: true,
  notKnown: "Each call is checked again when it is made. The card can't know that in advance.",
};

function base(): TeamPageData {
  return {
    at: AT,
    project: "C:\\Example\\my-app",
    team: "ask",
    mode: "ask",
    pausedAll: false,
    run: run(),
    runScope: { workstream: null },
    planBlocked: null,
    planless: [],
    planStalled: null,
    leader: LEADS,
    leaders: [LEADS],
    roles: { lead: { id: "sample-lead-role", label: "Team leader" }, review: { id: "sample-review-role", label: "Reviewer" } },
    candidates: [LEADER, AUTH, DOCS],
    holders: [LEADER, DOCS],
    others: [session(MOBILE, "Codex", "Mobile"), session(OLD_LEADER, "Codex", "Earlier lead", { open: false })],
    sessions: [
      session(LEADER, "Claude Code", "Lead the login work"),
      session(AUTH, "Codex", "Auth", { working: true }),
      session(MOBILE, "Codex", "Mobile"),
      session(DOCS, "Claude Code", "Docs and reviews"),
      session(OLD_LEADER, "Codex", "Earlier lead", { open: false }),
    ],
    workstreams: [
      { id: "ws-login", name: "Login fixes", purpose: "Sign-in, sign-up and password reset", hiddenFromAgents: false, archived: false },
      { id: "ws-mobile", name: "Mobile app", purpose: "The phone app's upload screens", hiddenFromAgents: false, archived: false },
      { id: "ws-docs", name: "Docs cleanup", purpose: "Setup and install guides", hiddenFromAgents: false, archived: false },
      { id: "ws-private", name: "Pricing ideas", purpose: "", hiddenFromAgents: true, archived: false },
    ],
    needsPlan: false,
    plans: [firstPlan, secondPlan],
    card: structuredClone(card),
    tasks: structuredClone(tasks),
    conversation: structuredClone(conversation),
    wakes: structuredClone(wakes),
    earlierWakes: [],
    earlier: [],
    unsent: [],
    messaging: true,
    turns: structuredClone(turns),
    unfinished: { turns: structuredClone(turns.filter((t) => t.ended === "interrupted")), more: 0 },
    moreUpdates: 0,
    loops: [],
    moreLoops: false,
    permissions: [{ id: "permission-camera", session: MOBILE, kind: "permission", title: "Bash" }],
    taskStates: {},
    billingHeld: [],
    billing: [
      { agent: "claude", agentName: "Claude Code", reason: null },
      { agent: "codex", agentName: "Codex", reason: null },
    ],
  };
}

/** A run with nothing left open: every task done, nothing proposed, nobody working. */
function quiet(data: TeamPageData): TeamPageData {
  data.plans = data.plans.slice(0, 1);
  data.card = null;
  data.tasks = data.tasks
    .filter((t) => t.workstream !== "ws-mobile")
    .map((t) => ({ ...t, column: "done" as const, holder: null, proposal: null, needsOwner: [], disagreement: false }));
  data.permissions = [];
  data.wakes = [];
  data.turns = [];
  data.unfinished = { turns: [], more: 0 };
  data.sessions = data.sessions.map((s) => ({ ...s, working: false }));
  return data;
}

/** A run that goes on with one task left, which a session holds and isn't at now. Nothing waits for the owner. */
function between(data: TeamPageData): TeamPageData {
  const calm = quiet(data);
  calm.tasks = calm.tasks.map((t) => (t.id === "t-reset" ? { ...t, column: "in_progress", holder: AUTH } : t));
  return calm;
}

/** The page's data in one of its states. Each call returns a fresh copy. */
export function teamSample(state: SampleState): TeamPageData {
  const data = inState(state);
  const open = data.run !== null && data.run.state !== "ended";
  // A state can say more of a task than follows from the task itself.
  return { ...data, taskStates: Object.fromEntries(data.tasks.map((t) => [t.id, { ...workFor(t, open), ...data.taskStates?.[t.id] }])) };
}

function inState(state: SampleState): TeamPageData {
  const data = base();
  switch (state) {
    case "run":
      return data;
    case "no-run":
      return {
        ...data,
        run: null,
        runScope: null,
        plans: [],
        card: null,
        tasks: [],
        conversation: [],
        wakes: [],
        turns: [],
        unfinished: { turns: [], more: 0 },
        permissions: [],
      };
    case "no-leader":
      return {
        ...data,
        leader: null,
        leaders: [],
        run: run({ leader: null, leaderSession: null }),
        unsent: [{ recipient: null, cause: { reason: "task-blocked", subject: "claim-upload", task: "t-upload", at: min(-16) } }],
      };
    case "leader-closed":
      return {
        ...data,
        sessions: data.sessions.map((s) => (s.session === LEADER ? { ...s, open: false, working: false } : s)),
        // What it would be told of waits for it.
        wakes: [
          {
            ...data.wakes![1],
            id: "wake-leader",
            recipient: LEADER,
            causes: [{ reason: "task-blocked", subject: "claim-upload", task: "t-upload", at: min(-16) }],
            hold: "closed",
            createdAt: min(-16),
          },
          ...data.wakes!,
        ],
      };
    case "reappoint":
      return { ...data, leader: { ...LEADS, lacks: ["oversee", "propose"], leads: false }, leaders: [] };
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
        moreUpdates: 46,
      };
    case "same-names":
      return {
        ...data,
        sessions: [...data.sessions, ...TWINS.map((key) => session(key, "Codex", TWIN_TITLE))],
        candidates: [...(data.candidates ?? []), ...TWINS],
      };
    case "nothing":
      return quiet(data);
    case "waits-agent":
      return between(data);
    case "waits-ci": {
      const calm = between(data);
      const held = calm.tasks.find((t) => t.id === "t-reset")!;
      return {
        ...calm,
        taskStates: {
          "t-reset": { ...workFor(held, true), waits: "background", background: { kind: "ci", note: "The login tests on the branch.", until: min(25) } },
        },
      };
    }
    case "waits-memory": {
      const [, held] = data.wakes!;
      return {
        ...between(data),
        wakes: [
          {
            ...held,
            id: "wake-memory",
            recipient: AUTH,
            causes: [{ reason: "work-open", subject: "claim-reset", task: "t-reset", at: min(-4) }],
            hold: "low-memory",
            createdAt: min(-4),
          },
        ],
      };
    }
    case "recovering": {
      const calm = between(data);
      return {
        ...calm,
        run: { ...run(), handoff: "grace" },
        sessions: calm.sessions.map((s) => (s.session === LEADER ? { ...s, open: false } : s)),
      };
    }
    // Its session's client says it is in a turn, and nothing was heard of that turn for long.
    case "turn-stuck": {
      const calm = between(data);
      const held = calm.tasks.find((t) => t.id === "t-reset")!;
      return {
        ...calm,
        sessions: calm.sessions.map((s) => (s.session === AUTH ? { ...s, state: "running" as const } : s)),
        taskStates: { "t-reset": { ...workFor(held, true), listed: { id: "held:41", reason: "turn-quiet", at: min(-12), last: "work-open" } } },
      };
    }
    // Two tasks that wait for each other, under the owner's policy: the leader is asked first, and nothing is listed for the owner.
    case "circle": {
      const calm = between(data);
      calm.tasks = calm.tasks.map((t) =>
        t.id === "t-reset" ? { ...t, column: "blocked", blocker: "I can't finish the email before its new words are written (task texts)." } : t,
      );
      calm.tasks.push(task("t-texts", "Write the words of the reset email", "ws-login", { dependencies: ["t-reset"], agent: DOCS }));
      return calm;
    }
    case "stopped": {
      const left = between(data);
      return {
        ...left,
        run: run({ state: "ended", reason: "stopped", endedAt: min(-1), turnsUsed: 22 }),
        runScope: null,
        conversation: [...left.conversation.filter((c) => c.id !== "c9"), { kind: "run", id: "c10", at: min(-1), event: "ended" }],
      };
    }
    case "ended": {
      const done = quiet(data);
      return {
        ...done,
        run: run({ state: "ended", reason: "completed", endedAt: min(-1), turnsUsed: 22 }),
        runScope: null,
        conversation: [...done.conversation.filter((c) => c.id !== "c9"), { kind: "run", id: "c10", at: min(-1), event: "ended" }],
      };
    }
  }
}
