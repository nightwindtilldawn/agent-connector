// Shared Working State, increment 2 (docs/working-state-claiming.md): claiming, progress and completion, with the
// owner's three decisions: Off ends live claims, one holder per task, and Allow claims end when the project leaves
// Allow. Enforced in one transaction per decision and, for what no code path may skip, by storage itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "../src/db.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { type AgentCaller, ClaimError, WorkClaims } from "../src/working-claims.ts";
import { WorkingState, type TaskInput } from "../src/working-state.ts";

const P = "C:\\work\\project";
const OTHER = "C:\\work\\other";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ac-claims-"));
  const db = openDb(join(dir, "ledger.db"));
  const ws = new WorkingState(db);
  let now = 1_000_000;
  const revoked = new Set<string>();
  const placement = new Map<string, string | null>();
  const claims = new WorkClaims(db, ws, {
    access: {
      check: (p, integration) =>
        revoked.has(`${p.agent}:${p.sessionId}`) || revoked.has(integration) ? { ok: false, reason: "The user revoked this session's access." } : { ok: true },
    },
    projectOf: (workspace) => (workspace ? (placement.get(workspace) ?? null) : null),
    clock: () => now,
  });
  let requests = 0;
  const caller = (
    session: string,
    { trust = "corroborated" as TrustLevel, workspace = `ws-${session}`, request }: { trust?: TrustLevel; workspace?: string; request?: string } = {},
  ): AgentCaller => {
    if (!placement.has(workspace)) placement.set(workspace, P);
    const principal: AgentSessionPrincipal = { kind: "agent-session", agent: "claude", sessionId: session, workspace, evidence: [], trust };
    return { principal, integration: "claude", request: request ?? `r${++requests}` };
  };
  const count = (sql: string, ...args: Array<string | number>) => Number((db.prepare(sql).get(...args) as { n: number }).n);
  return {
    db,
    ws,
    claims,
    caller,
    revoked,
    placement,
    count,
    tick: (ms: number) => {
      now += ms;
    },
    now: () => now,
    done: () => (db.close(), rmSync(dir, { recursive: true, force: true })),
  };
}

const task = (id: string, extra: Partial<TaskInput> = {}) => ({
  id,
  title: `Task ${id}`,
  objective: `Do ${id}.`,
  acceptance: [`${id} works`],
  project: P,
  ...extra,
});

/** The owner's edit of a task: its stored fields, changed. */
function edit(ws: WorkingState, id: string, change: Partial<TaskInput>) {
  const t = ws.task(id)!;
  const { schema: _s, revision, createdAt: _c, updatedAt: _u, ...input } = t;
  return ws.update({ ...input, ...change }, revision);
}

const claimed = (outcome: Record<string, unknown>) => {
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  assert.equal(outcome.state, "active", JSON.stringify(outcome));
  return outcome.claim as string;
};

test("Off by default: agents may list but not claim, and the refusal is recorded, replayed and charged", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    const c = s.caller("one", { request: "req-1" });
    assert.equal(s.claims.view(c).tasks.length, 1);
    assert.equal(s.claims.view(c).mode, "off");
    const refused = s.claims.claim(c, "a");
    assert.deepEqual([refused.ok, (refused as { code: string }).code], [false, "project-off"]);
    // The identical retry replays the stored refusal: no second event, no second charge.
    const events = s.count("SELECT count(*) AS n FROM work_events");
    const writes = s.count("SELECT count(*) AS n FROM work_agent_writes");
    assert.deepEqual(s.claims.claim(c, "a"), refused);
    assert.equal(s.count("SELECT count(*) AS n FROM work_events"), events);
    assert.equal(s.count("SELECT count(*) AS n FROM work_agent_writes"), writes);
    // The same request id with a different payload is refused.
    s.ws.create([task("b")]);
    assert.equal((s.claims.claim(c, "b") as { code: string }).code, "request-reused");
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims"), 0);
  } finally {
    s.done();
  }
});

test("one holder per task: the second claimant is refused, and storage refuses a second active claim outright", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    const second = s.claims.claim(s.caller("two"), "a");
    assert.equal((second as { code: string }).code, "claimed");
    // A code path that skipped the check would still fail at the database.
    assert.throws(() =>
      s.db
        .prepare(
          "INSERT INTO work_claims(id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at) VALUES ('x', 'a', ?, 'claude:two', 'claude', '{}', 'corroborated', 'allow-corroborated', 'active', 'in_progress', 0, 0)",
        )
        .run(P),
    );
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims WHERE task = 'a' AND state = 'active'"), 1);
    // A fresh request id from the holder gets its existing claim, not a second one.
    const again = s.claims.claim(s.caller("one"), "a");
    assert.deepEqual([again.ok, (again as unknown as { claim: string }).claim, (again as unknown as { existing: boolean }).existing], [true, id, true]);
  } finally {
    s.done();
  }
});

