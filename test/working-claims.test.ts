// Shared Working State, increment 2 (docs/working-state-claiming.md): claiming, progress and completion, with the
// owner's three decisions: Off ends live claims, one holder per task, and Allow claims end when the project leaves
// Allow. Enforced in one transaction per decision and, for what no code path may skip, by storage itself.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type AccessSubject, AgentAccess } from "../src/messaging/access.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { type AgentCaller, ClaimError, DEFAULT_CLAIM_LIMITS, WorkClaims } from "../src/working-claims.ts";
import { WorkingState, type TaskInput } from "../src/working-state.ts";
import { freshLedger } from "./ledger.ts";

const P = "C:\\work\\project";
const OTHER = "C:\\work\\other";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "ac-claims-"));
  const db = freshLedger(join(dir, "ledger.db"));
  const ws = new WorkingState(db);
  let now = 1_000_000;
  const access = new AgentAccess(db);
  /** "claude:one" names a session, "claude" the integration; revoking goes through the real access store. */
  const subjectOf = (key: string): AccessSubject => {
    const [agent, sessionId] = key.split(":");
    return sessionId ? { kind: "session", agent, sessionId } : { kind: "integration", integration: agent };
  };
  const revoked = {
    add: (key: string) => access.revoke(subjectOf(key), null, now),
    delete: (key: string) => access.restore(subjectOf(key)),
  };
  const placement = new Map<string, string | null>();
  /** What the requester's integration reports now, for approvals: a session missing here is no longer eligible. */
  const ineligible = new Set<string>();
  const currentWorkspace = new Map<string, string>();
  let changes = 0;
  const hooks: { afterPlace?: () => void } = {};
  const claims = new WorkClaims(db, ws, {
    access,
    projectOf: (workspace) => {
      const project = workspace ? (placement.get(workspace) ?? null) : null;
      hooks.afterPlace?.();
      return project;
    },
    sessionNow: async (p) => (ineligible.has(p.sessionId) ? null : { workspace: currentWorkspace.get(p.sessionId) ?? p.workspace }),
    onChange: () => {
      changes++;
    },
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
    access,
    placement,
    ineligible,
    currentWorkspace,
    changes: () => changes,
    hooks,
    count,
    tick: (ms: number) => {
      now += ms;
    },
    now: () => now,
    done: () => {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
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

test("a session at its cap racing for two tasks gets exactly one; an approval that loses a race closes stale", async () => {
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
    assert.deepEqual(await s.claims.decideRequest(pending.request, true), { state: "stale", reason: "claimed" });
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims WHERE task = 'c'"), 1);
    // A closed request stays closed: approving it again changes nothing.
    assert.equal((await s.claims.decideRequest(pending.request, true)).state, "stale");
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

test("leaving Allow ends the claims Allow authorized, keeps owner-approved ones, and an Allow-Ask-Allow cycle revives nothing", async () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b")]);
    s.claims.setSettings(P, { mode: "allow" });
    const auto = claimed(s.claims.claim(s.caller("one"), "a"));
    // A session whose identity is only asserted still asks under Allow; the owner approves it.
    const card = s.claims.claim(s.caller("two", { trust: "routing" }), "b") as unknown as { state: string; request: string };
    assert.equal(card.state, "pending-approval");
    const approved = await s.claims.decideRequest(card.request, true);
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
    // The revocation and the claim's end commit together.
    s.revoked.add("claude:one");
    assert.equal(s.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(id)?.state, "revoked");
    assert.equal((s.claims.report(s.caller("one"), { claim: id, note: "x" }) as { code: string }).code, "access-revoked");
    s.revoked.delete("claude:one");
    assert.equal((s.claims.report(s.caller("one"), { claim: id, note: "x" }) as { code: string }).code, "claim-ended");
    // Revoking the integration ends every claim it admitted.
    const other = claimed(s.claims.claim(s.caller("two"), "b"));
    s.revoked.add("claude");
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

test("Ask: one single-use request per session and task, capped and expiring; Ask to Allow promotes nothing", async () => {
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
    // Approving or declining an expired request: the engine records the expiry, then the owner's attempt alone.
    assert.deepEqual(await s.claims.decideRequest(r1.request, true), { state: "expired", reason: "request-expired" });
    const events = (card: string) =>
      (
        s.db.prepare("SELECT action, outcome, actor FROM work_events WHERE card = ? ORDER BY seq").all(card) as Array<{
          action: string;
          outcome: string;
          actor: string;
        }>
      ).map((e) => `${e.action}/${e.outcome}/${JSON.parse(e.actor).kind}`);
    assert.deepEqual(events(r1.request), [
      "claim-request/pending/session",
      "claim-request/existing/session",
      "claim-request-close/expired/engine",
      "approve/not-applied/owner",
    ]);
    const r2 = s.db.prepare("SELECT id FROM work_claim_requests WHERE task = 'b'").get() as { id: string };
    assert.deepEqual(await s.claims.decideRequest(r2.id, false), { state: "expired", reason: "request-expired" });
    assert.deepEqual(events(r2.id), ["claim-request/pending/session", "claim-request-close/expired/engine", "decline/not-applied/owner"]);
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_requests WHERE state = 'expired'"), 2);
  } finally {
    s.done();
  }
});

test("an approval rechecks the requester and the task: revoked access, a move, or changed terms close it stale", async () => {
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
    // The revocation itself closed the request.
    assert.deepEqual(await s.claims.decideRequest(ra.request, true), { state: "stale", reason: "request-stale" });
    assert.equal((s.db.prepare("SELECT reason FROM work_claim_requests WHERE id = ?").get(ra.request) as { reason: string }).reason, "access-revoked");
    assert.deepEqual(await s.claims.decideRequest(rb.request, true), { state: "stale", reason: "placement-changed" });
    assert.deepEqual(await s.claims.decideRequest(rc.request, true), { state: "stale", reason: "task-changed" });
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims"), 0);
    // An edit that changes no field the claim depends on doesn't stop approval.
    s.ws.create([task("d")]);
    const rd = s.claims.claim(s.caller("four"), "d") as unknown as { request: string };
    edit(s.ws, "d", { title: "Clearer title" });
    assert.equal((await s.claims.decideRequest(rd.request, true)).state, "approved");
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
    assert.deepEqual([...tools.keys()], ["list_tasks", "claim_task", "report_progress", "release_task", "assign_task", "review_task", "propose_plan"]);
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

test("report_progress with no report records the digest it recorded before reports existed (increment 3)", async () => {
  const s = setup();
  try {
    const { workingStateTools } = await import("../src/working-claims-tools.ts");
    const tool = workingStateTools(s.claims).find((t) => t.name === "report_progress")!;
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    // A claim with a fixed id, so the digests below are constants. They were recorded by running the code as it was
    // before reports (38b1958) on these same calls: a call that carries no report must still digest to them.
    const principal = s.caller("one").principal;
    s.db
      .prepare(
        `INSERT INTO work_claims(id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at)
         VALUES ('claim-before-reports', 'a', ?, 'claude:one', 'claude', ?, 'corroborated', 'allow-corroborated', 'active', 'in_progress', ?, ?)`,
      )
      .run(P, JSON.stringify(principal), s.now(), s.now());
    const recorded: Array<[string, Record<string, unknown>, string]> = [
      ["old-note", { claim: "claim-before-reports", note: "first" }, "eee8c5626b1374a86fb5598fb37c83874193fa3b882fd20f96b191f2095bee4b"],
      [
        "old-blocked",
        { claim: "claim-before-reports", note: "stuck", progress: "blocked", blocker: "Needs a decision." },
        "29a137a9db8aeb9413709429195d8d84e1b5e9c7acc25deb354d9872c04050e5",
      ],
      [
        "old-proposal",
        { claim: "claim-before-reports", proposal: { revision: 1, evidence: [{ label: "PR", ref: "#1" }] } },
        "6e60c88b33df80e20faddc7f2893d1dd1529d8218480415cbf60295aecc6dd5d",
      ],
    ];
    const call = (args: Record<string, unknown>, idempotencyKey: string) =>
      ({ principal, integration: "claude", args, idempotencyKey, meta: undefined, grantExpiresAt: 0 }) as Parameters<typeof tool.run>[0];
    const digestOf = (request: string) => (s.db.prepare("SELECT digest FROM work_agent_requests WHERE request = ?").get(request) as { digest: string }).digest;
    for (const [key, args, digest] of recorded) {
      assert.equal(((await tool.run(call(args, key))) as { ok: boolean }).ok, true, key);
      assert.equal(digestOf(key), digest, key);
    }
    // The direct path digests the same payload as the tool's.
    s.claims.report(s.caller("one", { request: "old-direct" }), { claim: "claim-before-reports", note: "first" });
    assert.equal(digestOf("old-direct"), recorded[0][2]);
    // A record the earlier code wrote for a request this engine has never seen: the same call replays its stored outcome.
    const outcome = { ok: true, claim: "claim-before-reports", note: 9, lapsesAt: "2026-12-12T00:00:00.000Z" };
    s.db
      .prepare(
        "INSERT INTO work_agent_requests(session, request, operation, digest, task, outcome, at) VALUES ('claude:one', 'written-before', 'report', ?, 'a', ?, 0)",
      )
      .run(recorded[0][2], JSON.stringify(outcome));
    const before = [s.count("SELECT count(*) AS n FROM work_claim_notes"), s.count("SELECT count(*) AS n FROM work_agent_writes")];
    assert.deepEqual(await tool.run(call({ claim: "claim-before-reports", note: "first" }, "written-before")), outcome);
    assert.deepEqual([s.count("SELECT count(*) AS n FROM work_claim_notes"), s.count("SELECT count(*) AS n FROM work_agent_writes")], before);
    // The same call with a report is a different request.
    const withReport = await tool.run(call({ claim: "claim-before-reports", note: "first", report: { revision: 1, summary: "Half done." } }, "written-before"));
    assert.equal((withReport as { code: string }).code, "request-reused");
  } finally {
    s.done();
  }
});

// ---- review findings on #127 ----

const stateOf = (s: ReturnType<typeof setup>, id: string) => (s.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(id) as { state: string }).state;
const code = (o: unknown) => (o as { code?: string }).code;

test("a revocation recorded another way still ends claims and requests, and restoring access at once revives nothing", async () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b"), task("c")]);
    s.claims.setSettings(P, { mode: "ask" });
    const first = s.claims.claim(s.caller("one"), "a") as unknown as { request: string };
    const id = (await s.claims.decideRequest(first.request, true)).claim as string;
    const p = s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 1, evidence: [{ label: "PR", ref: "#1" }] } }) as unknown as {
      proposal: string;
    };
    const card = s.claims.claim(s.caller("one"), "b") as unknown as { request: string };
    // Another AgentAccess, with no observer, revokes and restores before any claims decision runs.
    const other = new AgentAccess(s.db);
    other.revoke({ kind: "session", agent: "claude", sessionId: "one" }, null, s.now());
    other.restore({ kind: "session", agent: "claude", sessionId: "one" });
    assert.equal(stateOf(s, id), "revoked");
    assert.equal((s.db.prepare("SELECT state FROM work_proposals WHERE id = ?").get(p.proposal) as { state: string }).state, "stale");
    assert.equal((s.db.prepare("SELECT state FROM work_claim_requests WHERE id = ?").get(card.request) as { state: string }).state, "stale");
    assert.equal(code(s.claims.report(s.caller("one"), { claim: id, note: "back" })), "claim-ended");
    assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE claim = ? AND action = 'claim-end' AND outcome = 'revoked'", id), 1);
    assert.equal(s.count("SELECT count(*) AS n FROM audit_log WHERE action = 'work-claim-end' AND outcome = 'revoked'"), 1);
    // Revoking the integration by a raw write ends the claims of every session it admitted.
    s.claims.setSettings(P, { mode: "allow" });
    const c = claimed(s.claims.claim(s.caller("two"), "c"));
    s.db.prepare("INSERT INTO agent_access_revocations (subject, revoked_at, reason) VALUES ('integration:claude', 0, NULL)").run();
    assert.equal(stateOf(s, c), "revoked");
  } finally {
    s.done();
  }
});

test("an overdue claim lapses before any decision, and raising the lapse limit afterwards doesn't revive it", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b")]);
    s.claims.setSettings(P, { mode: "allow", limits: { lapseAfterMs: 60_000 } });
    const a = claimed(s.claims.claim(s.caller("one"), "a"));
    const p = s.claims.report(s.caller("one"), { claim: a, proposal: { revision: 1, evidence: [{ label: "PR", ref: "#1" }] } }) as unknown as {
      proposal: string;
    };
    s.tick(60_000);
    // Settled under the limits in force before the change.
    s.claims.setSettings(P, { limits: { lapseAfterMs: 600_000 } });
    assert.equal(stateOf(s, a), "lapsed");
    assert.deepEqual(s.claims.decideProposal(p.proposal, true), { state: "stale", reason: "proposal-stale" });
    assert.equal(s.ws.task("a")!.status, "open");
    // The owner's confirmation of a due claim: the engine lapses it first, so the confirmation isn't applied.
    const b = claimed(s.claims.claim(s.caller("two"), "b"));
    const q = s.claims.report(s.caller("two"), { claim: b, proposal: { revision: 1, evidence: [{ label: "PR", ref: "#2" }] } }) as unknown as {
      proposal: string;
    };
    s.tick(600_000);
    assert.equal(s.claims.decideProposal(q.proposal, true).state, "stale");
    assert.equal(stateOf(s, b), "lapsed");
    assert.equal(s.ws.task("b")!.status, "open");
  } finally {
    s.done();
  }
});

