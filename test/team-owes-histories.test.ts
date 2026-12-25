// Generated histories of a run on the engine as it is composed (test/team-engine.ts), and one rule for them: a wake-up
// is sent only if, at that very moment, the tool it asks for would let the session do what it is asked for. The tools
// are the ones that say so: at each handoff, and after each act, the call is made in full and taken back. So whatever
// src/team-owes.ts, the wake-ups or the owner's list believe is held against claim_task, report_progress, review_task
// and propose_plan themselves (docs/adr/0007-team-coordination-loop.md, "One answer to what a session owes").
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { CLEARABLE_REASONS, PLAN_SCHEMA, type WakeCause } from "../src/api-types.ts";
import type { Asked } from "../src/team-owes.ts";
import { ClaimError } from "../src/working-errors.ts";
import { WorkspaceSnapshots } from "../src/workspace-snapshots.ts";
import { engine, LEAD, REVIEWER, REVIEWER2, REVIEWS, type Setup, task, WORKER, WORKER2 } from "./team-engine.ts";

// Nobody writes a file in these histories, so git would find the same empty folder each time, in most of the test's own
// time. It isn't asked. What a turn changed is held in test/changes.test.ts and test/team-baselines.test.ts.
mock.method(WorkspaceSnapshots.prototype, "snapshot", async () => "4b825dc642cb6eb9a060e54bf8d69288fbee4904");
for (const reads of ["changed", "paths", "diff"] as const) mock.method(WorkspaceSnapshots.prototype, reads, async () => []);
for (const writes of ["keep", "tidy"] as const) mock.method(WorkspaceSnapshots.prototype, writes, () => {});

/** Numbers that look random and are the same on every run: a failure names its seed. */
function seeded(seed: number) {
  let x = seed * 2654435761 + 1;
  const next = () => {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x6d2b79f5) | 0;
    return ((x ^ (x >>> 13)) >>> 0) / 4294967296;
  };
  return { next, pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]! };
}

/** A call made in full, with everything it writes, and then taken back: the ledger is as it was. */
function trial<T>(s: Setup, call: () => T): T {
  const exec = s.db.exec.bind(s.db);
  const inside: Record<string, string> = { "BEGIN IMMEDIATE": "SAVEPOINT trial", COMMIT: "RELEASE trial", ROLLBACK: "ROLLBACK TO trial; RELEASE trial" };
  exec("BEGIN IMMEDIATE");
  s.db.exec = (sql) => exec(inside[sql] ?? sql);
  try {
    return call();
  } finally {
    delete (s.db as { exec?: unknown }).exec;
    exec("ROLLBACK");
  }
}

let calls = 0;
/** What the session is answered when it does what it is asked for, whole: for a review, taking it and its verdict. */
function done(s: Setup, asked: Asked): { ok: boolean; code?: string } {
  const by = () => ({ principal: s.principal(asked.session), integration: "test", request: `trial-${++calls}` });
  const id = asked.task as string;
  const does: Record<Asked["reason"], () => { ok: boolean; code?: string }> = {
    "plan-requested": () =>
      s.workClaims.proposePlan(by(), {
        run: asked.run,
        designation: s.leader,
        plan: { schema: PLAN_SCHEMA, workstream: { create: { name: "Trial", purpose: "" } }, tasks: [task("trial")] },
      }),
    "task-offered": () => s.workClaims.claim(by(), id, { offer: asked.record }),
    "work-open": () => propose(asked.record),
    "changes-requested": () => propose(String((s.db.prepare("SELECT claim FROM work_reviews WHERE id = ?").get(asked.record) as { claim: string }).claim)),
    "review-ready": () => {
      const taken = s.workClaims.review(by(), { designation: s.reviews.get(asked.session), proposal: asked.record });
      if (!taken.ok) return taken;
      return s.workClaims.review(by(), { review: taken.review, verdict: "approved", findings: [], summary: "Looked." });
    },
  };
  const propose = (claim: string) => {
    const { revision } = s.workingState.task(id)!;
    const report = { revision, criteria: [{ index: 0, status: "met", evidence: [0] }] };
    return s.workClaims.report(by(), { claim, proposal: { revision, evidence: [{ label: "check", ref: "ran it" }], report } });
  };
  return trial(s, does[asked.reason]);
}