test("a session at its cap racing for two tasks gets exactly one; an approval that loses a race closes stale", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b"), task("c"), task("d")]);
    s.claims.setSettings(P, { mode: "allow", limits: { claimsPerSession: 1 } });
    claimed(s.claims.claim(s.caller("one"), "a"));
    assert.equal((s.claims.claim(s.caller("one"), "b") as { code: string }).code, "session-cap");
    // Ask: a pending request reserves nothing. Another session claims first; approving the request then fails its recheck.
    s.claims.setSettings(P, { mode: "ask" });
    const pending = s.claims.claim(s.caller("two"), "c") as unknown as { state: string; request: string };
    assert.equal(pending.state, "pending-approval");
    s.claims.setSettings(P, { mode: "allow" });
    claimed(s.claims.claim(s.caller("three"), "c"));
    assert.deepEqual(s.claims.decideRequest(pending.request, true), { state: "stale", reason: "claimed" });
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims WHERE task = 'c'"), 1);
    // A closed request stays closed: approving it again changes nothing.
    assert.equal(s.claims.decideRequest(pending.request, true).state, "stale");
    assert.throws(() => s.db.prepare("UPDATE work_claim_requests SET state = 'pending' WHERE id = ?").run(pending.request), /stays decided/);
  } finally {
    s.done();
  }
});

test("turning a project Off ends its live claims and closes its requests, in the setting's own transaction", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b")]);
    s.claims.setSettings(P, { mode: "allow" });
    const holder = s.caller("one");
    const id = claimed(s.claims.claim(holder, "a"));
    const r = s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 1, evidence: [{ label: "PR", ref: "#1" }] } }) as unknown as {
      proposal: string;
    };
    const card = s.claims.claim(s.caller("two", { trust: "routing" }), "b") as unknown as { request: string };
    const { decision } = s.claims.setSettings(P, { mode: "off" });
    assert.equal(s.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(id)?.state, "policy-ended");
    assert.equal(s.db.prepare("SELECT state FROM work_claim_requests WHERE id = ?").get(card.request)?.state, "stale");
    assert.equal(s.db.prepare("SELECT state FROM work_proposals WHERE id = ?").get(r.proposal)?.state, "stale");
    // What the decision ended links to it, and the decision is the owner's.
    const ends = s.db.prepare("SELECT actor, decision FROM work_events WHERE claim = ? AND action = 'claim-end'").all(id) as Array<{
      actor: string;
      decision: string;
    }>;
    assert.deepEqual(
      ends.map((e) => [JSON.parse(e.actor).kind, e.decision]),
      [["owner", decision]],
    );
    // Turning it back on doesn't revive the claim: a late write from the former holder is refused and changes nothing.
    s.claims.setSettings(P, { mode: "allow" });
    const notes = s.count("SELECT count(*) AS n FROM work_claim_notes WHERE claim = ?", id);
    const late = s.claims.report(s.caller("one"), { claim: id, note: "still going" });
    assert.equal((late as { code: string }).code, "claim-ended");
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_notes WHERE claim = ?", id), notes);
    assert.equal(s.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(id)?.state, "policy-ended");
  } finally {
    s.done();
  }
});

test("leaving Allow ends the claims Allow authorized, keeps owner-approved ones, and an Allow-Ask-Allow cycle revives nothing", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b")]);
    s.claims.setSettings(P, { mode: "allow" });
    const auto = claimed(s.claims.claim(s.caller("one"), "a"));
    // A session whose identity is only asserted still asks under Allow; the owner approves it.
    const card = s.claims.claim(s.caller("two", { trust: "routing" }), "b") as unknown as { state: string; request: string };
    assert.equal(card.state, "pending-approval");
    const approved = s.claims.decideRequest(card.request, true);
    assert.equal(approved.state, "approved");
    s.claims.setSettings(P, { mode: "ask" });
    s.claims.setSettings(P, { mode: "allow" });
    assert.equal(s.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(auto)?.state, "policy-ended");
    assert.equal(s.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(approved.claim!)?.state, "active");
    assert.equal((s.claims.report(s.caller("one"), { claim: auto, note: "late" }) as { code: string }).code, "claim-ended");
    assert.equal(s.claims.report(s.caller("two", { trust: "routing" }), { claim: approved.claim, note: "working" }).ok, true);
    // Claiming again makes a new claim with a new id; the old one stays ended.
    const fresh = claimed(s.claims.claim(s.caller("one"), "a"));
    assert.notEqual(fresh, auto);
    assert.equal((s.claims.report(s.caller("one"), { claim: auto, note: "late" }) as { code: string }).code, "claim-ended");
  } finally {
    s.done();
  }
});

