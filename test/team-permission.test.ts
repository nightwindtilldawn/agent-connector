// Who may write to whom, asked again after the look at a recipient's folder (docs/adr/0007-team-coordination-loop.md,
// "A look before a handoff is a wait"; docs/team.md, "Pausing"). In a project with Team on the engine looks at a
// session's folder before it hands anything over to it, which takes time. Whatever changes meanwhile, the message that
// waited must be answered as the same message sent right after is. The table holds that for each kind of sender. The
// engine is the one src/compose.ts composes, and the look is its own.
// The second table, at the end, is every way a turn can begin while a run is open, and what each of the run's pause,
// Pause all, its turn limit, billing, permission, Team's setting and the run's end makes of it: before it, and between
// the decision and the handoff.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import type { SendResult } from "../src/messaging/messenger.ts";
import { TEAM_REFUSALS } from "../src/team-runs.ts";
import { Billing } from "../src/billing.ts";
import { engine, LEAD, OTHER, REVIEWER, type Setup, TEAM_LEADER, task, WORKER, WORKER2 } from "./team-engine.ts";

const UNREACHABLE = /^That session isn't one this session can reach\.$/;
const UNCHECKED = /^That session couldn't be checked now\. Try again shortly\.$/;
const REVOKED = /revoked/;
/** What a message is answered with: it goes, the owner is asked first, or it is refused in these words. */
type Answer = "goes" | "asks" | RegExp;

interface Case {
  s: Setup;
  /** The recipient, in the project of the stage, where Team is on and a run is open. */
  to: string;
  /** The project the sending session (OTHER) is in, which may write to the recipient's. */
  own: string;
  /** Unrelated projects: nobody may write there, or OTHER's project may (`allowed`). With an open run, or without one. */
  plain: string;
  run: string;
  allowedPlain: string;
  allowedRun: string;
  /** Another project whose sessions may write to the recipient's, and a folder in no project. */
  writer: string;
  nowhere: string;
}

