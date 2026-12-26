// Part 2 of 3. This was one file, split by running time so that CI runs the parts side by side: 2 more are
// beside it (test/team-work.test.ts is the first), and what they share is in test/team-work-setup.ts.
// Team, milestone 5 (docs/adr/0007-team-coordination-loop.md, "Assignment and completion"; docs/team.md): a run's
// tasks reserved for the sessions its plan names, the one offer the engine makes for each, claims that accept it with
// no card, proposals reserved for their named reviewer, completion by the project's rule, and what goes to the owner.
// These tests hold that a chain of dependent tasks moves on with no act of the owner's, that every restriction holds
// at every revision while what the engine does by itself needs the approved one, that a completion names the rule and
// never the owner, and that nothing outside a run is decided differently than before.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { TeamTaskView } from "../src/api-types.ts";
import { ClaimError } from "../src/working-errors.ts";
import { composeTeam } from "../web/src/team-compose.ts";
import type { TeamPageData, TeamTask } from "../web/src/team-contract.ts";
import {
  asideAs,
  blockedAs,
  changedText,
  heldFor,
  type Need,
  needs,
  needsOwner as markSays,
  stoppedAs,
  taskActs,
  waitsAs,
  wakeRows,
  whyYours,
} from "../web/src/team-view.ts";
import { REVIEWS, HOUR, LEAD, W1, W2, REV, REV2, OUT, task, setup, ownerActs } from "./team-work-setup.ts";

/** Numbers that look random and are the same on every run: a failure names its seed. */
function seeded(seed: number) {
  let x = seed * 2654435761 + 1;
  const next = () => {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x6d2b79f5) | 0;
    return ((x ^ (x >>> 13)) >>> 0) / 4294967296;
  };
  return { next, pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] };
}

/** Set aside by the owner's own edit, or out of the run's project. */
const setAside = (v: TeamTaskView) => !v.applies || (v.status !== "open" && v.status !== "done");
const ASIDE_WHY = "The owner set it aside: nothing of it goes on until it is open in the project again, and what can be done with it is named then.";
const DONE_WHY = "It is done: nobody is asked to do or to review it.";

/**
 * What the engine lets the owner do that `can` doesn't name, each with when and why it isn't named: everything else it
 * lets through has to be named. `idle`: it changes nothing then, which is looked into too.
 */
const UNNAMED: Array<{ act: string; when: (v: TeamTaskView) => boolean; why: string; idle?: true }> = [
  { act: "edit-task", when: () => true, why: "A task's own record is always the owner's to edit. It is named where that is what settles it." },
  { act: "stop-run", when: () => true, why: "The run has its own control for it. It is named for a task that keeps the run from ending." },
  { act: "approve-task", when: (v) => v.approvedRevision === v.revision, why: "It is approved as it stands.", idle: true },
  { act: "confirm", when: (v) => v.proposal?.state === "confirmed", why: "It was confirmed: the same answer again.", idle: true },
  { act: "decline", when: (v) => v.proposal?.state === "declined", why: "It was declined: the same answer again.", idle: true },
  { act: "end-claim", when: (v) => v.claim?.state !== "active", why: "That claim has ended.", idle: true },
  { act: "release", when: (v) => v.reservedFor === null, why: "It is reserved for nobody.", idle: true },
  { act: "offer-again", when: (v) => v.listed?.reason === "scope-unavailable", why: "Nobody could accept it before its part of the project is there again." },
  {
    act: "give-role",
    when: (v) => v.proposal?.state !== "pending" || v.approvedRevision !== v.revision,
    why: "No review waits for the role. It can be given in the project's settings at any time.",
  },
  {
    act: "give-role",
    when: (v) => v.listed?.reason === "reviewer-cannot-review" && v.listed.last === "no-tool",
    why: "The role alone wouldn't let it review: its client isn't given the tool.",
  },
  ...["approve-task", "decline", "end-claim", "delegate-task", "name-worker", "release", "name-reviewer"].map((act) => ({
    act,
    when: setAside,
    why: ASIDE_WHY,
  })),
  ...["name-worker", "release", "name-reviewer"].map((act) => ({ act, when: (v: TeamTaskView) => v.status === "done", why: DONE_WHY })),
];
/** What `can` names and the engine refuses, each with when and why. */
const REFUSED: Array<{ act: string; when: (s: ReturnType<typeof setup>, v: TeamTaskView) => boolean; why: string }> = [
  {
    act: "give-role",
    when: (s, v) => s.listing.get(v.reviewer!) === null,
    why: "Whether a session is open is asked of its app, never while an answer is put together. The page doesn't offer it for one it shows as closed.",
  },
];