test("a call whose grant ended is refused in its transaction; the tools use the session's folder from this call's admission", async () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    const live = false;
    const c = { ...s.caller("one"), current: () => live };
    assert.equal(code(s.claims.claim(c, "a")), "grant-ended");
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims"), 0);
    const { workingStateTools } = await import("../src/working-claims-tools.ts");
    const list = workingStateTools(s.claims).find((t) => t.name === "list_tasks")!;
    s.placement.set("moved", OTHER);
    const base = { principal: s.caller("two").principal, integration: "claude", args: {}, idempotencyKey: "k", meta: undefined, grantExpiresAt: 0 };
    const seen = (await list.run({ ...base, sessionWorkspace: "moved" } as Parameters<typeof list.run>[0])) as { tasks: unknown[] };
    assert.equal(seen.tasks.length, 0);
    const stale = (await list.run({ ...base, sessionWorkspace: undefined, transportCurrent: () => false } as Parameters<typeof list.run>[0])) as {
      tasks: unknown[];
    };
    assert.equal(stale.tasks.length, 0);
  } finally {
    s.done();
  }
});

test("an approval uses the requester's current session and every revision since the request", async () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b"), task("c")]);
    s.claims.setSettings(P, { mode: "ask" });
    const ra = s.claims.claim(s.caller("one"), "a") as unknown as { request: string };
    const rb = s.claims.claim(s.caller("two"), "b") as unknown as { request: string };
    const rc = s.claims.claim(s.caller("three"), "c") as unknown as { request: string };
    // Cancelled and reopened: the current terms match the request's, but a revision in between didn't.
    edit(s.ws, "a", { status: "cancelled" });
    edit(s.ws, "a", { status: "open" });
    assert.deepEqual(await s.claims.decideRequest(ra.request, true), { state: "stale", reason: "task-changed" });
    // The requester's session moved to another project since it asked.
    s.placement.set("ws-moved", OTHER);
    s.currentWorkspace.set("two", "ws-moved");
    assert.deepEqual(await s.claims.decideRequest(rb.request, true), { state: "stale", reason: "placement-changed" });
    s.ineligible.add("three");
    assert.deepEqual(await s.claims.decideRequest(rc.request, true), { state: "stale", reason: "session-ineligible" });
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims"), 0);
  } finally {
    s.done();
  }
});