/** The table: what changes during the look, and what a session's, the owner's and the engine's own message comes to. */
const CHANGES: Record<string, { change: (c: Case) => unknown; session: Answer; owner: Answer; engine: "goes" | "stays"; asksReply?: true }> = {
  nothing: { change: () => {}, session: "goes", owner: "goes", engine: "goes" },
  "the recipient moves within its project": { change: ({ s, to }) => s.opens(to, join(s.folder, "sub")), session: "goes", owner: "goes", engine: "goes" },
  "the recipient moves to another project": { change: ({ s, to, plain }) => s.opens(to, plain), session: UNREACHABLE, owner: "goes", engine: "stays" },
  "the recipient moves to another project with a run": { change: ({ s, to, run }) => s.opens(to, run), session: UNREACHABLE, owner: "goes", engine: "stays" },
  "the recipient moves to a project the sender may write to": {
    change: ({ s, to, allowedPlain }) => s.opens(to, allowedPlain),
    session: "goes",
    owner: "goes",
    engine: "stays",
  },
  "the recipient moves to a project the sender may write to, with a run": {
    change: ({ s, to, allowedRun }) => s.opens(to, allowedRun),
    session: "goes",
    owner: "goes",
    engine: "stays",
  },
  "the recipient moves to the sender's own project": { change: ({ s, to, own }) => s.opens(to, own), session: "goes", owner: "goes", engine: "stays" },
  "the recipient leaves every project": { change: ({ s, to, nowhere }) => s.opens(to, nowhere), session: UNREACHABLE, owner: "goes", engine: "stays" },
  "the recipient's folder is known no more": { change: ({ s, to }) => s.unplaces(to), session: UNREACHABLE, owner: "goes", engine: "stays" },
  "the sender moves to another project": { change: ({ s, plain }) => s.opens(OTHER, plain), session: UNREACHABLE, owner: "goes", engine: "goes" },
  "the sender moves to another project that may write there": {
    change: ({ s, writer }) => s.opens(OTHER, writer),
    session: "goes",
    owner: "goes",
    engine: "goes",
  },
  "the sender moves to the recipient's project": { change: ({ s }) => s.opens(OTHER, s.folder), session: "goes", owner: "goes", engine: "goes" },
  "the sender leaves every project": { change: ({ s, nowhere }) => s.opens(OTHER, nowhere), session: /isn't in a project/, owner: "goes", engine: "goes" },
  "the pair's approval is taken back": { change: ({ s, to }) => s.projects.revokePair(OTHER, to), session: "asks", owner: "goes", engine: "goes" },
  "the recipient's access is revoked": { change: ({ s, to }) => revoke(s, to), session: UNREACHABLE, owner: UNREACHABLE, engine: "stays" },
  "the sender's access is revoked": { change: ({ s }) => revoke(s, OTHER), session: REVOKED, owner: "goes", engine: "goes" },
  "the agent's access is revoked": {
    change: ({ s }) => s.access.revoke({ kind: "integration", integration: "test" }),
    session: REVOKED,
    owner: UNREACHABLE,
    engine: "stays",
  },
  "the recipient turns out to work for another session": {
    change: ({ s, to }) => subordinate(s, to),
    session: UNREACHABLE,
    owner: UNREACHABLE,
    engine: "stays",
  },
  "the sender turns out to work for another session": {
    change: ({ s }) => subordinate(s, OTHER),
    session: /subordinate agent/,
    owner: "goes",
    engine: "goes",
  },
  "whether the recipient works for another session can't be told any more": {
    change({ s, to }) {
      const told = s.integrations.participation.bind(s.integrations);
      s.integrations.participation = (agent, id) => (`${agent}:${id}` === to ? { ok: false, unavailable: true, reason: "Its log is gone." } : told(agent, id));
    },
    session: UNCHECKED,
    owner: UNCHECKED,
    engine: "stays",
  },
  "agent messaging is switched off": {
    change: ({ s }) => s.messaging.policy.update({ enabled: false }),
    session: /turned off/,
    owner: "goes",
    engine: "stays",
  },
  "the project's rule is taken back": {
    change: ({ s, own }) => assert.ok(s.projects.removeDirection(own, s.project)),
    session: UNREACHABLE,
    owner: "goes",
    engine: "goes",
  },
  "the project's rule lets no answer back any more, and one is asked for": {
    change: ({ s, own }) => s.projects.allow(own, s.project, false),
    session: /couldn't be delivered back/,
    owner: "goes",
    engine: "goes",
    asksReply: true,
  },
  "Team is switched off": { change: ({ s }) => s.workClaims.setSettings(s.project, { team: "off" }), session: "goes", owner: "goes", engine: "stays" },
  "everything is paused": {
    change: ({ s }) => s.teamRuns.pauseAll(),
    session: new RegExp(`^${TEAM_REFUSALS.pausedAll.slice(0, 20)}`),
    owner: "goes",
    engine: "stays",
  },
};

const idOf = (session: string) => session.slice("test:".length);
const subordinate = (s: Setup, session: string) => s.db.prepare("UPDATE sessions SET parent = 'test:another' WHERE key = ?").run(session);
const revoke = (s: Setup, session: string) => s.access.revoke({ kind: "session", agent: "test", sessionId: idOf(session) });

/** The stage with its other projects, a run in the recipient's project, and OTHER in its own, in a pair the owner approved. */
async function stage(to: string): Promise<Case> {
  const s = await engine();
  assert.equal(s.messaging.policy.update({ firstContactApproval: true }).ok, true);
  const place = (name: string) => join(s.folder, "..", name);
  const project = (name: string) => {
    s.opens(OTHER, place(name));
    const registered = s.projects.register(place(name));
    assert.ok(registered.ok);
    return registered.root;
  };
  const [plain, run, allowedPlain, allowedRun, writer, own] = ["plain", "run", "allowed", "allowed-run", "writer", "own"].map(project) as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  for (const at of [run, allowedRun]) {
    s.workClaims.setSettings(at, { mode: "ask", team: "ask" });
    await s.moves(WORKER2, at);
    s.teamRuns.start(at, { goal: "Another.", leader: (await s.workClaims.designate(at, WORKER2, TEAM_LEADER)).designation });
  }
  for (const [a, b] of [
    [own, s.project],
    [writer, s.project],
    [own, allowedPlain],
    [own, allowedRun],
  ])
    s.projects.allow(a!, b!);
  s.projects.approvePair(OTHER, to);
  s.start();
  return { s, to, own, plain, run, allowedPlain, allowedRun, writer, nowhere: place("nowhere") };
}

/** From now on `change` happens once: when the engine has looked at the recipient's folder, before it goes on. Says whether it has. */
function duringLook({ s, to }: Pick<Case, "s" | "to">, change: () => unknown) {
  const look = s.integrations.beforeHandoff!;
  let changed = false;
  s.integrations.beforeHandoff = (agent, session) => {
    const made = look(agent, session);
    if (`${agent}:${session}` !== to || changed) return made;
    return made?.then(async (seen) => {
      assert.deepEqual(seen, [true], "the engine's own look was made");
      assert.equal(sentTo(s, to), 0);
      changed = true;
      await change();
      return seen;
    });
  };
  return () => changed;
}
const sentTo = (s: Setup, session: string) => s.dispatched.filter((d) => d.to === session).length;

let keys = 0;
/** A session's message, from the folder it is in now, or the owner's. */
function send(s: Setup, from: string | "owner", to: string, requireReply = false): Promise<SendResult> {
  const session = s.integrations.get("test")!.sessions!;
  const principal: AgentSessionPrincipal | null = from === "owner" ? null : { ...s.principal(from), workspace: session.folderNow!(idOf(from)) ?? null };
  return s.messenger.send({
    from: principal ?? { kind: "user" },
    presenter: from === "owner" ? "user" : from,
    idempotencyKey: `p${++keys}`,
    to: { agent: "test", sessionId: idOf(to) },
    text: "Go on.",
    requireReply,
  });
}

const answered = (r: SendResult): string => (r.state === "queued" ? "goes" : r.state === "held" ? "asks" : r.reason!);
const matches = (r: SendResult, expected: Answer, label: string) =>
  typeof expected === "string" ? assert.equal(answered(r), expected, label) : assert.match(answered(r), expected, label);
const turnOf = (s: Setup, message: string) =>
  s.db.prepare("SELECT r.project, t.state FROM team_turns t JOIN team_runs r ON r.id = t.run WHERE t.message = ?").all(message);

for (const from of ["session", "owner"] as const)
  test(`the ${from}'s message that waited for the look at its recipient's folder is answered as the same one sent right after, whatever changed meanwhile`, async () => {
    for (const [what, row] of Object.entries(CHANGES)) {
      const c = await stage(WORKER);
      const { s, to } = c;
      try {
        const changed = duringLook(c, () => row.change(c));
        const sender = from === "session" ? OTHER : "owner";
        const waited = await send(s, sender, to, row.asksReply);
        assert.ok(changed(), what);
        const sent = sentTo(s, to);
        const fresh = await send(s, sender, to, row.asksReply);
        matches(fresh, row[from], `${what}: sent after it`);
        // One that would ask the owner first can't any more: it was accepted, so it is refused, saying that.
        if (row[from] === "asks") assert.match(waited.reason!, /needs approval/, what);
        else assert.equal(answered(waited), answered(fresh), what);
        if (row[from] === "goes") {
          assert.equal(sent, 1, what);
          continue;
        }
        assert.deepEqual([waited.state, sent], ["failed", 0], what);
        // Its turn of the run comes back. The owner's message had none.
        const [turn, ...more] = turnOf(s, waited.id!) as Array<{ state: string }>;
        assert.deepEqual([turn?.state, more], [from === "session" ? "returned" : undefined, []], what);
      } finally {
        await s.close();
      }
    }
  });

test("a message whose recipient moved during the look to a project its sender may write to counts in the run there, as one sent right after does", async () => {
  const c = await stage(WORKER);
  const { s, to } = c;
  try {
    duringLook(c, () => s.opens(to, c.allowedRun));
    const [waited, fresh] = [await send(s, OTHER, to), await send(s, OTHER, to)];
    const used = (r: SendResult) =>
      (turnOf(s, r.id!) as Array<{ project: string; state: string }>).filter((t) => t.project === c.allowedRun).map((t) => t.state);
    assert.deepEqual([used(waited), used(fresh)], [["used"], ["used"]]);
  } finally {
    await s.close();
  }
});

test("a wake-up that waited for the look at its recipient's folder goes only where a new one would, whatever changed meanwhile", async () => {
  for (const [what, row] of Object.entries(CHANGES)) {
    const c = await stage(LEAD);
    const { s, to } = c;
    try {
      const changed = duringLook(c, () => row.change(c));
      await s.tick();
      assert.ok(changed(), what);
      assert.equal(sentTo(s, to), row.engine === "goes" ? 1 : 0, what);
      if (row.engine === "goes") continue;
      assert.deepEqual(
        s.db
          .prepare("SELECT t.state FROM team_turns t JOIN team_wakes w ON w.message = t.message WHERE w.recipient = ?")
          .all(to)
          .map((t) => t.state),
        ["returned"],
        what,
      );
      // And no new one goes, for as long as that stands.
      for (let i = 0; i < 5; i++) await s.tick();
      assert.equal(sentTo(s, to), 0, what);
    } finally {
      await s.close();
    }
  }
});

test("a message a project's consent let through is asked for that same consent after the look", async () => {
  const takeBack = ({ s }: Case) => {
    for (const { revision } of s.projects.consents.list()) assert.ok(s.projects.consents.remove(revision));
  };
  const give = ({ s }: Case) => assert.ok(s.projects.consents.add(s.projects.consents.preview(s.folder)!.confirmation));
  const rows: Record<string, [change: (c: Case) => unknown, waited: Answer, fresh: Answer]> = {
    nothing: [() => {}, "goes", "goes"],
    "the recipient moves within the project": [({ s, to }) => s.opens(to, join(s.folder, "sub")), "goes", "goes"],
    "the recipient moves to another project": [({ s, to, plain }) => s.opens(to, plain), UNREACHABLE, UNREACHABLE],
    // It has ended, or its client doesn't say: what waited keeps the folder it was allowed from. A new one names its own.
    "where the sender is can't be told any more": [
      ({ s }) => {
        const sessions = s.integrations.get("test")!.sessions!;
        const told = sessions.folderNow!;
        sessions.folderNow = (id) => (id === idOf(OTHER) ? undefined : told(id));
      },
      "goes",
      /isn't in a project/,
    ],
    "the consent is taken back": [takeBack, /consent could not be verified/, "asks"],
    // The one the owner gave since is for new messages. A message that waited never goes by it, as a waiting reply doesn't.
    "the consent is taken back and given anew": [(c) => [takeBack(c), give(c)], /consent could not be verified/, "goes"],
  };
  for (const [what, [change, waited, fresh]] of Object.entries(rows)) {
    const c = await stage(WORKER);
    try {
      c.s.projects.revokePair(OTHER, c.to);
      c.s.db.prepare("DELETE FROM agent_pair_manual").run();
      c.s.opens(OTHER, c.s.folder);
      give(c);
      const changed = duringLook(c, () => change(c));
      matches(await send(c.s, OTHER, c.to), waited, what);
      assert.ok(changed(), what);
      matches(await send(c.s, OTHER, c.to), fresh, `${what}: sent after it`);
    } finally {
      await c.s.close();
    }
  }
});

test("where no look is made, a message that waits for something else goes as before Team, wherever its recipient is by then", async () => {
  const c = await stage(WORKER);
  const { s, to } = c;
  try {
    s.workClaims.setSettings(s.project, { team: "off" });
    assert.equal(s.integrations.beforeHandoff!("test", idOf(to)), undefined);
    s.during.proof = () => {
      s.during.proof = undefined;
      s.opens(to, c.plain);
    };
    // Sent right after it, it is refused. That is how messaging was before Team, and Team changes nothing where it is off.
    assert.deepEqual([answered(await send(s, OTHER, to)), sentTo(s, to)], ["goes", 1]);
    assert.match(answered(await send(s, OTHER, to)), UNREACHABLE);
  } finally {
    await s.close();
  }
});

// ---- every way a turn begins, and what stops it ----

/** What becomes of a delivery: handed over; not now, and once what stopped it is lifted; or never. */
type Fate = "goes" | "waits" | "stops";
interface Stop {
  change: (s: Setup, to: string, run: string) => unknown;
  lift?: (s: Setup, to: string, run: string) => unknown;
  /** By who starts the turn: what comes of it when the change is made before it, and when it is made during the look before the handoff. */
  engine: [before: Fate, during: Fate];
  agent: [before: Fate, during: Fate];
  /** A held message the owner approves, and an answer that waited for get_replies, going as a message. */
  held: [before: Fate, during: Fate];
  answer: [before: Fate, during: Fate];
  owner: [before: Fate, during: Fate];
  /** The app's reply box, where that differs: it isn't agent messaging. */
  box?: [before: Fate, during: Fate];
  /** No run counts a turn that begins after it. */
  noRun?: true;
}
/**
 * What ADR 0007 says. A pause, and Pause all: "deliveries started by agents or the engine are refused for now", and
 * "the owner's own messages work". The limit: "such deliveries are refused for now and wake-ups wait", and a turn "is
 * reserved before a delivery", so one that has its turn goes. Billing: "no gate is skipped", and wake-ups wait. Off:
 * "every rule of 12 December holds exactly as written", and "the engine starts no turn". A run that ends "sends
 * nothing more". A message whose handoff was stopped is over: "nothing is queued to send later" (docs/team.md).
 */
const PAUSED: Pick<Stop, "engine" | "agent" | "held" | "answer" | "owner"> = {
  engine: ["waits", "waits"],
  agent: ["stops", "stops"],
  held: ["waits", "stops"],
  answer: ["waits", "stops"],
  owner: ["goes", "goes"],
};
const NO_RUN: Omit<Stop, "change" | "lift"> = {
  engine: ["stops", "stops"],
  agent: ["goes", "goes"],
  held: ["goes", "goes"],
  answer: ["goes", "goes"],
  owner: ["goes", "goes"],
  noRun: true,
};
const STOPS: Record<string, Stop> = {
  nothing: {
    change: () => {},
    engine: ["goes", "goes"],
    agent: ["goes", "goes"],
    held: ["goes", "goes"],
    answer: ["goes", "goes"],
    owner: ["goes", "goes"],
  },
  "the run is paused": { change: (s, _to, run) => s.teamRuns.pause(run), lift: (s, _to, run) => s.teamRuns.resume(run), ...PAUSED },
  "everything is paused": { change: (s) => s.teamRuns.pauseAll(), lift: (s) => s.teamRuns.resumeAll(), ...PAUSED },
  "the limit is used up": {
    change: (s, _to, run) => s.teamRuns.setLimit(run, s.teamRuns.run(run)!.turnsUsed),
    lift: (s, _to, run) => s.teamRuns.setLimit(run, 100),
    engine: ["waits", "goes"],
    agent: ["stops", "goes"],
    held: ["waits", "goes"],
    answer: ["waits", "goes"],
    owner: ["goes", "goes"],
  },
  "billing refuses its agent": {
    change: (s) => billed(s, "subscription"),
    lift: (s) => billed(s, "provider"),
    engine: ["waits", "waits"],
    agent: ["stops", "stops"],
    held: ["stops", "stops"],
    answer: ["waits", "stops"],
    owner: ["stops", "stops"],
  },
  "its access is revoked": {
    change: revoke,
    lift: (s, to) => s.access.restore({ kind: "session", agent: "test", sessionId: idOf(to) }),
    // Its role and its offers ended with it.
    engine: ["stops", "stops"],
    agent: ["stops", "stops"],
    held: ["stops", "stops"],
    answer: ["stops", "stops"],
    owner: ["stops", "stops"],
    box: ["goes", "goes"],
  },
  "Team is switched off": {
    change: (s) => s.workClaims.setSettings(s.project, { team: "off" }),
    lift: (s) => s.workClaims.setSettings(s.project, { team: "ask" }),
    ...NO_RUN,
  },
  "the run is stopped": { change: (s, _to, run) => s.teamRuns.stop(run), ...NO_RUN },
};

/** The owner's billing setting for the agent: its provider controls its deliveries, or only what is known to be included may be used. */
function billed(s: Setup, mode: "provider" | "subscription") {
  const billing = new Billing(s.db);
  const all = s.integrations.all();
  const rule = { mode, monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };
  const change = { revision: billing.view(all).revision, provider: "test", rule, ...(mode === "provider" && { acceptProviderBilling: true }) };
  assert.equal(billing.change({ kind: "user" }, change, all), undefined);
}

/** One way a turn begins: whose it is, what comes before it, and what starts it. `again`: what starts one that waited, once it may go. */
interface Way {
  by: "engine" | "agent" | "held" | "answer" | "owner" | "box";
  to: string;
  before?: (s: Setup, run: string) => unknown;
  go: (s: Setup, made: any) => unknown;
  again?: (s: Setup, made: any) => unknown;
  /** It differs from the way before it only in what came earlier, so only this is asked of it. */
  only?: string[];
}
const EARLIER = ["nothing", "the run is paused", "the limit is used up"];
const state = (s: Setup, id: string) => s.messenger.journal.get(id)!.state;
const wakes: Pick<Way, "by" | "go"> = { by: "engine", go: (s) => s.tick() };
/** OTHER's message to WORKER, which the owner has to approve first. */
async function toApprove(s: Setup): Promise<string> {
  const { id } = await send(s, OTHER, WORKER);
  assert.equal(state(s, id!), "held");
  return id!;
}
const approves: Pick<Way, "by" | "to" | "go"> = { by: "held", to: WORKER, go: (s, id) => s.messenger.approve(id) };
/** WORKER2 asks OTHER, which answers while WORKER2 is still in its turn. That is over by the time the answer may go. */
async function answers(s: Setup): Promise<string> {
  s.projects.approvePair(WORKER2, OTHER);
  s.busy(WORKER2);
  const asked = await s.messenger.send({
    from: s.principal(WORKER2),
    presenter: WORKER2,
    idempotencyKey: `p${++keys}`,
    to: { agent: "test", sessionId: idOf(OTHER) },
    text: "Which?",
    requireReply: true,
    replyDelivery: "pull",
  } as never);
  assert.equal(asked.state, "queued", asked.reason);
  s.takes(OTHER);
  s.leaves(OTHER);
  s.messenger.follow();
  const reply = { from: s.principal(OTHER), presenter: OTHER, idempotencyKey: `p${++keys}`, to: null, text: "That.", replyTo: asked.id! };
  const { id, reason } = await s.messenger.send(reply as never);
  assert.equal(state(s, id!), "retrievable", reason);
  s.leaves(WORKER2);
  return id!;
}
const WAYS: Record<string, Way> = {
  "a wake-up": { ...wakes, to: LEAD },
  "a wake-up that waited while the engine started again": { ...wakes, to: LEAD, before: (s) => s.restart(), only: EARLIER },
  "a wake-up for work the owner offers again": {
    by: "engine",
    to: WORKER,
    async before(s, run) {
      const { one } = s.idsOf(run) as { one: string };
      await s.quiet();
      await s.call(WORKER, "release_task", { offer: s.offerOf(one) });
      await s.quiet();
      return s.workClaims.runTasks(run)[0]!.listed!.id;
    },
    // The page has nothing to offer again once the run ended: the owner is told so.
    async go(s, item) {
      const [run] = s.teamRuns.list(s.project);
      const offered = s.workClaims.offerAgain(s.idsOf(run!.id).one!, item);
      if (run!.state === "ended") await assert.rejects(offered);
      else await offered;
      await s.tick();
    },
    again: (s) => s.tick(),
  },
  "a session's message": { by: "agent", to: WORKER, go: (s) => send(s, OTHER, WORKER) },
  "a session's message the owner sends again": {
    by: "agent",
    to: WORKER,
    async before(s) {
      s.answers.set(WORKER, "uncertain");
      const { id } = await send(s, OTHER, WORKER);
      assert.equal(state(s, id!), "uncertain");
      s.answers.delete(WORKER);
      return id;
    },
    go: (s, id) => s.messenger.sendAgain(id, `p${++keys}`),
  },
  "a held message the owner approves": { ...approves, before: toApprove },
  "a held message the owner approves again after a pause": {
    ...approves,
    async before(s) {
      const id = await toApprove(s);
      s.teamRuns.pauseAll();
      assert.equal((await s.messenger.approve(id)).state, "held");
      s.teamRuns.resumeAll();
      return id;
    },
    only: EARLIER,
  },
  "an answer that waited for get_replies": { by: "answer", to: WORKER2, before: (s) => answers(s), go: (s) => s.messenger.followPulls() },
  "the owner's message": { by: "owner", to: WORKER, go: (s) => send(s, "owner", WORKER) },
  "the owner's words in the app's reply box": {
    by: "box",
    to: WORKER,
    go: (s) => s.integrations.get("test")!.replies!.send(idOf(WORKER), "Go on."),
  },
};

/** A run in which a turn is used already, and every pair may write except where the owner still has to approve it. */
async function ready(way: Way): Promise<{ s: Setup; run: string; made: unknown }> {
  const s = await engine({
    providerManaged: true,
    relayTools: ["list_tasks", "claim_task", "release_task", "review_task", "propose_plan", "send_message", "get_replies"],
  });
  billed(s, "provider");
  const run = way === WAYS["a wake-up for work the owner offers again"] ? (await s.planned([task("one")])).run : s.start();
  s.teamRuns.setLimit(run, 100);
  for (const to of way.by === "held" ? [REVIEWER] : [REVIEWER, WORKER]) s.projects.approvePair(OTHER, to);
  assert.equal((await send(s, OTHER, REVIEWER)).state, "queued");
  const made = await way.before?.(s, run);
  s.dispatched.length = 0;
  return { s, run, made };
}
const lastMessage = (s: Setup) => Number(s.db.prepare("SELECT COALESCE(MAX(rowid), 0) AS n FROM agent_messages").get()!.n);
/** The turns that count for messages after `since`, or for this one, to anybody or to `to`. */
const counts = (s: Setup, since: number, id: unknown, to?: string) =>
  s.db
    .prepare("SELECT m.to_session, t.state FROM team_turns t JOIN agent_messages m ON m.id = t.message WHERE m.rowid > ? OR m.id = ? ORDER BY m.rowid")
    .all(since, typeof id === "string" ? id : "")
    .filter((t) => t.state !== "returned" && (to === undefined || t.to_session === idOf(to)))
    .map((t) => t.state);

for (const [name, way] of Object.entries(WAYS))
  test(`${name} begins a turn only past a pause, the limit, billing and permission, whether they change before it or right before its handoff`, async () => {
    const wrong: string[] = [];
    for (const [what, stop] of Object.entries(STOPS).filter(([what]) => way.only?.includes(what) ?? true))
      for (const when of [0, 1] as const) {
        const { s, run, made } = await ready(way);
        const { to } = way;
        const label = `${what}, ${when ? "right before the handoff" : "before it"}`;
        try {
          const used = s.teamRuns.run(run)!.turnsUsed;
          const since = lastMessage(s);
          const change = () => stop.change(s, to, run);
          const changed = when ? duringLook({ s, to }, change) : () => true;
          if (!when) await change();
          await way.go(s, made);
          const fate = (way.by === "box" ? (stop.box ?? stop.owner) : stop[way.by])[when];
          const seen = [changed(), sentTo(s, to)];
          // Nothing of it goes by itself while that stands.
          const again = way.again ?? way.go;
          if (fate === "waits") for (let i = 0; i < 2; i++) await again(s, made);
          const still = sentTo(s, to);
          // An answer and a held message were in the ledger before.
          const its = way.by === "held" || way.by === "answer" ? made : undefined;
          const turns = counts(s, since, its, to);
          assert.equal(s.teamRuns.run(run)!.turnsUsed - used, counts(s, since, its).length, label);
          // Once that is lifted, what waited goes, once, and what was stopped doesn't.
          await stop.lift?.(s, to, run);
          if (fate === "waits") for (let i = 0; i < 5 && !sentTo(s, to); i++) await again(s, made);
          for (let i = 0; i < 2; i++) {
            s.messenger.follow();
            await s.messenger.followPulls();
            if (way.by === "engine") await s.tick();
          }
          const goes = fate === "goes";
          // The owner's own is never counted, and an ended run counts nothing more.
          const free = way.by === "owner" || way.by === "box" || (stop.noRun && !when);
          const expected = [[true, goes ? 1 : 0], goes ? 1 : 0, goes && !free ? ["used"] : [], fate === "stops" ? 0 : 1];
          const found = [seen, still, turns, sentTo(s, to)];
          if (JSON.stringify(found) !== JSON.stringify(expected)) wrong.push(`${label} (${fate}): ${JSON.stringify(found)}, not ${JSON.stringify(expected)}`);
        } finally {
          await s.close();
        }
      }
    assert.deepEqual(wrong, []);
  });

test("an answer its requester collects with get_replies begins no turn, so no pause and no limit is asked, and none is counted", async () => {
  for (const [what, stop] of Object.entries(STOPS)) {
    const { s, run } = await ready({ by: "answer", to: WORKER2, go: () => {} });
    try {
      const id = await answers(s);
      const { replyTo } = s.messenger.journal.get(id)!;
      s.busy(WORKER2);
      s.dispatched.length = 0;
      const used = s.teamRuns.run(run)!.turnsUsed;
      await stop.change(s, WORKER2, run);
      const { replies } = await s.messenger.getReplies({ caller: s.principal(WORKER2), messageId: replyTo });
      const revoked = what === "its access is revoked";
      assert.deepEqual([replies.map((r) => r.state), state(s, id)], revoked ? [[], "retrievable"] : [["retrieved"], "retrieved"], what);
      assert.deepEqual([sentTo(s, WORKER2), s.teamRuns.run(run)!.turnsUsed, counts(s, lastMessage(s), id)], [0, used, []], what);
    } finally {
      await s.close();
    }
  }
});