/**
 * Who a task that keeps its run open waits for, or null: nobody. Found by doing it, not by asking the engine: the
 * agent whose move it is makes its call and it is accepted, the owner is shown it and does something they are told
 * they can, or it waits for something it states, which is so, and which either ends by itself or is shown to the
 * owner in time.
 */
async function waitsFor(s: ReturnType<typeof setup>, run: string, v: TeamTaskView): Promise<string | null> {
  const accepted = async (session: string, name: string, args: Record<string, unknown>) => (await s.pretend(() => s.call(session, name, args))).ok === true;
  const acts = ownerActs(s, run, v);
  const owners = async () => {
    for (const act of v.can)
      if (act !== "stop-run")
        try {
          await s.pretend(async () => acts[act]());
          return true;
        } catch {}
    return false;
  };
  if (v.listed && (await owners())) return "owner";
  const claim = v.claim?.state === "active" ? v.claim : null;
  const proposal = v.proposal?.state === "pending" ? v.proposal : null;
  const proposes = () =>
    accepted(claim!.session, "report_progress", { claim: claim!.id, proposal: { revision: v.revision, evidence: [{ label: "check", ref: "x" }] } });
  if (v.offer?.state === "pending" && (await accepted(v.offer.to, "claim_task", { task: v.task, offer: v.offer.id }))) return "worker: an offer";
  if (claim && !proposal && (await proposes())) return "worker: its claim";
  if (claim && proposal) {
    if (v.reviews.filter((r) => r.counts).at(-1)?.verdict === "changes-requested" && (await proposes())) return "worker: changes";
    const roles = s.rows("SELECT id FROM work_designations WHERE session = ? AND state = 'live'", v.reviewer ?? "");
    // It is woken for the proposal, and its call is accepted.
    if (v.reviewer && s.owes(run, v.task, "review-ready", v.reviewer))
      for (const { id } of roles) if (await accepted(v.reviewer, "review_task", { designation: id, proposal: proposal.id })) return "reviewer: a proposal";
  }
  if ((v.needsOwner.length || v.approvedRevision !== v.revision) && (await owners())) return "owner";
  // What it says it waits for: how it would be once that is over, and what the owner is shown if it never is.
  const then = (what: () => unknown, again?: () => unknown) =>
    s.pretend(async () => {
      await what();
      for (let i = 0; i < 2; i++) {
        await again?.();
        s.claims.sweep();
        await s.claims.teamSettled();
      }
      return s.view(run, v.task);
    });
  const shown = async (ms: number) => {
    const later = await then(
      () => {},
      () => s.pass(ms),
    );
    return !!later.listed || later.needsOwner.length > 0;
  };
  const task = s.ws.task(v.task)!;
  // One that was cancelled is never done: waiting for it is no wait that ends.
  const comesAfter = task.dependencies.map((d) => s.ws.task(d)?.status ?? "cancelled");
  if (v.waits === "dependency-not-done") return comesAfter.some((x) => x !== "done") && !comesAfter.includes("cancelled") ? "wait: a dependency" : null;
  if (v.waits === "room") {
    const [claims, offers] = [
      s.rows("SELECT id FROM work_claims WHERE session = ? AND state = 'active'", v.reservedFor!),
      s.rows("SELECT id FROM work_offers WHERE session = ? AND state = 'pending'", v.reservedFor!),
    ];
    const free = await then(() => {
      s.listing.delete(v.reservedFor!); // whether it is there is another wait, once there is room
      for (const c of claims) s.claims.revokeClaim(c.id);
      for (const o of offers) s.claims.withdrawOffer(o.id);
    });
    return free.offer?.to === v.reservedFor && free.offer?.state === "pending" ? "wait: room" : null;
  }
  if (v.waits === "session-unread") {
    const there = await then(() => s.listing.delete(v.reservedFor!));
    // Offered then, or another of its tasks was offered first and it waits for room.
    return (there.offer?.state === "pending" || there.waits === "room") && (await shown(HOUR)) ? "wait: its session" : null;
  }
  if (v.waits === "history") {
    const read = await then(() => {
      s.unread.clear();
      s.broken.clear();
    });
    return (read.status === "done" || read.needsOwner.length || read.listed) && (await shown(25 * HOUR)) ? "wait: a log" : null;
  }
  return null;
}

