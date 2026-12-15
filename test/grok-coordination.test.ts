import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { sameGrokConversation } from "../src/grok-recovery.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { type AgentCaller, type AgentOutcome, WorkClaims } from "../src/working-claims.ts";
import { WorkingState } from "../src/working-state.ts";

const project = "C:\\fixture";
const agent = "grok-acp";

test("Grok recovery keeps native history separate from task authority and previous work counts for independence", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const board = new WorkingState(db);
  const claims = new WorkClaims(db, board, {
    access: new AgentAccess(db),
    projectOf: () => project,
    sessionNow: async () => ({ workspace: project }),
    contact: { check: () => "allow", hierarchy: () => "ok" },
    related: (a, b) => (sameGrokConversation(a, b) ? "related" : "none"),
  });
  claims.setSettings(project, { mode: "allow", offers: "designated", limits: { writesPerMinute: 100 } });
  board.create(["held", "other", "ready", "offered"].map((id) => ({ id, project, title: id, objective: id, acceptance: ["Works"] })));
  const original = randomUUID();
  const resumed = randomUUID() + "_" + original;
  const caller = (sessionId: string, integration = agent): AgentCaller => ({
    principal: { kind: "agent-session", agent: integration, sessionId, workspace: project, trust: "corroborated", evidence: [] },
    integration,
    request: randomUUID(),
  });
  const ok = (result: AgentOutcome) => {
    assert.ok(result.ok, JSON.stringify(result));
    return result;
  };
  const grant = async (session: string, role: string) => (await claims.designate(project, agent + ":" + session, role)).designation;
  const remove = (id: string) => claims.removeDesignation(id);
  const leader = await grant(original, "leader");
  const reviewer = await grant(original, "reviewer");
  const reserved = await claims.offer("offered", board.task("offered")!.revision, agent + ":" + original);
  const held = ok(claims.claim(caller(original), "held")).claim;
  const propose = (task: string) => {
    const peer = () => caller("worker", "fixture");
    const claim = ok(claims.claim(peer(), task)).claim;
    return ok(claims.report(peer(), { claim, proposal: { revision: board.task(task)!.revision, evidence: [{ label: "Test", ref: "#1" }] } })).proposal;
  };
  const other = propose("other");
  const active = ok(claims.review(caller(original), { designation: reviewer, proposal: other })).review;
  const offer = (designation: string) =>
    claims.assignTask(caller(resumed), { task: "ready", revision: board.task("ready")!.revision, designation, to: "fixture:peer" });
  assert.deepEqual(claims.view(caller(resumed)).designations, []);
  assert.equal((await offer(leader)).ok, false);
  assert.equal((await claims.claimTask(caller(resumed), { task: "offered", offer: reserved.offer })).ok, false);
  assert.equal(claims.view(caller(original)).tasks.find((t) => t.id === "offered")?.offer?.id, reserved.offer);
  assert.equal(claims.review(caller(resumed), { review: active, verdict: "approved" }).ok, false);
  assert.equal(claims.review(caller(resumed), { designation: reviewer, proposal: other }).ok, false);
  assert.equal(claims.report(caller(resumed), { claim: held, note: "renew" }).ok, false);
  assert.equal(claims.release(caller(resumed), { claim: held, reason: "retry" }).ok, false);
  assert.equal(claims.claim(caller(resumed), "held").ok, false);
  assert.deepEqual(claims.view(caller(resumed)).tasks.find((t) => t.id === "held")?.claim, { heldByAnotherSession: true });

  // The owner resolves old responsibilities. Even after reassignment to a peer, prior work prevents self-review.
  await remove(leader);
  await remove(reviewer);
  claims.revokeClaim(held);
  const reassigned = propose("held");
  const fresh = await grant(resumed, "reviewer");
  const refused = claims.review(caller(resumed), { designation: fresh, proposal: reassigned });
  assert.ok(!refused.ok && refused.code === "separation");
  assert.equal(claims.view(caller(resumed)).tasks.find((t) => t.id === "held")?.review, undefined);
  const review = ok(claims.review(caller(resumed), { designation: fresh, proposal: other })).review;
  ok(claims.review(caller(resumed), { review, verdict: "approved", findings: [] }));
  assert.notEqual(board.task("other")?.status, "done");
  assert.equal(ok(await offer(await grant(resumed, "leader"))).state, "pending");
});