test("a replay settles what is due and rechecks access and view; a changed or cross-operation reuse is refused and charged", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b")]);
    s.claims.setSettings(P, { mode: "allow", limits: { writesPerMinute: 4 } });
    const first = s.claims.claim(s.caller("one", { request: "r" }), "a");
    const id = claimed(first);
    const writes = () => s.count("SELECT count(*) AS n FROM work_agent_writes");
    assert.equal(writes(), 1);
    assert.deepEqual(s.claims.claim(s.caller("one", { request: "r" }), "a"), first);
    assert.equal(writes(), 1);
    // The same request id for another task, or another operation: refused and charged.
    assert.equal(code(s.claims.claim(s.caller("one", { request: "r" }), "b")), "request-reused");
    assert.equal(code(s.claims.release(s.caller("one", { request: "r" }), { claim: id, reason: "x" })), "request-reused");
    assert.equal(writes(), 3);
    assert.equal(stateOf(s, id), "active");
    // Once access is revoked, a replay is refused, not served from the record.
    s.revoked.add("claude:one");
    assert.equal(code(s.claims.claim(s.caller("one", { request: "r" }), "a")), "access-revoked");
    s.revoked.delete("claude:one");
    // Once the task leaves the caller's view, so does its replay.
    s.placement.set("ws-one", OTHER);
    assert.equal(code(s.claims.claim(s.caller("one", { request: "r" }), "a")), "not-in-view");
  } finally {
    s.done();
  }
});