/**
 * Whether the last word on a task's waiting proposal is a request for changes, from the ledger's own events: given by
 * the reviewer it names now, since it was named, at an identity the project counts and counted when the verdict was
 * given. The worker's tool can't say this: it takes a new proposal in place of an approved one as well.
 */
function sentBack(s: Setup, id: string): boolean {
  // What the setting was at each event, from the ledger's record of the owner's changes of it: the engine's own
  // record of that (team_review_levels) is what is under test.
  const changes = s.db
    .prepare(
      `SELECT e.seq, json_extract(d.changes, '$.reviewTrust[0]') AS was, json_extract(d.changes, '$.reviewTrust[1]') AS now
         FROM work_policy_decisions d JOIN work_events e ON e.decision = d.id AND e.action = 'policy'
        WHERE json_extract(d.changes, '$.reviewTrust') IS NOT NULL ORDER BY e.seq`,
    )
    .all() as Array<{ seq: number; was: string; now: string }>;
  const now = s.workClaims.settings(s.project).reviewTrust;
  const levelAt = (seq: number) => changes.findLast((c) => Number(c.seq) < seq)?.now ?? changes[0]?.was ?? now;
  const verdicts = s.db
    .prepare(
      `SELECT v.state, v.trust, e.seq FROM work_events e JOIN work_reviews v ON v.id = e.review JOIN work_proposals p ON p.id = v.proposal
         JOIN team_run_tasks t ON t.task = p.task
        WHERE e.action = 'review-verdict' AND e.outcome <> 'refused' AND p.task = ? AND p.state = 'pending'
          AND (t.reviewer IS NULL OR v.session = t.reviewer) AND e.seq > coalesce(t.review_cutoff, 0)
        ORDER BY e.seq DESC`,
    )
    .all(id) as Array<{ state: string; trust: string; seq: number }>;
  const last = verdicts.find((v) => v.trust !== "routing" || (now === "routing" && levelAt(Number(v.seq)) === "routing"));
  return last?.state === "changes-requested";
}

/** Whether the last thing that happened to a claim's task, or was said to its session, is its own report that it is blocked. */
function untouched(s: Setup, claim: string): boolean {
  const last = s.db
    .prepare("SELECT e.at, e.actor, e.outcome FROM work_events e JOIN work_claims c ON c.task = e.task WHERE c.id = ? ORDER BY e.seq DESC LIMIT 1")
    .get(claim) as { at: number; outcome: string };
  const later = s.db
    .prepare("SELECT 1 FROM agent_messages m JOIN work_claims c ON c.session = m.to_agent || ':' || m.to_session WHERE c.id = ? AND m.created_at >= ?")
    .get(claim, last.at);
  return last.outcome === "blocked" && later === undefined;
}

/** How many histories one run of this test makes. More are made by hand, after a change to any of what they hold. */
const HISTORIES = Number(process.env.TEAM_HISTORIES ?? 8);

const ASKS = ["plan-requested", "task-offered", "work-open", "changes-requested", "review-ready"] as const;
const isAsk = (reason: string): reason is Asked["reason"] => (ASKS as readonly string[]).includes(reason);

