// Part 3 of 3. This was one file, split by running time so that CI runs the parts side by side: 2 more are
// beside it (test/team-work.test.ts is the first), and what they share is in test/team-work-setup.ts.
// Team, milestone 5 (docs/adr/0007-team-coordination-loop.md, "Assignment and completion"; docs/team.md): a run's
// tasks reserved for the sessions its plan names, the one offer the engine makes for each, claims that accept it with
// no card, proposals reserved for their named reviewer, completion by the project's rule, and what goes to the owner.
// These tests hold that a chain of dependent tasks moves on with no act of the owner's, that every restriction holds
// at every revision while what the engine does by itself needs the approved one, that a completion names the rule and
// never the owner, and that nothing outside a run is decided differently than before.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PLAN_SCHEMA, type PlanProposal } from "../src/api-types.ts";
import { planTaskId } from "../src/team-plans.ts";
import { ClaimError } from "../src/working-errors.ts";
import { TEAM_LEADER, HOUR, LEAD, W1, W2, REV, REV2, OUT, task, setup, ownerActs } from "./team-work-setup.ts";

// ---- a run's task once Team is off or the run has ended ----

/** One of two tasks that go through the same: a run's, or one no plan made. `next` depends on it. */
interface Twin {
  planned: boolean;
  id: string;
  next: string;
}

/**
 * All that a run's task still differs in once its run is over: what the record says of what was done under the plan,
 * beside what it says of the same done without one. Each has the line that asks for it, in the ADR
 * (docs/adr/0007-team-coordination-loop.md) or, for whose words a text is, in docs/team.md. None of them decides
 * anything.
 */
const ON_RECORD: Array<{ says: RegExp; ordinary: string; line: string }> = [
  {
    says: /"basis":"plan-offer"/g,
    ordinary: '"basis":"owner-approved"',
    line: "The claim records `plan-offer` as its authorization, and stands as an owner-approved claim does, after the run ends too.",
  },
  { says: /"from":"plan"/g, ordinary: '"from":"owner"', line: "It is recorded as made for the plan, passes the checks the owner's own offer passes" },
  {
    says: /"state":"ended","reason":"team-rules-ended"/g,
    ordinary: '"state":"withdrawn","reason":"owner-withdrew"',
    line: "the only offer a reserved task can have is the one the engine makes for the plan",
  },
  {
    says: /"state":"ended","reason":"offer-ended"/g,
    ordinary: '"state":"withdrawn","reason":"offer-withdrawn"',
    line: "So are a run's tasks once the run ends or the setting returns to `off`.",
  },
  {
    says: /,"shown":"shown:[^"]*"/g,
    ordinary: "",
    line: "The board names it for a run's task only, also once the run has ended or Team is off.",
  },
  { says: /,"confirmedBy":"team-rule"/g, ordinary: "", line: "The history names the project's rule as the decider, never the owner." },
  { says: /"reason":"team-rule"/g, ordinary: '"reason":"owner-confirmed"', line: "The history names the project's rule as the decider, never the owner." },
  {
    says: /,"fromPlan":\{[^}]*\}/g,
    ordinary: "",
    line: "It stays after the leader is replaced, the run ends or Team is turned off: none of that changes who wrote the words.",
  },
];

