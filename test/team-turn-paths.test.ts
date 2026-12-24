// Every way a turn can begin while a run is open (docs/team.md, "Pausing"), and what each of the run's pause, Pause all,
// its turn limit, billing, permission, Team's setting and the run's end makes of it: before it, and between the decision
// and the handoff. The engine is the one src/compose.ts composes. What the look before a handoff sees is not of interest
// here, only that it is waited for, so it asks git nothing.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Billing } from "../src/billing.ts";
import { engine, idOf, LEAD, OTHER, REVIEWER, type Setup, task, WORKER, WORKER2 } from "./team-engine.ts";
import { duringLook, nextKey, revoke, send, sentTo } from "./team-handoff.ts";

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
}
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
    idempotencyKey: nextKey(),
    to: { agent: "test", sessionId: idOf(OTHER) },
    text: "Which?",
    requireReply: true,
    replyDelivery: "pull",
  } as never);
  assert.equal(asked.state, "queued", asked.reason);
  s.takes(OTHER);
  s.leaves(OTHER);
  s.messenger.follow();
  const reply = { from: s.principal(OTHER), presenter: OTHER, idempotencyKey: nextKey(), to: null, text: "That.", replyTo: asked.id! };
  const { id, reason } = await s.messenger.send(reply as never);
  assert.equal(state(s, id!), "retrievable", reason);
  s.leaves(WORKER2);
  return id!;
}
const WAYS: Record<string, Way> = {
  "a wake-up": { ...wakes, to: LEAD },
  "a wake-up that waited while the engine started again": { ...wakes, to: LEAD, before: (s) => s.restart() },
  "a wake-up for work the owner offers again": {
    by: "engine",
    to: WORKER,
    async before(s, run) {
      const { one } = s.idsOf(run) as { one: string };
      await s.read(WORKER);
      await s.call(WORKER, "release_task", { offer: s.offerOf(one) });
      await s.read(LEAD);
      // Everyone has read what waited for them, and is seen to be in no turn.
      await s.tick();
      assert.equal(s.causes().filter((c) => c.state === "waiting").length, 0);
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
    go: (s, id) => s.messenger.sendAgain(id, nextKey()),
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
    quickLooks: true,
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
    for (const [what, stop] of Object.entries(STOPS))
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