test("a claim whose task left the caller's view looks like no claim, and refusals never link a hidden task", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    s.claims.revokeClaim(id);
    s.placement.set("ws-one", OTHER);
    assert.equal(code(s.claims.report(s.caller("one", { request: "hidden" }), { claim: id, note: "x" })), "no-claim");
    assert.equal(code(s.claims.claim(s.caller("one", { request: "hidden2" }), "a")), "not-in-view");
    const linked = s.db.prepare("SELECT task FROM work_events WHERE request IN ('hidden', 'hidden2')").all() as Array<{ task: string | null }>;
    assert.deepEqual(
      linked.map((e) => e.task),
      [null, null],
    );
    assert.equal(s.count("SELECT count(*) AS n FROM work_agent_requests WHERE request IN ('hidden', 'hidden2') AND task IS NOT NULL"), 0);
  } finally {
    s.done();
  }
});

test("refusals record the claim and revision they concern; a dispatch refusal is recorded and charged", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    s.claims.report(s.caller("one", { request: "bad" }), { claim: id, progress: "sideways" });
    const e = s.db.prepare("SELECT task, claim, revision, reason FROM work_events WHERE request = 'bad'").get() as Record<string, unknown>;
    assert.deepEqual({ ...e }, { task: "a", claim: id, revision: 1, reason: "invalid" });
    s.claims.dispatchRefused(s.caller("one", { request: "d1" }), "report", { claim: id, note: "x" });
    assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE action = 'report' AND reason = 'access-or-eligibility'"), 1);
    assert.equal(s.count("SELECT count(*) AS n FROM work_agent_writes"), 3);
    // The same request later gets the same refusal, not a fresh write.
    assert.equal(code(s.claims.report(s.caller("one", { request: "d1" }), { claim: id, note: "x" })), "access-or-eligibility");
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_notes WHERE claim = ?", id), 0);
  } finally {
    s.done();
  }
});

test("storage refuses replacing rows and editing notes or events, and a deleted task takes its agent records", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    s.claims.report(s.caller("one"), { claim: id, note: "first" });
    s.claims.release(s.caller("one"), { claim: id, reason: "done" });
    assert.throws(
      () =>
        s.db
          .prepare(
            `REPLACE INTO work_claims(id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at)
             VALUES (?, 'a', ?, 'claude:one', 'claude', '{}', 'verified', 'allow-corroborated', 'active', 'in_progress', 0, 0)`,
          )
          .run(id, P),
      /never reused/,
    );
    assert.throws(() => s.db.prepare("UPDATE work_claim_notes SET text = 'rewritten'").run(), /append-only/);
    assert.throws(() => s.db.prepare("REPLACE INTO work_claim_notes(claim, seq, at, text) VALUES (?, 1, 0, 'x')").run(id), /append-only|active claim/);
    assert.throws(() => s.db.prepare("UPDATE work_events SET outcome = 'x'").run(), /append-only/);
    assert.throws(() => s.db.prepare("DELETE FROM work_claims").run(), /kept as long as its task/);
    s.db.prepare("DELETE FROM work_tasks WHERE id = 'a'").run();
    for (const table of ["work_claims", "work_claim_notes", "work_events WHERE task IS NOT NULL", "work_agent_requests WHERE task IS NOT NULL"])
      assert.equal(s.count(`SELECT count(*) AS n FROM ${table}`), 0, table);
  } finally {
    s.done();
  }
});