/**
 * The owner's page of a run as it stands, put together by the page itself from the engine's answers. Nothing wakes
 * anybody here: for each session the run asks for something, the wake-up is what the engine would have, held where the
 * session's agent doesn't list it (TeamWakes.client).
 */
function pageOf(s: ReturnType<typeof setup>, run: string): TeamPageData {
  const closed = (session: string) => s.listing.has(session) && !(s.listing.get(session) as { workspace?: string } | null)?.workspace;
  const asked = s.claims.owes(run).filter((o) => o.stop === null);
  const wakes = [...new Set(asked.map((o) => o.session))].map((session) => ({
    id: `wake:${session}`,
    run,
    recipient: session,
    causes: asked.filter((o) => o.session === session).map((o) => ({ reason: o.reason, subject: o.subject, task: o.task, at: 0 })),
    state: "waiting" as const,
    hold: closed(session) ? ("closed" as const) : null,
    heldBy: null,
    messageId: null,
    createdAt: 0,
    sentAt: null,
    settledAt: null,
  }));
  return composeTeam(
    {
      board: s.claims.board(true),
      runs: {
        pausedAll: s.runs.pausedAll(),
        runs: s.runs.list(s.P).map((r) => ({
          ...r,
          ...s.runs.record(r.id),
          tasks: s.runs.tasks(r.id),
          work: s.claims.runTasks(r.id),
          leaderLacks: s.runs.leaderLacks(r.id),
          planBlocked: s.runs.planBlocked(r.id),
          planStalled: s.claims.planStalled(r.id),
        })),
      },
      plans: null,
      workstreams: s.plans.workstreams(s.P),
      wakes: { wakes, unsent: [], billing: [] },
      projectWakes: [],
      messaging: true,
      candidates: [],
      updates: null,
      unlisted: [],
      talks: {},
    },
    {
      project: s.P,
      sessions: [LEAD, W1, W2, REV, REV2, OUT].map((key) => ({
        key,
        agent: key.split(":")[0],
        title: key.split(":")[1],
        state: closed(key) ? ("closed" as const) : ("idle" as const),
        working: false,
      })),
      placed: new Map(s.streams.snapshot().tasks.map((t) => [t.task, t.workstream])),
      requests: [],
      agentName: (id) => id,
    },
  );
}

/** What the owner does about something, as the page's sentences name it. */
const TO_DO = /\b(accept|answer|approve|ask|confirm|decline|delegate|drop|end|make|name|offer|open|put|reopen|restore|set|settle|stop)\b/i;
/** What a card says of its reason, by the functions the card itself is drawn with. */
const cardSays = (data: TeamPageData, t: TeamTask, need: Need): string => {
  if (need.kind === "session") return heldFor(data, data.wakes!.find((w) => w.id === need.wake)!).says;
  if (need.kind === "blocker") return blockedAs(data, t);
  if (need.kind === "aside") return asideAs(data, t)?.says ?? "";
  if (need.kind === "changed") return changedText(data, t);
  if (need.kind === "stopped") return stoppedAs(data, t)?.says ?? "";
  if (need.kind === "confirm") return whyYours(data, t).join(" ");
  if (need.kind === "asks") return "A claim or an offer waits for your answer in Plan.";
  return need.kind === "late" ? markSays("late-change") : markSays(need.kind);
};

/**
 * How the page accounts for a task that keeps its run open, or null: it stands still, and the owner can't tell. A card
 * under "Needs you" that says what to do or has the control for it, a wait whose end is stated, or a session that was
 * just asked and is there.
 */