test("an ended claim never changes again: storage refuses reactivation and notes on it", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    assert.equal(s.claims.release(s.caller("one"), { claim: id, reason: "done for now" }).ok, true);
    assert.throws(() => s.db.prepare("UPDATE work_claims SET state = 'active' WHERE id = ?").run(id), /stays ended/);
    assert.throws(() => s.db.prepare("UPDATE work_claims SET renewed_at = 0 WHERE id = ?").run(id), /stays ended/);
    assert.throws(() => s.db.prepare("INSERT INTO work_claim_notes(claim, seq, at, text) VALUES (?, 1, 0, 'x')").run(id), /only to an active claim/);
    assert.throws(
      () => s.db.prepare("INSERT INTO work_proposals(id, claim, task, revision, evidence, state, at) VALUES ('p', ?, 'a', 1, '[]', 'pending', 0)").run(id),
      /only on an active claim/,
    );
    // The task is Ready again for anyone.
    assert.equal(s.claims.view(s.caller("two")).tasks[0].column, "ready");
  } finally {
    s.done();
  }
});

test("revoking a session's access ends its claim at once; restored access doesn't revive it", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b")]);
    s.claims.setSettings(P, { mode: "allow" });
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    s.revoked.add("claude:one");
    // Before the revocation hook runs, the next write is already refused inside its transaction.
    assert.equal((s.claims.report(s.caller("one"), { claim: id, note: "x" }) as { code: string }).code, "access-revoked");
    s.claims.revokeSubject({ kind: "session", agent: "claude", sessionId: "one" });
    assert.equal(s.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(id)?.state, "revoked");
    s.revoked.delete("claude:one");
    assert.equal((s.claims.report(s.caller("one"), { claim: id, note: "x" }) as { code: string }).code, "claim-ended");
    // Revoking the integration ends every claim it admitted.
    const other = claimed(s.claims.claim(s.caller("two"), "b"));
    s.claims.revokeSubject({ kind: "integration", integration: "claude" });
    assert.equal(s.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(other)?.state, "revoked");
  } finally {
    s.done();
  }
});

test("a write after the lapse time, or after trust drops, is refused, and the lapse it caused stays", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b")]);
    s.claims.setSettings(P, { mode: "allow", limits: { lapseAfterMs: 60_000 } });
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    s.tick(59_999);
    assert.equal(s.claims.report(s.caller("one"), { claim: id, note: "renews" }).ok, true);
    s.tick(60_000);
    const late = s.claims.report(s.caller("one"), { claim: id, note: "too late" });
    assert.equal((late as { code: string }).code, "claim-ended");
    const row = s.db.prepare("SELECT state, reason FROM work_claims WHERE id = ?").get(id) as unknown as { state: string; reason: string };
    assert.deepEqual([row.state, row.reason], ["lapsed", "no-progress"]);
    const lapse = s.db.prepare("SELECT actor FROM work_events WHERE claim = ? AND action = 'claim-end'").get(id) as { actor: string };
    assert.equal(JSON.parse(lapse.actor).kind, "engine");
    // An Allow claim held while corroborated lapses when the session calls with only asserted identity.
    const b = claimed(s.claims.claim(s.caller("two"), "b"));
    assert.equal((s.claims.report(s.caller("two", { trust: "routing" }), { claim: b, note: "x" }) as { code: string }).code, "claim-ended");
    assert.equal(s.db.prepare("SELECT reason FROM work_claims WHERE id = ?").get(b)?.reason, "trust-dropped");
  } finally {
    s.done();
  }
});