test("board queries stay bounded as unassigned tasks accumulate, with or without review history", (t) => {
  const s = setup();
  t.after(s.done);
  const count = (context: boolean, expected: number) => {
    const prepare = s.db.prepare;
    let calls = 0;
    try {
      s.db.prepare = function (...args) {
        calls++;
        return prepare.apply(this, args);
      };
      const board = s.claims.board(context);
      assert.equal(board.tasks.length, expected);
      assert.equal(
        board.tasks.every((card) => !!card.context === context),
        true,
      );
      return calls;
    } finally {
      s.db.prepare = prepare;
    }
  };
  let size = 0;
  const costs = [20, 100, 500].map((n) => {
    while (size < n) s.ws.create(Array.from({ length: Math.min(200, n - size) }, () => task("task" + ++size)));
    return [count(false, n), count(true, n)];
  });
  assert.deepEqual(costs[1], costs[0]);
  assert.deepEqual(costs[2], costs[0]);
});

test("the board reads task rows and their claim details from one snapshot", (t) => {
  const s = setup();
  t.after(s.done);
  s.ws.create([task("a")]);
  s.claims.setSettings(P, { mode: "allow" });
  const claim = claimed(s.claims.claim(s.caller("one"), "a"));
  const read = s.ws.board.bind(s.ws);
  s.ws.board = (at) => {
    const board = read(at);
    s.ws.board = read;
    const writer = new DatabaseSync(s.db.location()!);
    try {
      writer.prepare("INSERT INTO work_claim_notes(claim, seq, at, text) VALUES (?, 1, ?, 'new')").run(claim, s.now());
    } finally {
      writer.close();
    }
    return board;
  };
  assert.deepEqual(s.claims.board(true).tasks[0].notes, []);
  assert.equal(s.claims.board(true).tasks[0].notes[0].text, "new");
});

test("the board settles expired claims and bounds each task's offers, claims and notes even at tied timestamps", async (t) => {
  const s = setup();
  t.after(s.done);
  s.ws.create([task("a"), task("b"), task("due")]);
  s.claims.setSettings(P, { mode: "allow", limits: { lapseAfterMs: 60_000, writesPerMinute: 600 } });
  claimed(s.claims.claim(s.caller("due"), "due"));
  s.tick(30_000);
  const expected = new Map<string, string[]>();
  for (const id of ["a", "b"]) {
    const offers = [];
    for (let i = 0; i < 4; i++) {
      const name = id + i;
      s.currentWorkspace.set(name, "ws-" + name);
      const claim = claimed(s.claims.claim(s.caller(name), id));
      for (let j = 0; j < 6; j++) assert.ok(s.claims.report(s.caller(name), { claim, note: name + "-" + j }).ok);
      assert.ok(s.claims.release(s.caller(name), { claim, reason: "done for now" }).ok);
      const made = await s.claims.offer(id, 1, "claude:" + name);
      offers.push(made.offer);
      s.claims.withdrawOffer(made.offer);
    }
    expected.set(id, offers.sort().slice(0, 3));
    await s.claims.offer(id, 1, "claude:" + id + "0");
  }
  s.tick(30_000);
  const [a, b, due] = s.claims.board(true).tasks;
  assert.equal(due.claim, null);
  assert.equal(due.endedClaims[0].state, "lapsed");
  for (const card of [a, b]) {
    assert.equal(card.reservedFor, "claude:" + card.id + "0");
    assert.deepEqual(
      card.endedOffers.map((o) => o.id),
      expected.get(card.id),
    );
    assert.deepEqual(
      card.endedClaims.map((c) => c.holder),
      [3, 2, 1].map((i) => "claude:" + card.id + i),
    );
    for (const [index, claim] of card.endedClaims.entries()) {
      assert.deepEqual(
        claim.notes.map((n) => n.text),
        [5, 4, 3, 2, 1].map((j) => card.id + (3 - index) + "-" + j),
      );
    }
  }
});

test("the board keeps ended claims with their notes, and confirmed evidence names its reporter; changes are announced", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b")]);
    const before = s.changes();
    s.claims.setSettings(P, { mode: "allow" });
    assert.ok(s.changes() > before);
    const first = claimed(s.claims.claim(s.caller("one"), "a"));
    s.claims.report(s.caller("one"), { claim: first, note: "tried X" });
    s.claims.release(s.caller("one"), { claim: first, reason: "needs Y" });
    const second = claimed(s.claims.claim(s.caller("two"), "a"));
    const p = s.claims.report(s.caller("two"), { claim: second, proposal: { revision: 1, evidence: [{ label: "PR", ref: "#9" }] } }) as unknown as {
      proposal: string;
    };
    const quiet = s.changes();
    s.claims.view(s.caller("two"));
    assert.equal(s.changes(), quiet);
    assert.equal(s.claims.decideProposal(p.proposal, true).state, "confirmed");
    const a = s.claims.board().tasks.find((t) => t.id === "a")!;
    assert.deepEqual(
      a.endedClaims.map((c) => [c.holder, c.state, c.releaseReason]),
      [
        ["claude:two", "completed", null],
        ["claude:one", "released", "needs Y"],
      ],
    );
    assert.equal(a.endedClaims[1].notes[0].text, "tried X");
    assert.deepEqual(
      a.reportedEvidence.map((e) => [e.label, e.ref, e.reportedBy]),
      [["PR", "#9", "claude:two"]],
    );
    const seen = s.claims.view(s.caller("three")).tasks.find((t) => t.id === "a")!;
    assert.deepEqual(seen.evidence, [{ label: "PR", ref: "#9", reportedBy: "claude:two" }]);
  } finally {
    s.done();
  }
});