test("in generated histories a wake-up goes only for what its tool would let the session do right then, and the owner is shown the rest", async () => {
  const seen = new Map<string, number>();
  const saw = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
  for (let seed = 1; seed <= HISTORIES; seed++) {
    const { next, pick } = seeded(seed);
    const s = await engine();
    const acted: string[] = [];
    const wrong: string[] = [];
    const at = () => `seed ${seed}: ${acted.join(", ")}`;
    try {
      const limits = { claimsPerSession: 2, notesPerClaim: pick([3, 50]), verdictsPerClass: pick([1, 3]) };
      const settings = () => s.workClaims.setSettings(s.project, { mode: "ask", team: "ask", limits, reviewTrust: pick(["routing", "corroborated"]) });
      settings();
      const appoint = async (session: string) => s.reviews.set(session, (await s.workClaims.designate(s.project, session, REVIEWS)).designation);
      /** A message of another session is on its way, which is nothing the engine asks for. */
      let answering = false;
      // Every handoff is held against the tools, at the very moment it is made.
      s.during.handoff = (session) => {
        if (answering) return;
        const wake = s.teamWakes.list().find((w) => w.recipient === session && w.state === "sending");
        if (!wake) return void wrong.push(`${at()}: a handoff to ${session} without a wake-up`);
        for (const c of wake.causes as WakeCause[]) {
          saw(`sent: ${c.reason}`);
          // After two requests for changes the task waits for the owner, and its leader hears nothing more of it.
          const waits = s.workClaims.runTasks(wake.run).some((t) => t.task === c.task && t.needsOwner.includes("disagreement"));
          if (waits && (c.reason === "task-blocked" || c.reason === "task-stalled"))
            wrong.push(`${at()}: ${session} was woken for ${c.reason}, and the task waits for the owner`);
          if (!isAsk(c.reason)) continue;
          const record = c.reason === "plan-requested" ? wake.run : c.subject.split(":")[0]!;
          const answer = done(s, { reason: c.reason, record, session, run: wake.run, task: c.task });
          if (!answer.ok) wrong.push(`${at()}: ${session} was woken for ${c.reason}, and its call is refused: ${JSON.stringify(answer)}`);
          if (c.reason === "changes-requested" && !sentBack(s, c.task!)) wrong.push(`${at()}: ${session} was woken for changes nobody asks for any more`);
        }
      };

      const attempt = async (name: string, act: () => unknown) => {
        acted.push(name);
        try {
          await act();
        } catch (error) {
          if (!(error instanceof ClaimError) && (error as Error).constructor.name !== "TaskError") throw error;
        }
        await s.workClaims.teamSettled();
      };
      /** What the owner can do to a task and its sessions without waiting for anything: also while a delivery is being proved. */
      const owner = (id: string, step: number): Record<string, () => unknown> => {
        const v = s.workClaims.runTasks(run).find((t) => t.task === id);
        const live = v?.claim?.state === "active" ? v.claim : null;
        return {
          "take a role away": () => s.workClaims.removeDesignation(s.reviews.get(pick([REVIEWER, REVIEWER2]))!),
          "name a reviewer": () => s.teamRuns.setReviewer(id, pick([REVIEWER, REVIEWER2, null])),
          "name a worker": () => s.teamRuns.setAgent(id, pick([WORKER, WORKER2])),
          "end the claim": () => live && s.workClaims.revokeClaim(live.id),
          edit: () => {
            const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = s.workingState.task(id)!;
            s.workingState.update({ ...input, title: `Name ${step}` }, revision);
          },
          access: () =>
            (next() < 0.5 ? s.messaging.access.revoke : s.messaging.access.restore).call(s.messaging.access, {
              kind: "session",
              agent: "test",
              sessionId: pick([REVIEWER, REVIEWER2, WORKER]).slice("test:".length),
            }),
          "room for claims": () => {
            limits.claimsPerSession = pick([1, 2, 3]);
            settings();
          },
        };
      };
      const run = s.start();
      // One in four begins with an offer its session has no room for any more.
      const crowded = seed % 4 === 0;
      const plan = [
        // One the owner completes stays with its proposal once it is approved.
        task("a", next() < 0.6 ? { ownerOnly: true } : {}),
        task("b", { agent: next() < 0.5 || crowded ? WORKER : WORKER2, dependencies: next() < 0.4 && !crowded ? ["a"] : [] }),
        task("c", { agent: WORKER2, reviewer: REVIEWER2 }),
      ];
      if (next() < 0.5) {
        await s.timers();
        await s.propose(run, plan);
        s.decide(run, "decline");
        await s.timers();
      }
      await s.propose(run, plan);
      s.decide(run, "approve");
      await s.workClaims.teamSettled();
      const ids = Object.values(s.idsOf(run));
      // Half of them begin with a proposal that waits for its review.
      if (seed % 2) await attempt("propose a", async () => s.complete(ids[0]!, await s.accept(ids[0]!)));
      if (crowded)
        await attempt("accept a, with room for one", async () => {
          await s.accept(ids[0]!);
          limits.claimsPerSession = 1;
          settings();
        });

      for (let step = 0; step < 20 && s.teamRuns.run(run)!.state !== "ended"; step++) {
        const id = pick(ids);
        const v = s.workClaims.runTasks(run).find((t) => t.task === id)!;
        const live = v.claim?.state === "active" ? v.claim : null;
        const proposal = v.proposal?.state === "pending" ? v.proposal.id : null;
        const reviewer = v.reviewer ?? REVIEWER;
        const take = async (session: string) => {
          const taken = proposal && (await s.ask(session, "review_task", { designation: s.reviews.get(session), proposal }));
          return taken && taken.ok ? (taken.review as string) : null;
        };
        const work: Record<string, () => unknown> = {
          accept: () => {
            const offer = s.db.prepare("SELECT id, session FROM work_offers WHERE task = ? AND state = 'pending'").get(id) as { id: string; session: string };
            return offer && s.ask(offer.session, "claim_task", { task: id, offer: offer.id });
          },
          propose: () => live && s.complete(id, live.id, live.session).catch(() => {}),
          approve: async () => {
            const review = await take(reviewer);
            if (review) await s.approve(review, reviewer).catch(() => {});
          },
          "ask for changes": async () => {
            const review = await take(reviewer);
            if (review) await s.askForChanges(review, reviewer).catch(() => {});
          },
          "changes, then approve": async () => {
            const review = await take(reviewer);
            if (review) await s.askForChanges(review, reviewer).catch(() => {});
            const again = review && (await take(reviewer));
            if (again) await s.approve(again, reviewer).catch(() => {});
          },
        };
        const others: Record<string, () => unknown> = {
          note: () => live && s.ask(live.session, "report_progress", { claim: live.id, note: `Step ${step}.` }),
          "refused reports": async () => {
            for (let i = 0; live && i < 3; i++) await s.ask(live.session, "report_progress", { claim: live.id, progress: "blocked" });
          },
          blocked: () => live && s.ask(live.session, "report_progress", { claim: live.id, progress: "blocked", blocker: "Waiting." }),
          "the leader answers": async () => {
            answering = true;
            await s.say(LEAD, live?.session ?? WORKER).catch(() => {});
            answering = false;
          },
          unblocked: () => live && s.ask(live.session, "report_progress", { claim: live.id, progress: "in_progress" }),
          "take a review": () => take(reviewer),
          release: () => live && s.ask(live.session, "release_task", { claim: live.id, reason: "Not now." }),
          "give a role": () => appoint(pick([REVIEWER, REVIEWER2])),
          "approve as it stands": () => s.teamRuns.approveTask(id, s.workingState.task(id)!.revision),
          "offer again": () => s.workClaims.offerAgain(id, v.listed?.id),
          "clear the mark": () => s.workClaims.clearMark(id, v.mark, pick(v.needsOwner.filter((r) => CLEARABLE_REASONS.includes(r)))),
          decline: () => proposal && s.workClaims.decideProposal(proposal, false),
          "reviewer's trust": () => s.trust.set(reviewer, pick(["routing", "corroborated"])),
          "a day goes by": () => s.pass(25 * 60 * 60_000),
          ...owner(id, step),
        };
        // What can go wrong with a review, where one waits.
        const review: Record<string, () => unknown> = {
          "changes, then approve": work["changes, then approve"]!,
          "ask for changes": work["ask for changes"]!,
          "take a review": others["take a review"]!,
          "name a reviewer": others["name a reviewer"]!,
          "take a role away": others["take a role away"]!,
          "give a role": others["give a role"]!,
        };
        const acts = proposal && next() < 0.5 ? review : next() < 0.5 ? work : others;
        const name = pick(Object.keys(acts));
        await attempt(`${name} ${v.key}`, acts[name]!);
        // Now and then the owner acts while the delivery waits for its proof, between the pass and the last look.
        s.during.proof = undefined;
        if (next() < 0.3) {
          const meanwhile = owner(id, step);
          const what = pick(Object.keys(meanwhile));
          s.during.proof = () => {
            s.during.proof = undefined;
            acted.push(`(meanwhile ${what} ${v.key})`);
            try {
              meanwhile[what]!();
            } catch (error) {
              if (!(error instanceof ClaimError) && (error as Error).constructor.name !== "TaskError") wrong.push(`${at()}: ${(error as Error).stack}`);
            }
          };
        }
        s.pass(61_000);
        await s.timers();
        assert.deepEqual(wrong, []);

        // What each session is said to owe is what its tool would let it do, and the reverse; and the owner's list agrees.
        const owed = s.workClaims.owes(run);
        for (const o of owed) {
          const answer = done(s, o);
          assert.equal(answer.ok, o.stop === null, `${at()}: ${JSON.stringify(o)} was answered ${JSON.stringify(answer)}`);
          if (o.reason === "changes-requested") assert.ok(sentBack(s, o.task!), `${at()}: nobody asks for changes any more: ${JSON.stringify(o)}`);
          saw(o.stop ? `stopped: ${o.stop.why} (${o.stop.how})` : `owed: ${o.reason}`);
        }
        for (const t of s.workClaims.runTasks(run)) {
          if (t.claim?.state === "active" && untouched(s, t.claim.id)) {
            saw("blocked, and nobody acted");
            const mine = owed.filter((o) => o.task === t.task && o.session === t.claim!.session && ["work-open", "changes-requested"].includes(o.reason));
            assert.deepEqual(mine, [], `${at()}: ${t.key}'s worker waits for somebody else`);
          }
          const last = t.listed?.reason === "stalled" ? t.listed.last : null;
          if (last && isAsk(last))
            assert.ok(
              owed.some((o) => o.task === t.task && o.reason === last && o.stop?.how !== "no"),
              `${at()}: ${t.key} is listed as stalled on ${last}, which nobody owes`,
            );
          const stuck = owed.find((o) => o.task === t.task && o.stop && o.stop.how !== "later");
          if (stuck) assert.ok(t.listed, `${at()}: ${t.key} can't go on (${JSON.stringify(stuck)}), and the owner isn't shown it`);
          if (t.listed) saw(`listed: ${t.listed.reason}`);
        }

        // Most deliveries get their turn, which reads, fails at something, or does its part.
        for (const { to } of [...s.waiting]) {
          if (next() < 0.3) continue;
          await s.turn(to, async () => {
            const { tasks } = await s.read(to);
            const mine = tasks?.find((t: any) => t.claim?.id);
            const offered = tasks?.find((t: any) => t.offer);
            if (next() < 0.3) return;
            if (mine && next() < 0.4) await s.ask(to, "report_progress", { claim: mine.claim.id, progress: "blocked" });
            else if (mine) await s.complete(mine.id, mine.claim.id, to).catch(() => {});
            else if (offered) await s.ask(to, "claim_task", { task: offered.id, offer: offered.offer.id });
          });
        }
      }
      if (s.teamRuns.run(run)!.state === "ended") saw(`ended: ${s.teamRuns.run(run)!.reason}`);
    } finally {
      await s.close();
    }
  }
  if (process.env.TEAM_HISTORIES) console.log(Object.fromEntries([...seen].sort()));
  const reached = [...ASKS.map((reason) => `sent: ${reason}`), "stopped: needs-role (no)", "stopped: access-revoked (no)", "stopped: session-cap (later)"];
  if (HISTORIES >= 8) for (const kind of reached) assert.ok(seen.has(kind), `the histories reach: ${kind} (${[...seen.keys()].join("; ")})`);
});