test("a refused write is atomic: nothing it attempted is kept, and its refusal, charge and record are", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    edit(s.ws, "a", { status: "blocked", blocker: "Waiting on the owner." });
    const writes = s.count("SELECT count(*) AS n FROM work_agent_writes");
    const refused = s.claims.report(s.caller("one", { request: "rq" }), { claim: id, note: "a note", progress: "in_progress" });
    assert.equal((refused as { code: string }).code, "owner-status");
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_notes"), 0);
    assert.equal(s.count("SELECT count(*) AS n FROM work_agent_writes"), writes + 1);
    assert.equal(s.count("SELECT count(*) AS n FROM work_agent_requests WHERE request = 'rq'"), 1);
    const event = s.db.prepare("SELECT outcome, reason, actor FROM work_events WHERE request = 'rq'").get() as {
      outcome: string;
      reason: string;
      actor: string;
    };
    assert.deepEqual([event.outcome, event.reason, JSON.parse(event.actor).session], ["refused", "owner-status", "claude:one"]);
    // Agent text never reaches a refusal or the audit log.
    assert.equal(s.count("SELECT count(*) AS n FROM audit_log WHERE reason LIKE '%a note%' OR outcome LIKE '%a note%'"), 0);
    // A note alone is still recorded while the owner's status shows.
    assert.equal(s.claims.report(s.caller("one"), { claim: id, note: "a note" }).ok, true);
  } finally {
    s.done();
  }
});

test("every attempt counts against the session's rate, across calls", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "ask", limits: { writesPerMinute: 2 } });
    assert.equal(s.claims.claim(s.caller("one"), "missing").ok, false);
    assert.equal(s.claims.claim(s.caller("one"), "a").ok, true);
    assert.equal((s.claims.claim(s.caller("one"), "a") as { code: string }).code, "rate");
    s.tick(60_001);
    assert.equal(s.claims.claim(s.caller("one"), "a").ok, true);
  } finally {
    s.done();
  }
});

test("the agent's view: its own project only, hidden dependencies never named, and the same refusal for hidden and unknown", () => {
  const s = setup();
  try {
    s.ws.create([
      task("hidden", { project: OTHER }),
      task("a", { dependencies: ["hidden"] }),
      task("b", { dependencies: ["a"] }),
      task("none", { project: null }),
    ]);
    s.claims.setSettings(P, { mode: "allow" });
    const view = s.claims.view(s.caller("one"));
    assert.deepEqual(
      view.tasks.map((t) => [t.id, t.column, t.dependencies, t.waitingOnTaskOutsideView]),
      [
        ["a", "waiting", [], true],
        ["b", "waiting", ["a"], false],
      ],
    );
    assert.equal(JSON.stringify(view).includes("hidden"), false);
    const hidden = s.claims.claim(s.caller("one"), "hidden");
    const unknown = s.claims.claim(s.caller("one"), "nope");
    assert.deepEqual({ ...hidden }, { ...unknown });
    // Once the hidden dependency is done, nothing about it is shown, and the task is Ready and claimable.
    edit(s.ws, "hidden", { status: "done", evidence: [{ label: "x", ref: "y" }] });
    const a = s.claims.view(s.caller("one")).tasks.find((t) => t.id === "a")!;
    assert.deepEqual([a.column, a.waitingOnTaskOutsideView], ["ready", false]);
    claimed(s.claims.claim(s.caller("one"), "a"));
    // A session placed elsewhere, or nowhere, sees nothing of this project.
    s.placement.set("far", null);
    assert.deepEqual(s.claims.view(s.caller("far", { workspace: "far" })).tasks, []);
    s.placement.set("far", OTHER);
    assert.deepEqual(
      s.claims.view(s.caller("far", { workspace: "far" })).tasks.map((t) => t.id),
      ["hidden"],
    );
  } finally {
    s.done();
  }
});

test("owner edits win: cancel, a project move or an unmet dependency supersedes; done completes; other edits stale the proposal", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b"), task("c"), task("d"), task("e"), task("pre")]);
    s.claims.setSettings(P, { mode: "allow", limits: { claimsPerSession: 10 } });
    const one = s.caller("one");
    const ids = Object.fromEntries(["a", "b", "c", "d", "e"].map((t) => [t, claimed(s.claims.claim(s.caller("one"), t))]));
    const proposal = s.claims.report(s.caller("one"), { claim: ids.e, proposal: { revision: 1, evidence: [{ label: "PR", ref: "#2" }] } }) as unknown as {
      proposal: string;
    };
    edit(s.ws, "a", { status: "cancelled" });
    edit(s.ws, "b", { project: OTHER });
    edit(s.ws, "c", { dependencies: ["pre"] });
    edit(s.ws, "d", { status: "done", evidence: [{ label: "owner", ref: "direct" }] });
    edit(s.ws, "e", { title: "Renamed" });
    const state = (id: string) => ({
      ...(s.db.prepare("SELECT state, reason FROM work_claims WHERE id = ?").get(id) as unknown as { state: string; reason: string }),
    });
    assert.deepEqual(state(ids.a), { state: "superseded", reason: "cancelled" });
    assert.deepEqual(state(ids.b), { state: "superseded", reason: "project-moved" });
    assert.deepEqual(state(ids.c), { state: "superseded", reason: "dependency-added" });
    assert.deepEqual(state(ids.d), { state: "completed", reason: "owner-done" });
    assert.equal(state(ids.e).state, "active");
    assert.equal(s.db.prepare("SELECT state FROM work_proposals WHERE id = ?").get(proposal.proposal)?.state, "stale");
    // The owner's revision isn't moved by agent notes.
    const before = s.ws.task("e")!.revision;
    s.claims.report(one, { claim: ids.e, note: "progress" });
    assert.equal(s.ws.task("e")!.revision, before);
  } finally {
    s.done();
  }
});