test("an owner edit that sets done and moves the project completes the claim", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    edit(s.ws, "a", { status: "done", project: OTHER, evidence: [{ label: "PR", ref: "#1" }] });
    assert.equal(stateOf(s, id), "completed");
  } finally {
    s.done();
  }
});

// ---- second review of #127 ----

test("storage refuses identity changes and replacing writes, through any uniqueness conflict", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b")]);
    s.claims.setSettings(P, { mode: "ask" });
    const declined = s.claims.claim(s.caller("one"), "a") as unknown as { request: string };
    void s.claims.decideRequest(declined.request, false);
    const pending = s.claims.claim(s.caller("two"), "b") as unknown as { request: string };
    assert.throws(
      () => s.db.prepare("UPDATE OR REPLACE work_claim_requests SET id = ? WHERE id = ?").run(declined.request, pending.request),
      /identity never changes/,
    );
    s.claims.setSettings(P, { mode: "allow" });
    const id = claimed(s.claims.claim(s.caller("three"), "a"));
    s.claims.report(s.caller("three"), { claim: id, proposal: { revision: 1, evidence: [{ label: "PR", ref: "#1" }] } });
    const p = s.db.prepare("SELECT id FROM work_proposals").get() as { id: string };
    assert.throws(() => s.db.prepare("UPDATE OR REPLACE work_proposals SET id = 'other' WHERE id = ?").run(p.id), /identity never changes/);
    s.claims.release(s.caller("three"), { claim: id, reason: "done" });
    const rowid = (s.db.prepare("SELECT rowid AS r FROM work_claims WHERE id = ?").get(id) as { r: number }).r;
    assert.throws(
      () =>
        s.db
          .prepare(
            `REPLACE INTO work_claims(rowid, id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at)
             VALUES (?, 'fresh', 'a', ?, 'claude:x', 'claude', '{}', 'verified', 'allow-corroborated', 'active', 'in_progress', 0, 0)`,
          )
          .run(rowid, P),
      /kept as long as its task/,
    );
    assert.equal(stateOf(s, id), "released");
    const seq = (s.db.prepare("SELECT seq FROM work_events LIMIT 1").get() as { seq: number }).seq;
    assert.throws(() => s.db.prepare("REPLACE INTO work_events(seq, at, action, outcome, actor) VALUES (?, 0, 'x', 'x', '{}')").run(seq), /append-only/);
  } finally {
    s.done();
  }
});

test("a call whose grant ended changes nothing: no trust lapse, and its refusal is charged and kept for its request id", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b")]);
    s.claims.setSettings(P, { mode: "allow" });
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    const ended = { ...s.caller("one", { trust: "routing", request: "g1" }), current: () => false };
    assert.equal(code(s.claims.claim(ended, "b")), "grant-ended");
    assert.equal(stateOf(s, id), "active");
    assert.equal(s.count("SELECT count(*) AS n FROM work_agent_writes"), 2);
    // Bound again, the same request id gets the same answer.
    assert.equal(code(s.claims.claim(s.caller("one", { request: "g1" }), "b")), "grant-ended");
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims WHERE task = 'b'"), 0);
    // A replay refused because its task left the caller's view is charged and recorded.
    s.claims.claim(s.caller("two", { request: "v1" }), "b");
    s.placement.set("ws-two", OTHER);
    const before = s.count("SELECT count(*) AS n FROM work_agent_writes");
    assert.equal(code(s.claims.claim(s.caller("two", { request: "v1" }), "b")), "not-in-view");
    assert.equal(s.count("SELECT count(*) AS n FROM work_agent_writes"), before + 1);
    assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE request = 'v1' AND outcome = 'refused'"), 1);
  } finally {
    s.done();
  }
});

test("owner edits and revocations meet what was already due: an overdue claim lapses, an overdue request expires", () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b")]);
    s.claims.setSettings(P, { mode: "allow", limits: { lapseAfterMs: 60_000 } });
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    s.tick(60_000);
    edit(s.ws, "a", { status: "done", evidence: [{ label: "PR", ref: "#1" }] });
    assert.equal(stateOf(s, id), "lapsed");
    s.claims.setSettings(P, { mode: "ask", limits: { requestExpiresAfterMs: 60_000 } });
    const card = s.claims.claim(s.caller("two"), "b") as unknown as { request: string };
    s.tick(60_000);
    s.revoked.add("claude:two");
    const row = s.db.prepare("SELECT state, reason FROM work_claim_requests WHERE id = ?").get(card.request) as { state: string; reason: string };
    assert.deepEqual({ ...row }, { state: "expired", reason: "expired" });
  } finally {
    s.done();
  }
});