test("from the moment Team is off or the run has ended, a run's task is answered as any other with the same history, whoever asks and however far it had come", async () => {
  const said = ["docs/adr/0007-team-coordination-loop.md", "docs/team.md"].map((f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8")).join("\n");
  for (const { line } of ON_RECORD) assert.ok(said.includes(line), `the difference is one the documents ask for: ${line}`);

  const s = setup();
  // One verdict of a kind for each proposal: what Team allows beyond that is the second one, after another reviewer
  // was named. The owner's confirmation needs an approving review.
  const limits = { verdictsPerClass: 1, claimsPerSession: 9 };
  const { run, ids } = await s.begin([task("a"), task("b", { dependencies: ["a"] })], { limits, acceptance: "owner-after-review", offers: "designated" });
  // The worker's log isn't read to its end, so that no approval completes the task before the history says so.
  s.unread.add(W1);
  const text = (key: string) => ({ title: `Task ${key}`, objective: `Do ${key}.`, acceptance: [`${key} works`], project: s.P });
  s.ws.create([
    { id: "plain", ...text("a") },
    { id: "plain-next", ...text("b"), dependencies: ["plain"] },
  ]);
  const twins: Twin[] = [
    { planned: true, id: ids.a, next: ids.b },
    { planned: false, id: "plain", next: "plain-next" },
  ];

  /** Everything made about a task, oldest first, and when each was made. */
  const RECORDS = {
    work_claims: "acquired_at",
    work_offers: "created_at",
    work_proposals: "at",
    work_reviews: "taken_at",
    work_claim_requests: "created_at",
  };
  const made = (table: keyof typeof RECORDS, id: string) => s.rows(`SELECT * FROM ${table} WHERE task = ? ORDER BY ${RECORDS[table]}, id`, id);
  const last = (table: keyof typeof RECORDS, id: string) => made(table, id).at(-1);
  const role = (session: string) => s.rows("SELECT id FROM work_designations WHERE session = ? AND state = 'live'", session)[0]?.id ?? "none";
  const ok = async (answer: unknown) => {
    const a = (await answer) as { ok: boolean };
    assert.equal(a.ok, true, JSON.stringify(a));
    return a as any;
  };
  const verdict = (review: string, approved: boolean) => ({
    review,
    verdict: approved ? "approved" : "changes-requested",
    findings: approved ? [] : [{ blocking: true, criterion: 0, text: "It doesn't." }],
    summary: "Looked.",
  });
  const proposing = (x: Twin) => {
    const t = s.ws.task(x.id)!;
    const report = { revision: t.revision, criteria: t.acceptance.map((_, index) => ({ index, status: "met", evidence: [0] })) };
    return { claim: last("work_claims", x.id)?.id ?? "none", proposal: { revision: t.revision, evidence: [{ label: "check", ref: "npm run check" }], report } };
  };

  // ---- what happens to both ----
  /** What only Team's rules allow. The other task comes to the same record under a limit raised for that moment. */
  const beyond = async (x: Twin, act: () => unknown) => {
    if (!x.planned) s.claims.setSettings(s.P, { limits: { ...limits, verdictsPerClass: 9 } });
    await act();
    if (!x.planned) s.claims.setSettings(s.P, { limits });
  };
  const claim = (session: string) => async (x: Twin) => {
    const offer = s.pendingOffer(x.id)?.id;
    const asked = await ok(s.call(session, "claim_task", { task: x.id, ...(offer && { offer }) }));
    if (asked.state === "pending-approval") assert.equal((await s.claims.decideRequest(asked.request, true)).state, "approved");
  };
  const propose = (session: string) => (x: Twin) => ok(s.call(session, "report_progress", proposing(x)));
  const take = (session: string) => (x: Twin) =>
    beyond(x, () => ok(s.call(session, "review_task", { designation: role(session), proposal: last("work_proposals", x.id).id })));
  const give = (session: string, approved: boolean) => (x: Twin) =>
    beyond(x, () => ok(s.call(session, "review_task", verdict(last("work_reviews", x.id).id, approved))));
  /** Another reviewer named. The other task names none: what it leaves on its record is the same, an active review ended. */
  const reviewer = (session: string | null) => (x: Twin) => {
    if (x.planned) s.runs.setReviewer(x.id, session);
    else s.ws.transaction(() => s.claims.reviewerChanged({ run: "none", task: x.id, from: null, to: session, cutoff: 0 }));
  };
  const history: Array<[string, (x: Twin) => unknown]> = [
    ["offered", (x) => x.planned || s.claims.offer(x.id, s.ws.task(x.id)!.revision, W1)],
    ["claimed", claim(W1)],
    ["blocked", (x) => ok(s.call(W1, "report_progress", { claim: last("work_claims", x.id).id, progress: "blocked", blocker: "A question." }))],
    ["proposed", propose(W1)],
    ["in review", take(REV)],
    ["approved", give(REV, true)],
    ["another reviewer named", reviewer(REV2)],
    ["in review by the second", take(REV2)],
    ["the first named again", reviewer(REV)],
    ["in review by the first again", take(REV)],
    ["sent back by the first", give(REV, false)],
    ["the second named again", reviewer(REV2)],
    ["approved by the second", async (x) => (await take(REV2)(x), give(REV2, true)(x))],
    ["proposed again", propose(W1)],
    ["approved again", async (x) => (await take(REV2)(x), give(REV2, true)(x))],
    [
      "done",
      async (x) => {
        if (x.planned) {
          s.unread.clear();
          s.turn(W1, s.clock(), s.clock(), []);
          s.claims.sweep();
          await s.claims.teamSettled();
          s.unread.add(W1);
        } else {
          assert.equal(s.confirm(last("work_proposals", x.id).id).state, "confirmed");
          await s.claims.offer(x.next, s.ws.task(x.next)!.revision, W1);
        }
        assert.equal(s.ws.task(x.id)!.status, "done");
      },
    ],
    ["reopened", (x) => s.edit(x.id, { status: "open" })],
    ["claimed again", claim(W1)],
    ["given back", (x) => ok(s.call(W1, "release_task", { claim: last("work_claims", x.id).id, reason: "Not now." }))],
    // Named for nobody: any session may ask for it, and its leader offer it, as any other task.
    ["released, and asked for by another", async (x) => (x.planned && s.runs.setAgent(x.id, null), ok(s.call(W2, "claim_task", { task: x.id })))],
    ["offered by the leader", (x) => ok(s.call(LEAD, "assign_task", { designation: role(LEAD), task: x.id, revision: s.ws.task(x.id)!.revision, to: OUT }))],
    [
      "claimed by the other",
      async (x) => {
        s.claims.withdrawOffer(s.pendingOffer(x.id).id);
        assert.equal((await s.claims.decideRequest(last("work_claim_requests", x.id).id, true)).state, "approved");
      },
    ],
    ["proposed by the other", propose(W2)],
    ["any reviewer may", reviewer(null)],
    ["sent back by any", async (x) => (await take(REV)(x), give(REV, false)(x))],
  ];

  // ---- the two ways it ends ----
  const ways: Record<string, () => unknown> = {
    "Team is off": () => s.claims.setSettings(s.P, { team: "off" }),
    "the run is stopped": () => s.runs.stop(run),
  };

  // ---- what anyone can ask then ----
  const acts = (x: Twin): Record<string, () => unknown> => {
    const [held, offered, proposed, reviewed] = (["work_claims", "work_offers", "work_proposals", "work_reviews"] as const).map(
      (table) => last(table, x.id)?.id ?? "none",
    );
    // A plan's offer is accepted with no request. The other task's was, and is closed: only one that waits is asked of.
    const card = made("work_claim_requests", x.id).find((r) => r.state === "pending")?.id ?? "none";
    const revision = s.ws.task(x.id)!.revision;
    const confirm = () => s.confirm(last("work_proposals", x.id)?.id);
    const all: Record<string, () => unknown> = {
      "the owner confirms": confirm,
      "the owner declines": () => s.claims.decideProposal(proposed, false),
      "the owner approves the request": () => s.claims.decideRequest(card, true),
      "the owner declines the request": () => s.claims.decideRequest(card, false),
      "the owner ends the claim": () => s.claims.revokeClaim(held),
      "the owner withdraws the offer": () => s.claims.withdrawOffer(offered),
      "the owner offers it to its worker": () => s.claims.offer(x.id, revision, W1),
      "the owner offers it to another": () => s.claims.offer(x.id, revision, OUT),
      "the owner renames it": () => s.edit(x.id, { title: "Another name" }),
      "the owner completes it": () => s.edit(x.id, { status: "done", blocker: null, evidence: [{ label: "check", ref: "by hand" }] }),
      "the owner reopens it": () => s.edit(x.id, { status: "open" }),
      "the owner cancels it": () => s.edit(x.id, { status: "cancelled" }),
      "the owner takes it out of the project": () => s.edit(x.id, { project: null }),
      "the owner lets the leader's offer through": async () => {
        s.contact.now = "hold";
        const held = await s.call(LEAD, "assign_task", { designation: role(LEAD), task: x.id, revision, to: OUT });
        s.contact.now = "allow";
        return [held, held.ok && (await s.claims.decideOffer(held.offer, true))];
      },
      "a stranger claims it once claims need no approval": () => (s.claims.setSettings(s.P, { mode: "allow" }), s.call(OUT, "claim_task", { task: x.id })),
      "two days go by": () => (s.pass(48 * HOUR), s.claims.sweep()),
      "the reviewers' roles end": () => [REV, REV2].map((r) => s.claims.removeDesignation(role(r)).state),
    };
    const another = [...made("work_claim_requests", x.id), ...made("work_claims", x.id)].some((r) => r.session === W2) ? [W2] : [];
    for (const session of [W1, ...another, REV, REV2, LEAD, OUT]) {
      const by = (name: string, args: Record<string, unknown>) => () => s.call(session, name, args);
      const reviews = (approved: boolean) => async () => {
        const taken = await s.call(session, "review_task", { designation: role(session), proposal: proposed });
        return [taken, taken.ok && (await s.call(session, "review_task", verdict(taken.review, approved))), taken.ok && confirm()];
      };
      Object.assign(all, {
        [`${session} looks`]: () => s.sees(session, x.id),
        [`${session} claims it`]: async () => {
          const asked = await s.call(session, "claim_task", { task: x.id });
          return [asked, asked.request && (await s.claims.decideRequest(asked.request, true))];
        },
        [`${session} takes the offer`]: by("claim_task", { task: x.id, offer: offered }),
        [`${session} declines the offer`]: by("release_task", { offer: offered }),
        [`${session} reports`]: by("report_progress", { claim: held, progress: "in_progress", note: "At it." }),
        [`${session} proposes`]: async () => [await s.call(session, "report_progress", proposing(x)), confirm()],
        [`${session} gives it back`]: by("release_task", { claim: held, reason: "Not now." }),
        [`${session} takes the review and approves`]: reviews(true),
        [`${session} takes the review and sends it back`]: reviews(false),
        [`${session} approves in the last review`]: async () => [await s.call(session, "review_task", verdict(reviewed, true)), confirm()],
        [`${session} sends it back in the last review`]: async () => [await s.call(session, "review_task", verdict(reviewed, false)), confirm()],
        [`${session} offers it to its worker`]: by("assign_task", { designation: role(session), task: x.id, revision, to: W1 }),
        [`${session} offers it to another`]: by("assign_task", { designation: role(session), task: x.id, revision, to: OUT }),
        [`${session} withdraws the offer`]: by("assign_task", { designation: role(session), withdraw: offered }),
      });
    }
    return all;
  };

  /** What something said and what it left, in words that are the same for both: no id, no time. */
  const told = (x: Twin, parts: unknown[]) => {
    const names = new Map<string, string>([
      [x.id, "it"],
      [x.next, "the next"],
    ]);
    for (const table of Object.keys(RECORDS) as Array<keyof typeof RECORDS>)
      for (const id of [x.id, x.next])
        made(table, id).forEach((r, i) => {
          // The plan's offer was accepted with no request, so the other task has had one more.
          names.set(r.id, `${table} ${table === "work_claim_requests" ? "" : `${i + 1} `}of ${names.get(id)}`);
        });
    return parts.map((part) => {
      let words = JSON.stringify(part) ?? "nothing";
      for (const [id, name] of names) words = words.replaceAll(`"${id}"`, `"${name}"`);
      for (const { says, ordinary } of ON_RECORD) words = words.replace(says, ordinary);
      return words
        .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, "#")
        .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, "T")
        .replace(/\b1[789]\d{11}\b/g, "T");
    });
  };
  const outcome = (x: Twin, act: () => unknown) =>
    s.pretend(async () => {
      let answer: unknown;
      try {
        answer = await act();
      } catch (error) {
        if (!(error instanceof ClaimError) && (error as Error).constructor.name !== "TaskError") throw error;
        answer = (error as Error).message;
      }
      await s.claims.teamSettled();
      const board = s.claims.board().tasks;
      return told(x, [answer, ...[x.id, x.next].map((id) => board.find((t) => t.id === id))]);
    });

  const wrong: string[] = [];
  /** What anyone tried, and what was let through at some point: an act nothing ever allows would compare nothing. */
  const tried = new Set<string>();
  const allowed = new Set<string>();
  const kind = (name: string) => name.replace(/^\w+:\w+ /, "");
  for (const [point, step] of history) {
    for (const x of twins) {
      await step(x);
      await s.claims.teamSettled();
    }
    // How the run ended is nothing to the other task: it is asked once, and both endings are held to that.
    const answers = new Map<string, string[]>();
    for (const [way, end] of Object.entries(ways))
      await s.pretend(async () => {
        await end();
        await s.claims.teamSettled();
        // An offer made for the plan ended with it. The owner's offer of the other task stands for it, and ends too.
        for (const id of [twins[1].id, twins[1].next]) if (s.pendingOffer(id)?.maker === "owner") s.claims.withdrawOffer(s.pendingOffer(id).id);
        const [of, other] = twins.map(acts);
        for (const name of Object.keys(of)) {
          const run = await outcome(twins[0], of[name]);
          const ordinary = answers.get(name) ?? (await outcome(twins[1], other[name]));
          answers.set(name, ordinary);
          tried.add(kind(name));
          if (/^\[?\{"(ok":true|state":"(approved|confirmed|declined|pending|revoked|withdrawn)|schema")/.test(run[0])) allowed.add(kind(name));
          run.forEach((said, i) => {
            if (said === ordinary[i]) return;
            const from = Math.max(0, [...said].findIndex((c, at) => c !== ordinary[i][at]) - 60);
            const [here, there] = [said, ordinary[i]].map((words) => words.slice(from, from + 300));
            wrong.push(
              `${point}, then ${way}: ${name}: ${["what is said", "the task", "the next task"][i]}\n  a run's task: ${here}\n  any other:    ${there}`,
            );
          });
        }
      });
  }
  assert.deepEqual(
    [...tried].filter((name) => !allowed.has(name)),
    ["two days go by", "the reviewers' roles end", "looks"],
    "every act that can be let through was, at some point",
  );
  assert.equal(wrong.length, 0, `${wrong.length} answers differ:\n${wrong.slice(0, 40).join("\n")}`);
  s.db.close();
});

// ---- what the owner is told of a task, held to what docs/team.md says of it ----

test("a task that comes after a cancelled one, in the run or outside it, is listed for the owner until that is put right", async () => {
  // docs/team.md: "An open run always has something an agent can do, something here for the owner, or a wait that needs nobody".
  const s = setup();
  const { run, ids } = await s.begin([task("a"), task("b", { dependencies: ["a"], agent: W2 })]);
  s.ws.create([{ id: "outside", title: "Outside", objective: "Do it.", acceptance: ["works"], project: s.P }]);
  s.runs.approveTask(ids.b, s.edit(ids.b, { dependencies: [ids.a, "outside"] }).revision);
  await s.review(REV, await s.propose(W1, ids.a, await s.accept(W1, ids.a)));
  s.edit("outside", { status: "cancelled" });
  for (let day = 0; day < 5; day++) {
    s.pass(24 * HOUR);
    s.claims.sweep();
    await s.claims.teamSettled();
  }
  const [listed, can] = [() => s.view(run, ids.b).listed?.reason ?? null, () => s.view(run, ids.b).can.includes("edit-task")];
  assert.deepEqual([s.runs.run(run)!.state, s.view(run, ids.b).status, listed(), can()], ["running", "open", "dependency-cancelled", true]);
  // Reopened, it can be done again: a wait like any other.
  s.edit("outside", { status: "open" });
  await s.claims.teamSettled();
  assert.deepEqual([listed(), can(), s.view(run, ids.b).waits], [null, false, "dependency-not-done"]);
  s.edit("outside", { status: "cancelled" });
  assert.equal(listed(), "dependency-cancelled");
  // Or the task comes after it no more: approved as it then stands, it is offered.
  const { revision } = s.edit(ids.b, { dependencies: [ids.a] });
  assert.equal(listed(), "task-edited");
  s.runs.approveTask(ids.b, revision);
  await s.claims.teamSettled();
  assert.deepEqual([listed(), s.pendingOffer(ids.b)?.session], [null, W2]);
  s.db.close();

  // Inside the run: both are listed, the cancelled one and the one after it. Also while a session holds that.
  const t = setup();
  const r = await t.begin([task("a"), task("b", { dependencies: ["a"], agent: W2 }), task("c", { dependencies: ["b"], agent: W2 })]);
  await t.review(REV, await t.propose(W1, r.ids.a, await t.accept(W1, r.ids.a)));
  await t.accept(W2, r.ids.b);
  t.edit(r.ids.a, { status: "cancelled" });
  const reasons = () => t.claims.runTasks(r.run).map((v) => v.listed?.reason ?? null);
  assert.deepEqual(reasons(), ["task-cancelled", "dependency-cancelled", null], "the last one still waits for a task that can be done");
  t.db.close();
});

test("a confirmation the engine refuses for want of room for the evidence isn't among what the owner can do, and why is said", async () => {
  // docs/team.md: "`can`: what the owner can do now, each let through as things stand".
  const s = setup();
  const { run, ids } = await s.begin([task("a", { ownerOnly: true })]);
  const full = Array.from({ length: 20 }, (_, i) => ({ label: `earlier ${i}`, ref: `ref ${i}` }));
  s.runs.approveTask(ids.a, s.edit(ids.a, { evidence: full }).revision);
  await s.claims.teamSettled();
  await s.offerAgain(run, ids.a);
  await s.claims.teamSettled();
  const proposal = await s.propose(W1, ids.a, await s.accept(W1, ids.a));
  const v = s.view(run, ids.a);
  assert.deepEqual(s.claims.decideProposal(proposal, true, v.proposal!.shown), { state: "pending", reason: "evidence-full" });
  assert.deepEqual([v.can.includes("confirm"), v.can.includes("decline"), v.proposal!.confirmNeeds], [false, true, "evidence-full"]);
  s.db.close();
});

test("a released task that can't start any more, since what it depends on was reopened, isn't listed as ready with nobody on it", async () => {
  // docs/team.md: "`stalled` | Ready, and nobody holds it, is offered it or is queued for it".
  const s = setup();
  const { run, ids } = await s.begin([task("a"), task("b", { dependencies: ["a"], agent: null })]);
  await s.review(REV, await s.propose(W1, ids.a, await s.accept(W1, ids.a)));
  const pass = async () => {
    s.claims.sweep();
    await s.claims.teamSettled();
  };
  for (let i = 0; i < 3; i++) await pass();
  assert.equal(s.view(run, ids.b).listed?.reason, "stalled", "it is ready, and nobody has it");
  s.edit(ids.a, { status: "open" });
  await pass();
  const v = s.view(run, ids.b);
  assert.deepEqual([v.waits, v.listed?.reason ?? null], ["dependency-not-done", null]);
  s.db.close();
});

test("the owner's own edit that marks the last task done completes the run, unless they edited it before and haven't approved that", async () => {
  // docs/team.md, "Runs", and ADR 0007: "A run ends when every one of its tasks is done".
  const s = setup();
  const { run, ids } = await s.begin([task("a")]);
  const done = { status: "done", evidence: [{ label: "check", ref: "by hand" }] };
  s.edit(ids.a, { ...done, title: "Another title", acceptance: ["something else"] });
  await s.claims.teamSettled();
  assert.deepEqual([s.runs.run(run)!.state, s.runs.run(run)!.reason], ["ended", "completed"]);
  s.db.close();

  const t = setup();
  const r = await t.begin([task("a")]);
  t.edit(r.ids.a, { title: "Another title" });
  const { revision } = t.edit(r.ids.a, done);
  await t.claims.teamSettled();
  assert.deepEqual([t.runs.run(r.run)!.state, t.view(r.run, r.ids.a).listed?.reason], ["running", "task-edited"]);
  t.runs.approveTask(r.ids.a, revision);
  assert.deepEqual([t.runs.run(r.run)!.state, t.runs.run(r.run)!.reason], ["ended", "completed"]);
  t.db.close();
});

test("a task whose part can't be verified but wasn't suspended isn't said to be delegable, as the engine refuses that", async () => {
  // docs/team.md: "`can`: what the owner can do now, each let through as things stand". The page hides this one by itself.
  const s = setup();
  s.claims.setSettings(s.P, { mode: "ask", team: "ask" });
  const lane = s.streams.apply({ action: "create", expectedRevision: s.streams.snapshot().revision, project: s.P, name: "Lane" }).workstream as string;
  const leader = (await s.claims.designate(s.P, LEAD, TEAM_LEADER, { scope: lane, verify: () => "root-identity" })).designation;
  const run = s.runs.start(s.P, { goal: "Ship it.", leader }).id;
  const plan: PlanProposal = { schema: PLAN_SCHEMA, workstream: { existing: lane }, tasks: [task("a")] };
  assert.equal((await s.call(LEAD, "propose_plan", { run, designation: leader, plan })).ok, true);
  const waiting = s.plans.waitingFor(run)!;
  await s.claims.readWaiting(s.plans.named(waiting.id));
  s.plans.approve(waiting.id, waiting.revision);
  await s.claims.teamSettled();
  const id = planTaskId(run, "a");
  await s.call(W1, "release_task", { offer: (await s.sees(W1, id)).offer.id });
  const refused = async () => {
    const [v, out] = [s.view(run, id), [] as string[]];
    for (const act of v.can) await s.pretend(async () => ownerActs(s, run, v)[act]()).catch((error: Error) => out.push(`${act}: ${error.message}`));
    return [v.listed?.reason, v.can.includes("delegate-task"), out];
  };
  s.folder.identity = null;
  assert.deepEqual(await refused(), ["scope-unavailable", false, []]);
  // Suspended, it can be delegated there again, as long as that part is there to delegate to.
  s.folder.identity = "root-identity";
  s.ws.transaction(() => s.claims.suspendProject(s.P, "suspended"));
  s.runs.approveTask(id, s.ws.task(id)!.revision);
  assert.deepEqual(await refused(), ["scope-unavailable", true, []]);
  s.folder.identity = null;
  assert.deepEqual(await refused(), ["scope-unavailable", false, []]);
  s.folder.identity = "root-identity";
  s.db.prepare("UPDATE workstreams SET state = 'archived', archived_at = 1 WHERE id = ?").run(lane);
  assert.deepEqual(await refused(), ["scope-unavailable", false, []]);
  s.db.close();
});

test("a task offered to a session that can't accept it is listed for the owner at once, and no more once it can", async () => {
  // docs/team.md, "Would it be let through": `no`, such as "an agent that isn't given the tool": "A task that is stuck by it is listed for the owner".
  const s = setup();
  const { run, ids } = await s.begin([task("a")]);
  const offer = s.pendingOffer(ids.a);
  const listed = () => {
    const { listed: l, offer: o, waits } = s.view(run, ids.a);
    return [l && [l.reason, l.last, l.id, l.at === offer.created_at], o?.state, waits];
  };
  assert.deepEqual(listed(), [null, "pending", null]);
  s.without.add("alpha");
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(listed(), [["worker-cannot-claim", "no-tool", null, true], "pending", null]);
    s.claims.sweep();
    await s.claims.teamSettled();
  }
  assert.deepEqual(
    s.claims.owes(run, ids.a).map((o) => [o.reason, o.stop]),
    [["task-offered", { why: "no-tool", how: "no" }]],
    "nobody asks the session for it",
  );
  // What settles it is what the owner is told they can do: another session is offered it.
  assert.deepEqual(s.view(run, ids.a).can, ["name-worker", "release", "name-reviewer"]);
  await s.pretend(async () => {
    s.runs.setAgent(ids.a, W2);
    await s.claims.teamSettled();
    assert.deepEqual([s.view(run, ids.a).listed, s.pendingOffer(ids.a)?.session], [null, W2]);
  });
  // The tool is there again: its offer still stands, and it takes it.
  s.without.clear();
  assert.deepEqual(listed(), [null, "pending", null]);
  await s.accept(W1, ids.a);
  s.db.close();
});