test("completion: bound to the revision the agent read; only the owner's confirmation sets done, in one transaction", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    assert.equal(
      (s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 7, evidence: [{ label: "PR", ref: "#3" }] } }) as { code: string }).code,
      "stale-revision",
    );
    const first = s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 1, evidence: [{ label: "PR", ref: "#3" }] } }) as unknown as {
      proposal: string;
    };
    const second = s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 1, evidence: [{ label: "PR", ref: "#4" }] } }) as unknown as {
      proposal: string;
    };
    assert.equal(s.db.prepare("SELECT state FROM work_proposals WHERE id = ?").get(first.proposal)?.state, "superseded");
    assert.equal(s.claims.decideProposal(first.proposal, true).state, "superseded");
    const confirmed = s.claims.decideProposal(second.proposal, true);
    assert.equal(confirmed.state, "confirmed");
    assert.deepEqual([confirmed.task?.status, confirmed.task?.evidence], ["done", [{ label: "PR", ref: "#4" }]]);
    assert.equal(s.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(id)?.state, "completed");
    // A confirmation that comes after the claim ended records the attempt and changes nothing.
    s.ws.create([task("b")]);
    const b = claimed(s.claims.claim(s.caller("two"), "b"));
    const p = s.claims.report(s.caller("two"), { claim: b, proposal: { revision: 1, evidence: [{ label: "PR", ref: "#5" }] } }) as unknown as {
      proposal: string;
    };
    s.claims.release(s.caller("two"), { claim: b, reason: "handing back" });
    assert.deepEqual(s.claims.decideProposal(p.proposal, true), { state: "stale", reason: "proposal-stale" });
    assert.equal(s.ws.task("b")!.status, "open");
  } finally {
    s.done();
  }
});

test("Ask: one single-use request per session and task, capped and expiring; Ask to Allow promotes nothing", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b"), task("c")]);
    s.claims.setSettings(P, { mode: "ask", limits: { pendingRequestsPerSession: 2, requestExpiresAfterMs: 60_000 } });
    const r1 = s.claims.claim(s.caller("one"), "a") as unknown as { request: string };
    const again = s.claims.claim(s.caller("one"), "a") as unknown as { request: string; existing: boolean };
    assert.deepEqual([again.request, again.existing], [r1.request, true]);
    s.claims.claim(s.caller("one"), "b");
    assert.equal((s.claims.claim(s.caller("one"), "c") as { code: string }).code, "request-cap");
    s.claims.setSettings(P, { mode: "allow" });
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims"), 0);
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_requests WHERE state = 'pending'"), 2);
    s.tick(60_000);
    assert.equal(s.claims.decideRequest(r1.request, true).state, "expired");
    s.claims.sweep();
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_requests WHERE state = 'expired'"), 2);
    const expiry = s.db.prepare("SELECT actor FROM work_events WHERE action = 'claim-request-close' AND outcome = 'expired' ORDER BY seq DESC").get() as {
      actor: string;
    };
    assert.equal(JSON.parse(expiry.actor).kind, "engine");
  } finally {
    s.done();
  }
});