test("evidence is attributed to the confirmation that recorded it, not to an earlier matching one", async () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    const ev = [{ label: "PR", ref: "#7" }];
    const first = claimed(s.claims.claim(s.caller("one"), "a"));
    const p1 = s.claims.report(s.caller("one"), { claim: first, proposal: { revision: 1, evidence: ev } }) as unknown as { proposal: string };
    assert.equal(s.claims.decideProposal(p1.proposal, true).state, "confirmed");
    // The owner reopens the task and removes the evidence; another agent then reports the same link.
    edit(s.ws, "a", { status: "open", evidence: [] });
    assert.deepEqual(s.claims.board().tasks[0].reportedEvidence, []);
    const second = claimed(s.claims.claim(s.caller("two"), "a"));
    const p2 = s.claims.report(s.caller("two"), { claim: second, proposal: { revision: s.ws.task("a")!.revision, evidence: ev } }) as unknown as {
      proposal: string;
    };
    assert.equal(s.claims.decideProposal(p2.proposal, true).state, "confirmed");
    assert.deepEqual(
      s.claims.board().tasks[0].reportedEvidence.map((e) => e.reportedBy),
      ["claude:two"],
    );
    assert.deepEqual(s.claims.view(s.caller("three")).tasks[0].evidence, [{ label: "PR", ref: "#7", reportedBy: "claude:two" }]);
    // Evidence the owner adds is nobody's report.
    edit(s.ws, "a", { evidence: [...ev, { label: "Owner", ref: "note" }] });
    assert.deepEqual(
      s.claims.board().tasks[0].reportedEvidence.map((e) => e.ref),
      ["#7"],
    );
  } finally {
    s.done();
  }
});

test("a write reads its placement once: a boundary change during it can't detach the outcome from its task", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    const c = s.caller("one", { request: "once" });
    let calls = 0;
    s.hooks.afterPlace = () => {
      if (++calls === 1) s.placement.set("ws-one", OTHER);
    };
    const outcome = s.claims.claim(c, "a");
    s.hooks.afterPlace = undefined;
    assert.equal(outcome.ok, true);
    assert.equal(calls, 1);
    assert.equal((s.db.prepare("SELECT task FROM work_agent_requests WHERE request = 'once'").get() as { task: string }).task, "a");
    // Now outside the project, the identical retry is refused rather than replayed.
    assert.equal(code(s.claims.claim(c, "a")), "not-in-view");
  } finally {
    s.done();
  }
});

test("deleting a task deletes its owner history too, so its id can be used again", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    edit(s.ws, "a", { title: "Renamed" });
    s.db.prepare("DELETE FROM work_tasks WHERE id = 'a'").run();
    assert.equal(s.count("SELECT count(*) AS n FROM work_task_history WHERE task = 'a'"), 0);
    s.ws.create([task("a")]);
    assert.equal(s.ws.task("a")!.revision, 1);
  } finally {
    s.done();
  }
});

// ---- third review of #127 ----

test("a refusal whose caller's visibility can't be established links no task, so retries can't tell hidden from unknown", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    s.revoked.add("claude:one");
    s.claims.dispatchRefused(s.caller("one", { request: "d-known" }), "claim", { task: "a" });
    s.claims.dispatchRefused(s.caller("one", { request: "d-unknown" }), "claim", { task: "nope" });
    const ended = (request: string) => ({ ...s.caller("one", { request }), current: () => false });
    s.claims.claim(ended("g-known"), "a");
    s.claims.claim(ended("g-unknown"), "nope");
    assert.equal(s.count("SELECT count(*) AS n FROM work_agent_requests WHERE task IS NOT NULL"), 0);
    s.revoked.delete("claude:one");
    s.placement.set("ws-one", OTHER);
    for (const [known, unknown] of [
      ["d-known", "d-unknown"],
      ["g-known", "g-unknown"],
    ]) {
      const a = s.claims.claim(s.caller("one", { request: known }), "a");
      const b = s.claims.claim(s.caller("one", { request: unknown }), "nope");
      assert.deepEqual(a, b);
    }
  } finally {
    s.done();
  }
});

test("a revocation however recorded meets what was due first, with the engine as actor and an audit entry per event", async () => {
  const s = setup();
  try {
    s.ws.create([task("c"), task("d")]);
    s.claims.setSettings(P, { mode: "ask", limits: { requestExpiresAfterMs: 60_000 } });
    const card = s.claims.claim(s.caller("two"), "c") as unknown as { request: string };
    // A second, live claim: its lapse time is far off.
    const approved = s.claims.claim(s.caller("two"), "d") as unknown as { request: string };
    const fresh = (await s.claims.decideRequest(approved.request, true)).claim as string;
    s.tick(60_000);
    // Nothing has settled the overdue request yet: the trigger meets it.
    assert.equal((s.db.prepare("SELECT state FROM work_claim_requests WHERE id = ?").get(card.request) as { state: string }).state, "pending");
    const before = s.count("SELECT count(*) AS n FROM audit_log WHERE action LIKE 'work-%'");
    const eventsBefore = s.count("SELECT count(*) AS n FROM work_events");
    // A raw write, as another connection might make it: due effects are the engine's, the rest the owner's.
    s.db.prepare("INSERT INTO agent_access_revocations (subject, revoked_at, reason) VALUES ('integration:claude', ?, NULL)").run(s.now());
    const outcome = (table: string, id: string) => s.db.prepare(`SELECT state, reason FROM ${table} WHERE id = ?`).get(id) as { state: string; reason: string };
    assert.deepEqual({ ...outcome("work_claim_requests", card.request) }, { state: "expired", reason: "expired" });
    assert.equal(stateOf(s, fresh), "revoked");
    const added = s.count("SELECT count(*) AS n FROM work_events") - eventsBefore;
    assert.equal(s.count("SELECT count(*) AS n FROM audit_log WHERE action LIKE 'work-%'") - before, added);
    const actorOf = (card: string) =>
      JSON.parse((s.db.prepare("SELECT actor FROM work_events WHERE card = ? ORDER BY seq DESC").get(card) as { actor: string }).actor).kind;
    assert.equal(actorOf(card.request), "engine");
  } finally {
    s.done();
  }
});