function accountedFor(s: ReturnType<typeof setup>, run: string, data: TeamPageData, id: string): string | null {
  const t = data.tasks.find((x) => x.id === id)!;
  assert.equal(t.settling, false, "the board and the run agree about it");
  const cards = needs(data, null).filter((n) =>
    n.kind === "session" ? data.wakes!.find((w) => w.id === n.wake)!.causes.some((c) => c.task === id) : "task" in n && n.task === id,
  );
  for (const card of cards) {
    const says = cardSays(data, t, card);
    assert.ok(says && !/undefined|no words for/.test(says), `${card.kind}: ${says}`);
    if (!TO_DO.test(says) && !taskActs(data, t).length) return null;
  }
  if (cards.length) return `card: ${cards[0].kind}`;
  const waits = waitsAs(data, t);
  if (waits) return /\b(once|in a moment)\b/.test(waits) ? "wait" : null;
  // Asked, or asked as soon as it has room or may write again: Run status has the wake-up, on its way.
  const asked = s.claims.owes(run, id).find((o) => o.stop === null || o.stop.how === "later");
  if (!asked) return null;
  return asked.stop !== null || wakeRows(data).some((r) => r.id === `wake:${asked.session}` && r.value === "Goes out next") ? "session" : null;
}

test("an open run always has work an agent can do, something the owner is shown or a stated wait, whatever anyone did", async () => {
  const seen = new Set<string>();
  const full = Array.from({ length: 20 }, (_, i) => ({ label: `earlier ${i}`, ref: `ref ${i}` }));
  const doable = new Set<string>();
  const excepted = new Set<string>();
  // Five kinds of sequences: anyone's acts, what keeps a reviewer away, what can't be read or was suspended, a
  // completion the plan leaves to the owner, who clears every other reason and never that one, and what is outside the
  // run: a task it depends on, a workstream, the project's folder, a closed session.
  const seeds = [1, 41, 61, 81, 101].flatMap((from) => Array.from({ length: 12 }, (_, i) => from + i));
  for (const seed of seeds) {
    const { next, pick } = seeded(seed);
    const s = setup();
    // The last ones start with something that can't be read: whether a session is there, or a log.
    const unread = seed > 60 && seed <= 80 ? (seed % 2 ? "session" : "log") : null;
    if (unread === "session") s.listing.set(W1, { unavailable: true });
    const outer = seed > 100;
    const kept = (seed > 80 && !outer) || next() < 0.3;
    const { run, ids } = await s.begin(
      [
        task("a", kept ? { ownerOnly: true } : {}),
        task("b", { agent: next() < 0.3 ? null : W2, dependencies: next() < 0.6 ? ["a"] : [] }),
        task("c", { reviewer: next() < 0.2 ? null : REV2, dependencies: next() < 0.6 ? ["b"] : [] }),
      ],
      { limits: { claimsPerSession: pick([1, 2]) }, reviewTrust: pick(["routing", "corroborated"]) },
    );
    // Whose completion the plan leaves to the owner: until they confirm it, or say that the review may complete it.
    const reserved = new Set(kept ? [ids.a] : []);
    const done: string[] = [];
    // An act nothing allows now is refused, and changes nothing.
    const attempt = async (name: string, act: () => unknown) => {
      done.push(name);
      try {
        await act();
      } catch (error) {
        if (!(error instanceof ClaimError) && (error as Error).constructor.name !== "TaskError") throw error;
      }
      await s.claims.teamSettled();
    };
    if (seed > 40 && seed <= 60) await attempt("accept and propose a", async () => s.propose(W1, ids.a, await s.accept(W1, ids.a)));
    if (unread === "log") {
      (seed % 4 ? s.unread : s.broken).add(W1);
      await attempt("approve a with its log unread", async () => s.review(REV, await s.propose(W1, ids.a, await s.accept(W1, ids.a))));
    }
    if (outer) {
      s.ws.create([{ id: "outside", title: "Outside", objective: "Do it.", acceptance: ["works"], project: s.P }]);
      s.edit("outside", { status: "done", evidence: [{ label: "check", ref: "by hand" }] });
      const evidence = seed % 4 === 1 ? full : [];
      await attempt("a comes after one outside", () => s.runs.approveTask(ids.a, s.edit(ids.a, { dependencies: ["outside"], evidence }).revision));
      await attempt("offer again a", () => s.offerAgain(run, ids.a));
      if (evidence.length && s.pendingOffer(ids.a))
        await attempt("propose a with no room for its evidence", async () => s.propose(W1, ids.a, await s.accept(W1, ids.a)));
      if (seed % 2 === 0 && s.pendingOffer(ids.a)) {
        await attempt("propose a, its reviewer's role taken away and its session closed", async () => {
          await s.propose(W1, ids.a, await s.accept(W1, ids.a));
          s.claims.removeDesignation(s.rows("SELECT id FROM work_designations WHERE session = ? AND state = 'live'", REV)[0].id);
          s.listing.set(REV, null);
        });
      }
    }
    let known = "";
    for (let step = 0; step < 25; step++) {
      const key = seed > 80 && next() < 0.7 ? "a" : pick(["a", "b", "c"] as const);
      const id = ids[key];
      const v = s.view(run, id);
      const claim = v.claim?.state === "active" ? v.claim : null;
      const acts: Record<string, () => unknown> = {
        accept: async () => {
          const offer = s.pendingOffer(id);
          if (offer) await s.call(offer.session, "claim_task", { task: id, offer: offer.id });
          else await s.call(v.reservedFor ?? OUT, "claim_task", { task: id });
        },
        propose: () => claim && s.propose(claim.session, id, claim.id, pick([["src/x.ts"], ["src/billing.ts"]])),
        "propose without a report": () =>
          claim && s.call(claim.session, "report_progress", { claim: claim.id, proposal: { revision: v.revision, evidence: [{ label: "check", ref: "x" }] } }),
        block: () => claim && s.call(claim.session, "report_progress", { claim: claim.id, progress: "blocked", blocker: "Waiting." }),
        release: () => claim && s.call(claim.session, "release_task", { claim: claim.id, reason: "Not now." }),
        approve: () => v.proposal?.state === "pending" && s.review(v.reviewer ?? REV, v.proposal.id),
        "ask for changes": () => v.proposal?.state === "pending" && s.review(v.reviewer ?? REV, v.proposal.id, "changes-requested"),
        "reviewer at routing trust": () => s.trust.set(v.reviewer ?? REV, pick(["routing", "corroborated"])),
        rename: () => s.edit(id, { title: `Name ${step}` }),
        "set status": () =>
          s.edit(id, pick([{ status: "cancelled" }, { status: "in_progress" }, { status: "blocked", blocker: "A part." }, { status: "open", blocker: null }])),
        "done by hand": () => s.edit(id, { status: "done", blocker: null, evidence: [{ label: "check", ref: "by hand" }] }),
        reopen: () => s.edit(id, { status: "open", blocker: null }),
        move: () => s.edit(id, { project: pick([null, s.P]) }),
        "approve as it stands": () => s.runs.approveTask(id, s.ws.task(id)!.revision),
        "end the claim": () => claim && s.claims.revokeClaim(claim.id),
        decline: () => v.proposal?.state === "pending" && s.claims.decideProposal(v.proposal.id, false),
        confirm: () => v.proposal?.state === "pending" && s.claims.confirmProposal(v.proposal.id, v.proposal.shown),
        "offer again": () => s.offerAgain(run, id),
        "clear one reason": () => {
          const others = v.needsOwner.filter((r) => r !== "plan");
          if (seed > 80 && !outer && !others.length) return;
          const reason = seed > 80 && !outer ? pick(others) : v.needsOwner.length ? pick(v.needsOwner) : "plan";
          s.claims.clearMark(id, v.mark, reason);
          if (reserved.has(id) && reason !== "plan") seen.add("reserved: another reason cleared");
          if (reason === "plan") reserved.delete(id);
        },
        "name a worker": () => s.runs.setAgent(id, pick([W1, W2, null])),
        "name a reviewer": () => s.runs.setReviewer(id, pick([REV, REV2, null])),
        "session gone": () => (s.listing.has(W2) ? s.listing.delete(W2) : s.listing.set(W2, null)),
        "a day goes by": () => s.pass(25 * HOUR),
      };
      // What can keep a named reviewer from its review: in sequences of their own, which start with a proposal waiting.
      const reviewer: Record<string, () => unknown> = {
        "take a role away": () => {
          const [d] = s.rows("SELECT id FROM work_designations WHERE session = ? AND state = 'live'", pick([REV, REV2]));
          if (d) s.claims.removeDesignation(d.id);
        },
        "give a role": () => s.claims.designate(s.P, pick([REV, REV2]), REVIEWS),
        "reviewer's access": () => (next() < 0.5 ? s.access.revoke : s.access.restore).call(s.access, { kind: "session", agent: "gamma", sessionId: "rev" }),
        "sessions related": () => (s.relation.now = pick(["none", "related", "unknown"])),
      };
      if (seed > 40 && seed <= 60 && next() < (v.proposal?.state === "pending" ? 0.6 : 0.1)) {
        const trouble = pick(Object.keys(reviewer));
        await attempt(trouble, reviewer[trouble]);
      }
      // What a part of the project goes through, and what can't be read: in sequences of their own too.
      const stream = s.rows("SELECT id FROM workstreams WHERE project = ?", s.P)[0].id as string;
      const troubles: Record<string, () => unknown> = {
        "delegate to a part": () => s.ws.transaction(() => s.claims.delegateWithin(id, stream, "root-identity", s.clock())),
        "suspend the part": () => s.ws.transaction(() => s.claims.suspendProject(s.P, "suspended")),
        "a role in the part": async () =>
          s.claims.applyScope(s.claims.previewScope({ kind: "grant", project: s.P, scope: stream, role: REVIEWS, session: v.reviewer ?? REV } as never).token),
        "approve what changed": () => s.runs.approveTask(id, s.ws.task(id)!.revision),
        "suspended and approved as it stands": () => {
          s.ws.transaction(() => {
            s.claims.delegateWithin(id, stream, "root-identity", s.clock());
            s.claims.suspendProject(s.P, "suspended");
          });
          s.runs.approveTask(id, s.ws.task(id)!.revision);
        },
        "a log unread": () => (s.unread.has(W1) ? s.unread.clear() : s.unread.add(W1).add(W2)),
        "a log that can't be read": () => (s.broken.has(W1) ? s.broken.clear() : s.broken.add(W1).add(W2)),
        "a session that can't be asked": () => {
          const who = pick([W1, W2]);
          if (!s.listing.delete(who)) s.listing.set(who, { unavailable: true });
        },
      };
      if (seed > 60 && seed <= 80 && next() < 0.45) {
        const trouble = pick(Object.keys(troubles));
        await attempt(`${trouble} ${key}`, troubles[trouble]);
      }
      const around: Record<string, () => unknown> = {
        "the task outside": () => s.edit("outside", pick([{ status: "cancelled" }, { status: "open" }, { status: "done" }])),
        "no room for evidence": () => s.runs.approveTask(id, s.edit(id, { evidence: full }).revision),
        "the project's folder": () => (s.folder.identity = s.folder.identity ? null : "root-identity"),
        "the workstream": () =>
          s.db
            .prepare(
              "UPDATE workstreams SET (state, archived_at) = (SELECT iif(state = 'active', 'archived', 'active'), iif(state = 'active', 1, NULL)) WHERE id = ?",
            )
            .run(stream),
        "a reviewer's session": () => (s.listing.has(REV) ? s.listing.delete(REV) : s.listing.set(REV, null)),
        "take a role away": reviewer["take a role away"],
        "suspended and approved as it stands": troubles["suspended and approved as it stands"],
      };
      if (outer && next() < 0.4) {
        const trouble = pick(Object.keys(around));
        await attempt(`${trouble} ${key}`, around[trouble]);
      }
      // Half of them carry the work on, so the sequences get somewhere.
      const onward = ["accept", "propose", "approve", "ask for changes", ...(seed > 80 && !outer ? ["clear one reason"] : [])];
      const name = next() < (seed > 80 && !outer ? 0.9 : 0.5) ? pick(onward) : pick(Object.keys(acts));
      await attempt(`${name} ${key}`, acts[name]);
      // In some, an agent's client isn't given Team's tools for a while: a worker's, then the reviewers'.
      if (seed % 6 === 0 && step % 4 === 3) {
        const agent = (step % 8 === 3 ? (seed % 12 ? W2 : W1) : REV).split(":")[0];
        done.push(`the tools of ${agent}`);
        if (!s.without.delete(agent)) s.without.add(agent);
      }
      // The housekeeping pass comes once a minute: what nobody acts on is found by then. The next ones find nothing
      // new, tell nobody again and take nothing back.
      const passed: string[] = [];
      for (let i = 0; i < 3; i++) {
        s.claims.sweep();
        await s.claims.teamSettled();
        const held = s.rows("SELECT count(*) AS n FROM work_events WHERE action = 'team-held'")[0].n;
        passed.push(JSON.stringify([held, s.raised.length, s.claims.runTasks(run).map((w) => [w.key, w.listed, w.waits, w.needsOwner])]));
      }
      assert.deepEqual([passed[1], passed[2]], [passed[0], passed[0]], `seed ${seed}: ${done.join(", ")}`);
      for (const w of s.claims.runTasks(run))
        if (reserved.has(w.task) && w.status === "done") assert.equal(w.completed?.by, "owner", `seed ${seed}: ${done.join(", ")}: reserved for the owner`);
      if (s.runs.run(run)!.state === "ended") break;
      const views = s.claims.runTasks(run);
      // An act that was refused left everything as it was, and that was looked into then.
      const world = JSON.stringify([
        views,
        [...s.listing],
        [...s.unread],
        [...s.broken],
        [...s.without],
        s.relation.now,
        [...s.trust],
        s.rows("SELECT id FROM work_designations WHERE state = 'live'"),
        s.rows("SELECT * FROM work_task_scopes"),
        s.rows("SELECT state FROM workstreams"),
        s.folder.identity,
        s.ws.task("outside")?.status,
      ]);
      if (world === known) continue;
      known = world;
      const open = views.filter((w) => !(w.status === "done" && w.applies && w.approvedRevision === w.revision));
      const at = `seed ${seed}: ${done.join(", ")}`;
      assert.ok(open.length, `${at}: every task is finished and the run is still open`);
      const page = pageOf(s, run);
      for (const w of open) {
        // What the reviewer would be woken for is what its own list_tasks shows it to review, and nothing else.
        if (w.proposal?.state === "pending" && w.reviewer && w.approvedRevision === w.revision && w.applies && w.status === "open") {
          const shown = (await s.sees(w.reviewer, w.task))?.review;
          const [{ seq }] = s.rows(
            `SELECT max(e.seq) AS seq FROM work_events e JOIN work_reviews v ON v.id = e.review
              WHERE e.action = 'review-verdict' AND e.outcome <> 'refused' AND v.proposal = ? AND v.session = ?`,
            w.proposal.id,
            w.reviewer,
          );
          const [{ cutoff }] = s.rows("SELECT review_cutoff AS cutoff FROM team_run_tasks WHERE task = ?", w.task);
          const answered = seq !== null && (cutoff === null || seq > cutoff);
          const owners = w.needsOwner.includes("disagreement") || w.needsOwner.includes("unassignable");
          // Its tools are played here whether or not its client is given them: without them it isn't woken.
          const toolless = s.without.has(w.reviewer.split(":")[0]);
          assert.equal(
            s.owes(run, w.task, "review-ready", w.reviewer),
            !!shown && !answered && !owners && !toolless,
            `${at}: ${w.key}, ${JSON.stringify([shown ?? null, w.needsOwner])}`,
          );
        }
        // Everything the owner is told they can do is let through, and what they aren't told of is refused, but for what
        // is written down above. Tried once for each kind of state.
        const {
          offer,
          claim,
          proposal,
          reviews,
          listed,
          found,
          rubric: _r,
          mark: _m,
          title: _t,
          revision,
          approvedRevision,
          run: _run,
          task: _task,
          late: _l,
          ...kind
        } = w;
        const state = JSON.stringify([
          kind,
          offer?.state,
          claim?.state,
          claim?.session,
          proposal?.state,
          reviews.map((x) => [x.verdict, x.counts]),
          listed?.reason,
          listed?.last,
          found.length,
          revision === approvedRevision,
          // And what that rests on, from where it is kept: an answer that leaves one of these out is found by it.
          s.ws.task(w.task)!.evidence.length > 15,
          s.ws.task(w.task)!.dependencies.map((d) => s.ws.task(d)?.status),
          s.rows("SELECT scope <> '' AS part, suspended FROM work_task_scopes WHERE task = ?", w.task),
          s.rows("SELECT state FROM workstreams"),
          s.folder.identity,
          s.listing.get(w.reviewer ?? "") === null,
          s.rows("SELECT scope <> '' AS part FROM work_designations WHERE session = ? AND state = 'live' ORDER BY id", w.reviewer ?? ""),
        ]);
        if (!doable.has(state)) {
          doable.add(state);
          const acts = ownerActs(s, run, w);
          for (const act of Object.keys(acts)) {
            const before = JSON.stringify(s.claims.runTasks(run));
            let changed = false;
            const refused = await s
              .pretend(async () => {
                await acts[act]();
                changed = JSON.stringify(s.claims.runTasks(run)) !== before;
              })
              .then(
                () => null,
                (error: Error) => error.message,
              );
            const told = () => `${w.key}, ${JSON.stringify({ ...w, rubric: undefined })}`;
            if (w.can.includes(act)) {
              const known = refused === null ? null : REFUSED.findIndex((x) => x.act === act && x.when(s, w));
              assert.notEqual(known, -1, `${at}: the owner is told they can ${act}, and it is refused (${refused}): ${told()}`);
              if (known !== null) excepted.add(`refused ${known}`);
            } else if (refused === null) {
              const known = UNNAMED.flatMap((x, i) => (x.act === act && x.when(w) ? [i] : []));
              assert.ok(known.length, `${at}: the owner can ${act}, and isn't told so: ${told()}`);
              for (const i of known) {
                excepted.add(`unnamed ${i}`);
                if (UNNAMED[i].idle) assert.ok(!changed, `${at}: ${act} changes something, though: ${UNNAMED[i].why} ${told()}`);
              }
            }
          }
        }
        const who = await waitsFor(s, run, w);
        assert.ok(who, `${at}: nobody has ${w.key}: ${JSON.stringify({ ...w, rubric: undefined })}`);
        seen.add(who);
        // And the owner's page says so, whichever of these it is.
        const said = accountedFor(s, run, page, w.task);
        assert.ok(
          said,
          `${at}: the page says of ${w.key} neither who goes on, nor what it waits for, nor what to do: ${JSON.stringify({ ...w, rubric: undefined })}`,
        );
        seen.add(`page: ${said}`);
        if (w.proposal?.confirmNeeds) seen.add(`confirm: ${w.proposal.confirmNeeds}`);
        if (w.listed) seen.add(`listed: ${w.listed.reason === "reviewer-cannot-review" ? w.listed.last : w.listed.reason}`);
      }
    }
    // Only a read that failed is ever reported.
    assert.deepEqual(
      s.failures.filter((f) => !/can't be read/.test((f as Error).message)),
      [],
    );
    s.db.close();
  }
  for (const kind of [
    "owner",
    "worker: an offer",
    "worker: its claim",
    "worker: changes",
    "reviewer: a proposal",
    "wait: a dependency",
    "wait: room",
    "wait: its session",
    "wait: a log",
    "listed: scope-unavailable",
    "listed: needs-role",
    "listed: not-separate",
    "listed: separation-unknown",
    "listed: access-revoked",
    "listed: worker-cannot-claim",
    "listed: worker-cannot-report",
    "listed: no-tool",
    "listed: dependency-cancelled",
    "confirm: evidence-full",
    "reserved: another reason cleared",
    ...["session", "blocker", "aside", "changed", "stopped", "confirm", "unassignable", "disagreement"].map((kind) => `page: card: ${kind}`),
    "page: wait",
    "page: session",
  ])
    assert.ok(seen.has(kind), `the sequences reach: ${kind} (${[...seen].join("; ")})`);
  // An exception that never comes up is none.
  for (const [i, x] of UNNAMED.entries()) assert.ok(excepted.has(`unnamed ${i}`), `it comes up that ${x.act} isn't named: ${x.why}`);
  for (const [i, x] of REFUSED.entries()) assert.ok(excepted.has(`refused ${i}`), `it comes up that ${x.act} is refused: ${x.why}`);
});