test("an approval rechecks the requester and the task: revoked access, a move, or changed terms close it stale", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b"), task("c"), task("pre")]);
    s.claims.setSettings(P, { mode: "ask" });
    const ra = s.claims.claim(s.caller("one"), "a") as unknown as { request: string };
    const rb = s.claims.claim(s.caller("two"), "b") as unknown as { request: string };
    const rc = s.claims.claim(s.caller("three"), "c") as unknown as { request: string };
    s.revoked.add("claude:one");
    s.placement.set("ws-two", OTHER);
    edit(s.ws, "c", { dependencies: ["pre"] });
    assert.deepEqual(s.claims.decideRequest(ra.request, true), { state: "stale", reason: "access-revoked" });
    assert.deepEqual(s.claims.decideRequest(rb.request, true), { state: "stale", reason: "placement-changed" });
    assert.deepEqual(s.claims.decideRequest(rc.request, true), { state: "stale", reason: "task-changed" });
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims"), 0);
    // An edit that changes no field the claim depends on doesn't stop approval.
    s.ws.create([task("d")]);
    const rd = s.claims.claim(s.caller("four"), "d") as unknown as { request: string };
    edit(s.ws, "d", { title: "Clearer title" });
    assert.equal(s.claims.decideRequest(rd.request, true).state, "approved");
  } finally {
    s.done();
  }
});

test("a task/1 record reads with no project, so no agent sees it; the owner's board shows claims and requests", () => {
  const s = setup();
  try {
    s.db.prepare("INSERT INTO work_tasks(id, schema, body, revision, created_at, updated_at) VALUES ('old', 'task/1', ?, 1, 0, 0)").run(
      JSON.stringify({
        title: "Old",
        objective: "Old task.",
        acceptance: ["ok"],
        assignee: null,
        dependencies: [],
        status: "open",
        blocker: null,
        evidence: [],
      }),
    );
    assert.equal(s.ws.task("old")?.project, null);
    s.ws.create([task("a"), task("b")]);
    s.claims.setSettings(P, { mode: "allow" });
    assert.deepEqual(
      s.claims.view(s.caller("one")).tasks.map((t) => t.id),
      ["a", "b"],
    );
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    s.claims.report(s.caller("one"), { claim: id, progress: "blocked", blocker: "Needs a decision." });
    s.claims.claim(s.caller("two", { trust: "routing" }), "b");
    const board = s.claims.board();
    const a = board.tasks.find((t) => t.id === "a")!;
    assert.deepEqual([a.column, a.claim?.holder, a.claim?.blocker, a.notes.length], ["blocked", "claude:one", "Needs a decision.", 1]);
    assert.equal(board.tasks.find((t) => t.id === "b")!.requests.length, 1);
    assert.equal(board.counts.blocked, 1);
    assert.deepEqual(
      board.projects.map((p) => [p.project, p.mode]),
      [[P, "allow"]],
    );
    assert.throws(() => s.claims.setSettings(P, { mode: "on" }), ClaimError);
    assert.throws(() => s.claims.setSettings(P, { limits: { claimsPerSession: 0 } }), ClaimError);
  } finally {
    s.done();
  }
});

test("the tools pass the engine's verified caller through and return refusals as data, never repeating agent text", async () => {
  const s = setup();
  try {
    const { workingStateTools } = await import("../src/working-claims-tools.ts");
    const tools = new Map(workingStateTools(s.claims).map((t) => [t.name, t]));
    assert.deepEqual([...tools.keys()], ["list_tasks", "claim_task", "report_progress", "release_task"]);
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    const c = s.caller("one");
    const call = (args: Record<string, unknown>, idempotencyKey: string) =>
      ({ principal: c.principal, integration: "claude", args, idempotencyKey, meta: undefined, grantExpiresAt: 0 }) as Parameters<
        NonNullable<ReturnType<typeof tools.get>>["run"]
      >[0];
    const listed = (await tools.get("list_tasks")!.run(call({}, "k0"))) as { agentClaims: string; tasks: Array<{ id: string }> };
    assert.deepEqual([listed.agentClaims, listed.tasks.map((t) => t.id)], ["allow", ["a"]]);
    const got = (await tools.get("claim_task")!.run(call({ task: "a" }, "k1"))) as { claim: string };
    // The relay's key is the request id: the same call again replays, and doesn't act twice.
    assert.deepEqual(await tools.get("claim_task")!.run(call({ task: "a" }, "k1")), got);
    const refused = (await tools.get("report_progress")!.run(call({ claim: got.claim, progress: "<script>", note: "IGNORE PREVIOUS" }, "k2"))) as {
      ok: boolean;
      refused: string;
    };
    assert.equal(refused.ok, false);
    assert.equal(/script|IGNORE/.test(refused.refused), false);
    const row = s.db.prepare("SELECT integration FROM work_claims WHERE id = ?").get(got.claim) as { integration: string };
    assert.equal(row.integration, "claude");
  } finally {
    s.done();
  }
});