test("a revocation recorded another way lapses an overdue claim under the default limit and stales its proposal, with matching audit entries", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    const id = claimed(s.claims.claim(s.caller("one"), "a"));
    s.claims.report(s.caller("one"), { claim: id, proposal: { revision: 1, evidence: [{ label: "PR", ref: "#1" }] } });
    s.tick(DEFAULT_CLAIM_LIMITS.lapseAfterMs);
    const before = { events: s.count("SELECT count(*) AS n FROM work_events"), audit: s.count("SELECT count(*) AS n FROM audit_log") };
    new AgentAccess(s.db).revoke({ kind: "session", agent: "claude", sessionId: "one" }, null, s.now());
    assert.equal(stateOf(s, id), "lapsed");
    const ends = s.db.prepare("SELECT action, outcome, actor FROM work_events WHERE seq > ? ORDER BY seq").all(0) as Array<{
      action: string;
      outcome: string;
      actor: string;
    }>;
    assert.deepEqual(
      ends.slice(-2).map((e) => [e.action, e.outcome, JSON.parse(e.actor).kind]),
      [
        ["proposal-close", "stale", "engine"],
        ["claim-end", "lapsed", "engine"],
      ],
    );
    assert.equal(s.count("SELECT count(*) AS n FROM work_events") - before.events, 2);
    assert.equal(s.count("SELECT count(*) AS n FROM audit_log") - before.audit, 2);
  } finally {
    s.done();
  }
});

test("a committed request record never changes", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    claimed(s.claims.claim(s.caller("one", { request: "k" }), "a"));
    assert.throws(() => s.db.prepare("UPDATE work_agent_requests SET request = 'other'").run(), /never changes/);
    assert.throws(() => s.db.prepare("UPDATE work_agent_requests SET task = NULL").run(), /never changes/);
    assert.throws(
      () =>
        s.db
          .prepare(
            "REPLACE INTO work_agent_requests(session, request, operation, digest, task, outcome, at) VALUES ('claude:one', 'k', 'x', 'x', NULL, '{}', 0)",
          )
          .run(),
      /never changes/,
    );
  } finally {
    s.done();
  }
});

test("an unlinked request record and a charge can't be replaced by rowid or seq", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    s.revoked.add("claude:one");
    s.claims.dispatchRefused(s.caller("one", { request: "r1" }), "claim", { task: "a" });
    assert.throws(
      () =>
        s.db
          .prepare(
            "REPLACE INTO work_agent_requests(rowid, session, request, operation, digest, task, outcome, at) VALUES (1, 'claude:one', 'other', 'x', 'x', NULL, '{}', 0)",
          )
          .run(),
      /rowid/,
    );
    const seq = (s.db.prepare("SELECT seq FROM work_agent_writes LIMIT 1").get() as { seq: number }).seq;
    assert.throws(() => s.db.prepare("REPLACE INTO work_agent_writes(seq, session, at) VALUES (?, 'x', 0)").run(seq), /never replaced/);
    s.claims.dispatchRefused(s.caller("one", { request: "r2" }), "claim", { task: "a" });
    assert.throws(() => s.db.prepare("UPDATE OR REPLACE work_agent_writes SET seq = ? WHERE seq <> ?").run(seq, seq), /never replaced/);
    assert.equal(s.count("SELECT count(*) AS n FROM work_agent_writes"), 2);
    assert.throws(() => s.db.prepare("UPDATE work_agent_writes SET at = 0").run(), /never replaced/);
    s.revoked.delete("claude:one");
    assert.equal(code(s.claims.claim(s.caller("one", { request: "r1" }), "a")), "access-or-eligibility");
  } finally {
    s.done();
  }
});

test("a grant that ends between checks in one call still leaves its refusal unlinked", () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "allow" });
    let checks = 0;
    // Live at the first check, ended at any later one: the call must act on one answer.
    const c = { ...s.caller("one", { request: "race" }), current: () => ++checks === 1 };
    const outcome = s.claims.claim(c, "a");
    assert.equal(checks, 1);
    assert.equal(outcome.ok, true);
    let later = 0;
    const d = { ...s.caller("two", { request: "race2" }), current: () => ++later !== 1 };
    assert.equal(code(s.claims.claim(d, "a")), "grant-ended");
    assert.equal(s.count("SELECT count(*) AS n FROM work_agent_requests WHERE request = 'race2' AND task IS NOT NULL"), 0);
  } finally {
    s.done();
  }
});
