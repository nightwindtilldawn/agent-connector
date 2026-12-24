// Shared Working State, increment 3, milestone 4 (docs/working-state-teams.md §4 and §5,
// docs/working-state-teams-specs.md M4): offers, the reservation they make, and structured blockers. An offer names
// one Ready task, one session and the task's revision. It authorizes nothing: every claim still needs what a claim
// needs. While it is pending, a claim on its task is created only for its session. A leader's offer passes
// messaging's own contact rules, read from records, and sends nothing.
import assert from "node:assert/strict";
import { before, test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { OfferView } from "../src/api-types.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { Contact } from "../src/messaging/contact.ts";
import { Exchanges } from "../src/messaging/exchanges.ts";
import { handleAgentApi } from "../src/messaging/agent-api.ts";
import { Grants } from "../src/messaging/grants.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { Journal } from "../src/messaging/journal.ts";
import { DEFAULT_POLICY } from "../src/messaging/policy.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { Projects } from "../src/messaging/projects.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { type AgentCaller, type AgentOutcome, ClaimError, DEFAULT_CLAIM_LIMITS, type SessionNow, WorkClaims } from "../src/working-claims.ts";
import { workingStateTools } from "../src/working-claims-tools.ts";
import { type TaskInput, WorkingState } from "../src/working-state.ts";
import { freshLedger } from "./ledger.ts";
import { tempDir } from "./temp-dir.ts";
import { askAboutTempDrive } from "./temp-drive.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

before(askAboutTempDrive);

const HOUR = 60 * 60_000;
/** This milestone's migration, found by what it says it adds, whatever its number. */
const OFFERS = MIGRATIONS.find((m) => m.description.includes("offers of a task"))!;

/** What a session's integration reports now: its folder, that it isn't listed, that it can't be told, or a lookup that fails. */
type Listing = "gone" | "unknown" | "throws" | { workspace: string | null };
type Refused = { ok: false; code: string; refused: string };
type Made = { ok: true; offer: string; state: string; existing?: boolean; awaiting?: string; expiresAt?: string; heldUntil?: string };
type OfferRecord = {
  id: string;
  task: string;
  session: string;
  maker: string;
  designation: string | null;
  state: string;
  reason: string | null;
  claim: string | null;
  decision: string | null;
  created_at: number;
  held_until: number | null;
  pending_at: number | null;
  expires_at: number | null;
  ended_at: number | null;
};

function setup(options: { contact?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ac-offers-"));
  const db = freshLedger(join(dir, "ledger.db"));
  const ws = new WorkingState(db);
  const access = new AgentAccess(db);
  const projects = new Projects(db);
  // Two real folders registered as projects, as the engine places sessions: a session's folder is a folder inside one.
  const root = (name: string) => {
    mkdirSync(join(dir, name), { recursive: true });
    const made = projects.register(join(dir, name));
    assert.ok(made.ok);
    return made.root;
  };
  const P = root("p");
  const Q = root("q");
  let now = 1_000_000;
  /** By session id. A session missing here is listed, in its own folder inside P. */
  const listing = new Map<string, Listing>();
  /** By "<agent>:<session id>": a session's place in the session hierarchy, when it isn't an ordinary one. */
  const hierarchy = new Map<string, "subordinate" | "unknown">();
  const policy = { ...DEFAULT_POLICY, enabled: true };
  const folder = (session: string, project = P) => {
    const path = join(project, session);
    mkdirSync(path, { recursive: true });
    return path;
  };
  const sessionNow = async (p: AgentSessionPrincipal): Promise<SessionNow> => {
    const reported = listing.get(p.sessionId);
    if (reported === "gone") return null;
    if (reported === "unknown") return { unavailable: true };
    if (reported === "throws") throw new Error("The integration's lookup failed.");
    return reported ?? { workspace: folder(p.sessionId) };
  };
  // What must never happen on any path: a pair approved, a message journaled, a delivery asked for.
  let approvals = 0;
  const approvePair = projects.approvePair.bind(projects);
  projects.approvePair = (a: string, b: string, at?: number) => {
    approvals++;
    return approvePair(a, b, at);
  };
  const contact = new Contact({
    integrations: {
      participation: (agent, sessionId) => {
        const placed = hierarchy.get(`${agent}:${sessionId}`);
        if (placed === "subordinate") return { ok: false, reason: "That session is a subordinate agent." };
        if (placed === "unknown") return { ok: false, unavailable: true, reason: "Not classified now." };
        return { ok: true };
      },
    },
    records: { projects, access, exchanges: new Exchanges(db), journal: new Journal(db) },
    policy: () => policy,
  });
  const claims = new WorkClaims(db, ws, {
    access,
    projectOf: (workspace) => (workspace ? (projects.placeUncached(workspace)?.project?.id ?? null) : null),
    sessionNow,
    contact: options.contact === false ? undefined : contact,
    clock: () => now,
  });
  let requests = 0;
  const caller = (
    session: string,
    {
      trust = "corroborated" as TrustLevel,
      agent = "claude",
      request,
      project = P,
    }: { trust?: TrustLevel; agent?: string; request?: string; project?: string } = {},
  ): AgentCaller => {
    const reported = listing.get(session);
    const workspace = typeof reported === "object" ? reported.workspace : folder(session, project);
    const principal: AgentSessionPrincipal = { kind: "agent-session", agent, sessionId: session, workspace, evidence: [], trust };
    return { principal, integration: agent, request: request ?? `r${++requests}` };
  };
  const count = (sql: string, ...args: Array<string | number>) => Number((db.prepare(sql).get(...args) as { n: number }).n);
  const offer = (id: string) => ({ ...(db.prepare("SELECT * FROM work_offers WHERE id = ?").get(id) as OfferRecord) });
  /** An offer's events, oldest first, as "action/outcome/reason/actor kind". */
  const events = (id: string) =>
    (
      db.prepare("SELECT action, outcome, reason, actor FROM work_events WHERE offer = ? ORDER BY seq").all(id) as Array<{
        action: string;
        outcome: string;
        reason: string | null;
        actor: string;
      }>
    ).map((e) => `${e.action}/${e.outcome}/${e.reason ?? ""}/${JSON.parse(e.actor).kind}`);
  const onBoard = (task: string) => claims.board().tasks.find((t) => t.id === task)!;
  const listed = (c: AgentCaller, task: string) => claims.view(c).tasks.find((t) => t.id === task)!;
  /** Approves a pair as the owner would in Messaging, written directly: never through the engine under test. */
  const pair = (a: string, b: string) => {
    const [x, y] = [a, b].sort();
    db.prepare("INSERT OR IGNORE INTO agent_pair_approvals (session_a, session_b, created_at) VALUES (?, ?, ?)").run(x, y, now);
  };
  /**
   * A project where a leader may offer: Allow, offers to the designated session, and `lead` designated leader.
   * Returns the designation id. The leader's pairs are approved for the named sessions.
   */
  const led = async (approved: string[] = [], project = P, lead = "lead") => {
    claims.setSettings(project, { mode: "allow", offers: "designated", limits: { writesPerMinute: 600 } });
    folder(lead, project);
    if (project !== P) listing.set(lead, { workspace: folder(lead, project) });
    const made = await claims.designate(project, `claude:${lead}`, "leader");
    for (const session of approved) pair(`claude:${lead}`, session.includes(":") ? session : `claude:${session}`);
    return made.designation;
  };
  return {
    dir,
    db,
    ws,
    claims,
    access,
    projects,
    P,
    Q,
    listing,
    hierarchy,
    policy,
    folder,
    caller,
    count,
    offer,
    events,
    onBoard,
    listed,
    pair,
    led,
    tick: (ms: number) => {
      now += ms;
    },
    now: () => now,
    done: () => {
      // On every path of every test: nothing was sent, held or delivered, and no pair was approved.
      assert.equal(approvals, 0, "approvePair is never called");
      assert.equal(count("SELECT count(*) AS n FROM agent_messages"), 0, "no message is journaled");
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

type Setup = ReturnType<typeof setup>;

const task = (s: Setup, id: string, extra: Partial<TaskInput> = {}) => ({
  id,
  title: `Task ${id}`,
  objective: `Do ${id}.`,
  acceptance: [`${id} works`],
  project: s.P,
  ...extra,
});

const refusedAs = (outcome: AgentOutcome, code: string) => {
  assert.equal(outcome.ok, false, JSON.stringify(outcome));
  assert.equal((outcome as Refused).code, code, JSON.stringify(outcome));
  return outcome as Refused;
};
const made = (outcome: AgentOutcome) => {
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  return outcome as unknown as Made;
};
const claimed = (outcome: AgentOutcome) => {
  assert.equal(outcome.ok, true, JSON.stringify(outcome));
  return outcome as unknown as {
    state: string;
    claim?: string;
    request?: string;
    existing?: boolean;
    offer?: string;
    accepted?: boolean;
    boundToOffer?: boolean;
  };
};

// ---- the owner's offer, and the reservation ----

test("the owner offers a Ready task: pending at once, the task is reserved, and the offered session accepts by naming the offer", async () => {
  const s = setup();
  try {
    s.claims.setSettings(s.P, { mode: "allow" });
    s.ws.create([task(s, "a")]);
    const o = await s.claims.offer("a", 1, "claude:one");
    assert.equal(o.state, "pending");
    assert.deepEqual(
      [s.offer(o.offer).maker, s.offer(o.offer).session, s.offer(o.offer).pending_at, s.offer(o.offer).expires_at],
      ["owner", "claude:one", s.now(), s.now() + DEFAULT_CLAIM_LIMITS.offerExpiresAfterMs],
    );
    assert.equal(s.onBoard("a").reservedFor, "claude:one");
    assert.deepEqual(
      s.onBoard("a").offers.map((v: OfferView) => [v.id, v.to, v.from, v.state]),
      [[o.offer, "claude:one", "owner", "pending"]],
    );
    // The session it names sees the offer; any other session sees only that the task is reserved.
    assert.deepEqual(s.listed(s.caller("one"), "a").offer, { id: o.offer, from: "owner", expiresAt: new Date(s.offer(o.offer).expires_at!).toISOString() });
    assert.equal(s.listed(s.caller("one"), "a").reservedForAnotherSession, undefined);
    assert.equal(s.listed(s.caller("two"), "a").offer, undefined);
    assert.equal(s.listed(s.caller("two"), "a").reservedForAnotherSession, true);
    // The Allow path: another session's claim is refused while the task is reserved.
    refusedAs(await s.claims.claimTask(s.caller("two"), { task: "a" }), "reserved");
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims"), 0);
    // Accepting names the offer: the claim is created and the offer accepted together.
    const c = claimed(await s.claims.claimTask(s.caller("one"), { task: "a", offer: o.offer }));
    assert.deepEqual([c.state, c.offer, c.accepted], ["active", o.offer, true]);
    assert.deepEqual([s.offer(o.offer).state, s.offer(o.offer).reason, s.offer(o.offer).claim], ["accepted", "accepted", c.claim]);
    assert.equal((s.db.prepare("SELECT offer FROM work_claims WHERE id = ?").get(c.claim!) as { offer: string }).offer, o.offer);
    assert.deepEqual(s.events(o.offer), ["offer/pending//owner", "claim/active//session", "offer-end/accepted/accepted/session"]);
    const board = s.onBoard("a");
    assert.deepEqual([board.reservedFor, board.offers.length, board.claim?.offer, board.endedOffers[0].state], [null, 0, o.offer, "accepted"]);
  } finally {
    s.done();
  }
});

test("the owner's offer is refused, with nothing recorded, unless the task is Ready at the revision shown and the session is listed, not revoked and in the project", async () => {
  const s = setup();
  try {
    s.ws.create([task(s, "a"), task(s, "b", { dependencies: ["a"] }), task(s, "c", { project: undefined })]);
    const refused = async (code: string, ...args: Parameters<WorkClaims["offer"]>) =>
      assert.rejects(s.claims.offer(...args), (e: unknown) => e instanceof ClaimError && e.code === code, `expected ${code}`);
    await refused("project-off", "a", 1, "claude:one");
    s.claims.setSettings(s.P, { mode: "ask" });
    await refused("unknown", "nope", 1, "claude:one");
    await refused("invalid", "a", 1, "not a session");
    await refused("project-off", "c", 1, "claude:one");
    await refused("stale-revision", "a", 2, "claude:one");
    await refused("not-ready", "b", 1, "claude:one");
    s.listing.set("gone", "gone");
    await refused("session-ineligible", "a", 1, "claude:gone");
    // Not a verdict on the session: the offer is refused and the owner is told it couldn't be checked.
    s.listing.set("dark", "unknown");
    await assert.rejects(s.claims.offer("a", 1, "claude:dark"), /couldn't check that session now/);
    s.listing.set("flaky", "throws");
    await refused("session-unknown", "a", 1, "claude:flaky");
    s.listing.set("away", { workspace: s.folder("away", s.Q) });
    await refused("placement", "a", 1, "claude:away");
    s.access.revoke({ kind: "session", agent: "claude", sessionId: "out" }, null, s.now());
    await refused("access-revoked", "a", 1, "claude:out");
    assert.equal(s.count("SELECT count(*) AS n FROM work_offers"), 0);
    // A task has one pending offer: a second is refused until the first ends.
    const first = await s.claims.offer("a", 1, "claude:one");
    await refused("reserved", "a", 1, "claude:two");
    assert.equal(s.claims.withdrawOffer(first.offer).state, "withdrawn");
    assert.deepEqual([s.offer(first.offer).state, s.offer(first.offer).reason], ["withdrawn", "owner-withdrew"]);
    assert.equal((await s.claims.offer("a", 1, "claude:two")).state, "pending");
    // Withdrawing one that has ended records only the attempt.
    assert.deepEqual(s.claims.withdrawOffer(first.offer), { state: "withdrawn", reason: "offer-withdrawn" });
    assert.throws(() => s.claims.withdrawOffer("nope"), /no such offer/);
  } finally {
    s.done();
  }
});

test("an offer authorizes nothing: under Ask, and under Allow at routing level, the claim still needs its own card, bound to the offer", async () => {
  const s = setup();
  try {
    s.claims.setSettings(s.P, { mode: "ask" });
    s.ws.create([task(s, "a"), task(s, "b")]);
    const o = await s.claims.offer("a", 1, "claude:one");
    const asked = claimed(await s.claims.claimTask(s.caller("one"), { task: "a", offer: o.offer }));
    assert.deepEqual([asked.state, asked.offer, asked.claim], ["pending-approval", o.offer, undefined]);
    assert.equal(s.offer(o.offer).state, "pending", "the offer isn't accepted by a request");
    assert.equal(s.onBoard("a").requests[0].offer, o.offer);
    // A fresh request that names the same offer meets the card already bound to it, and gets it back as it is.
    const again = claimed(await s.claims.claimTask(s.caller("one"), { task: "a", offer: o.offer }));
    assert.deepEqual([again.request, again.existing, again.offer, again.boundToOffer], [asked.request, true, o.offer, undefined]);
    // The owner's approval creates the claim and accepts the offer together.
    const approved = await s.claims.decideRequest(asked.request, true);
    assert.equal(approved.state, "approved");
    assert.deepEqual([s.offer(o.offer).state, s.offer(o.offer).claim], ["accepted", approved.claim]);
    assert.deepEqual(s.events(o.offer).slice(-3), [
      "claim-request-close/approved/owner-approved/owner",
      "claim/active//owner",
      "offer-end/accepted/accepted/owner",
    ]);
    // Under Allow, a session at routing level still asks: the owner's own offer doesn't stand in for corroborated identity.
    s.claims.setSettings(s.P, { mode: "allow" });
    const r = await s.claims.offer("b", 1, "claude:routed");
    const routed = claimed(await s.claims.claimTask(s.caller("routed", { trust: "routing" }), { task: "b", offer: r.offer }));
    assert.deepEqual([routed.state, routed.offer], ["pending-approval", r.offer]);
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims WHERE task = 'b'"), 0);
  } finally {
    s.done();
  }
});

test("a request from before the offer stays unbound: naming the offer later returns it unchanged, and approving it ends the offer as claimed, not accepted", async () => {
  const s = setup();
  try {
    s.claims.setSettings(s.P, { mode: "ask" });
    s.ws.create([task(s, "a")]);
    const before = claimed(await s.claims.claimTask(s.caller("one"), { task: "a" }));
    const o = await s.claims.offer("a", 1, "claude:one");
    const later = claimed(await s.claims.claimTask(s.caller("one"), { task: "a", offer: o.offer }));
    assert.deepEqual([later.request, later.existing, later.boundToOffer, later.offer], [before.request, true, false, undefined]);
    assert.equal((s.db.prepare("SELECT offer FROM work_claim_requests WHERE id = ?").get(before.request!) as { offer: string | null }).offer, null);
    // The reservation lets its own session's earlier request through; the offer isn't recorded as accepted.
    const approved = await s.claims.decideRequest(before.request, true);
    assert.equal(approved.state, "approved");
    assert.deepEqual([s.offer(o.offer).state, s.offer(o.offer).reason, s.offer(o.offer).claim], ["ended", "claimed", null]);
    assert.equal((s.db.prepare("SELECT offer FROM work_claims WHERE id = ?").get(approved.claim!) as { offer: string | null }).offer, null);
  } finally {
    s.done();
  }
});

test("the owner's approval of another session's request while the task is reserved closes the request as stale, with the reason reserved", async () => {
  const s = setup();
  try {
    s.claims.setSettings(s.P, { mode: "ask" });
    s.ws.create([task(s, "a")]);
    // A pending request reserves nothing, and an offer doesn't close it.
    const other = claimed(await s.claims.claimTask(s.caller("two"), { task: "a" }));
    const o = await s.claims.offer("a", 1, "claude:one");
    assert.equal(s.onBoard("a").requests.length, 1);
    // A request made while the task is reserved is taken too: it reserves nothing, and is decided when the owner decides it.
    const during = claimed(await s.claims.claimTask(s.caller("three"), { task: "a" }));
    assert.equal(during.state, "pending-approval");
    assert.deepEqual(await s.claims.decideRequest(other.request, true), { state: "stale", reason: "reserved" });
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims"), 0);
    assert.equal(s.offer(o.offer).state, "pending");
    // The offered session's own request is approved: the reservation is for it.
    const mine = claimed(await s.claims.claimTask(s.caller("one"), { task: "a", offer: o.offer }));
    assert.equal((await s.claims.decideRequest(mine.request, true)).state, "approved");
    // The claim ended every open offer; the third request now meets a claimed task.
    assert.deepEqual(await s.claims.decideRequest(during.request, true), { state: "stale", reason: "claimed" });
  } finally {
    s.done();
  }
});

// ---- every end releases the reservation ----

test("every end releases the reservation: decline, withdrawal, expiry, revocation, an owner edit, Off, and acceptance", async () => {
  const s = setup();
  try {
    s.claims.setSettings(s.P, { mode: "allow", limits: { writesPerMinute: 600, claimsPerSession: 50 } });
    const ends: Array<[string, (offer: string, id: string) => unknown, string, string]> = [
      ["declined", (offer) => refusedOrOk(s.claims.release(s.caller("one"), { offer })), "declined", "session-declined"],
      ["withdrawn", (offer) => s.claims.withdrawOffer(offer), "withdrawn", "owner-withdrew"],
      ["expired", () => s.tick(DEFAULT_CLAIM_LIMITS.offerExpiresAfterMs), "expired", "expired"],
      ["edited", (_offer, id) => s.ws.update({ ...task(s, id), title: "Renamed" }, 1), "ended", "task-edited"],
    ];
    const refusedOrOk = (outcome: AgentOutcome) => assert.equal(outcome.ok, true, JSON.stringify(outcome));
    for (const [name, end, state, reason] of ends) {
      const id = `t-${name}`;
      s.ws.create([task(s, id)]);
      const o = await s.claims.offer(id, 1, "claude:one");
      refusedAs(await s.claims.claimTask(s.caller("two"), { task: id }), "reserved");
      end(o.offer, id);
      // No query treats an ended offer as reserving: the other session's claim is created now.
      assert.equal(claimed(await s.claims.claimTask(s.caller("two"), { task: id })).state, "active", name);
      assert.deepEqual([s.offer(o.offer).state, s.offer(o.offer).reason], [state, reason], name);
      assert.equal(s.onBoard(id).reservedFor, null, name);
    }
    // Acceptance: the claim is the offered session's, and nothing is reserved after it.
    s.ws.create([task(s, "t-accepted")]);
    const accepted = await s.claims.offer("t-accepted", 1, "claude:one");
    claimed(await s.claims.claimTask(s.caller("one"), { task: "t-accepted", offer: accepted.offer }));
    assert.deepEqual([s.offer(accepted.offer).state, s.onBoard("t-accepted").reservedFor], ["accepted", null]);
    // Revocation ends the offered session's open offers in the revocation's own statement, as the owner's act.
    s.ws.create([task(s, "t-revoked")]);
    const revoked = await s.claims.offer("t-revoked", 1, "claude:three");
    s.access.revoke({ kind: "session", agent: "claude", sessionId: "three" }, null, s.now());
    assert.deepEqual([s.offer(revoked.offer).state, s.offer(revoked.offer).reason], ["ended", "revoked"]);
    assert.deepEqual(s.events(revoked.offer), ["offer/pending//owner", "offer-end/ended/revoked/owner"]);
    assert.equal(claimed(await s.claims.claimTask(s.caller("two"), { task: "t-revoked" })).state, "active");
    // Off ends every open offer in the project, linked to the owner's decision.
    s.ws.create([task(s, "t-off")]);
    const off = await s.claims.offer("t-off", 1, "claude:one");
    const decision = s.claims.setSettings(s.P, { mode: "off" }).decision;
    assert.deepEqual([s.offer(off.offer).state, s.offer(off.offer).reason, s.offer(off.offer).decision], ["ended", "project-off", decision]);
    assert.equal(s.onBoard("t-off").reservedFor, null);
  } finally {
    s.done();
  }
});

test("an offer's expiry is fixed when it becomes pending: no request, card or retry extends it, and a request bound to it closes with it", async () => {
  const s = setup();
  try {
    s.claims.setSettings(s.P, { mode: "ask" });
    s.ws.create([task(s, "a")]);
    const o = await s.claims.offer("a", 1, "claude:one");
    const expires = s.offer(o.offer).expires_at!;
    s.tick(23 * HOUR);
    const card = claimed(await s.claims.claimTask(s.caller("one"), { task: "a", offer: o.offer }));
    claimed(await s.claims.claimTask(s.caller("one"), { task: "a", offer: o.offer }));
    assert.equal(s.offer(o.offer).expires_at, expires);
    s.tick(HOUR);
    // What is due is settled first: the offer has expired, so the request bound to it is stale and approves nothing.
    assert.deepEqual(await s.claims.decideRequest(card.request, true), { state: "stale", reason: "request-stale" });
    assert.deepEqual([s.offer(o.offer).state, s.offer(o.offer).ended_at], ["expired", s.now()]);
    assert.deepEqual(
      { ...s.db.prepare("SELECT state, reason FROM work_claim_requests WHERE id = ?").get(card.request!) },
      { state: "stale", reason: "offer-ended" },
    );
    assert.deepEqual(s.events(o.offer).slice(-2), ["claim-request-close/stale/offer-ended/engine", "offer-end/expired/expired/engine"]);
    // A later offer, even to the same session for the same task, is never accepted by the earlier request.
    const later = await s.claims.offer("a", 1, "claude:one");
    assert.deepEqual(await s.claims.decideRequest(card.request, true), { state: "stale", reason: "request-stale" });
    assert.equal(s.offer(later.offer).state, "pending");
    // The ids a call names are part of what its request id is bound to: the same id naming another offer is a conflict.
    const first = s.caller("one", { request: "same" });
    const named = claimed(s.claims.claim(first, "a", { offer: later.offer }));
    assert.equal(named.offer, later.offer);
    refusedAs(s.claims.claim(s.caller("one", { request: "same" }), "a", { offer: o.offer }), "request-reused");
    refusedAs(s.claims.claim(s.caller("one", { request: "same" }), "a"), "request-reused");
  } finally {
    s.done();
  }
});

// ---- loss of eligibility ----

test("a reservation holds only while its session could still claim: eligible and can't-be-told keep it, not eligible or moved out of the project ends it", async () => {
  const s = setup();
  try {
    s.claims.setSettings(s.P, { mode: "allow", limits: { writesPerMinute: 600, claimsPerSession: 50 } });
    const reserve = async (id: string) => {
      s.ws.create([task(s, id)]);
      return (await s.claims.offer(id, 1, "claude:one")).offer;
    };
    // Eligible: the reservation refuses.
    const kept = await reserve("kept");
    refusedAs(await s.claims.claimTask(s.caller("two"), { task: "kept" }), "reserved");
    // Can't be told now, by an answer or by a lookup that fails: the offer stands, and the call is refused as reserved.
    for (const answer of ["unknown", "throws"] as const) {
      s.listing.set("one", answer);
      refusedAs(await s.claims.claimTask(s.caller("two"), { task: "kept" }), "reserved");
      assert.equal(s.offer(kept).state, "pending", answer);
    }
    // Not eligible: the offer ends as ineligible, and the decision goes on as if the task had not been reserved.
    s.listing.set("one", "gone");
    assert.equal(claimed(await s.claims.claimTask(s.caller("two"), { task: "kept" })).state, "active");
    assert.deepEqual([s.offer(kept).state, s.offer(kept).reason], ["ended", "ineligible"]);
    assert.deepEqual(s.events(kept).slice(-1), ["offer-end/ended/ineligible/engine"]);
    // Its folder now placed outside the task's project: the same.
    s.listing.delete("one");
    const moved = await reserve("moved");
    s.listing.set("one", { workspace: s.folder("one", s.Q) });
    assert.equal(claimed(await s.claims.claimTask(s.caller("two"), { task: "moved" })).state, "active");
    assert.deepEqual([s.offer(moved).state, s.offer(moved).reason], ["ended", "ineligible"]);
    // The owner's approval of another session's request reads it too.
    s.listing.delete("one");
    s.claims.setSettings(s.P, { mode: "ask" });
    const asked = await reserve("asked");
    const card = claimed(await s.claims.claimTask(s.caller("two"), { task: "asked" }));
    s.listing.set("one", "gone");
    assert.equal((await s.claims.decideRequest(card.request, true)).state, "approved");
    assert.deepEqual([s.offer(asked).state, s.offer(asked).reason], ["ended", "ineligible"]);
    // And a new offer for the task: the owner's, to another session.
    s.listing.delete("one");
    const again = await reserve("again");
    s.listing.set("one", "gone");
    assert.equal((await s.claims.offer("again", 1, "claude:two")).state, "pending");
    assert.deepEqual([s.offer(again).state, s.offer(again).reason], ["ended", "ineligible"]);
  } finally {
    s.done();
  }
});

test("a reading applies only to the offer that was read: a replacement offer made between the reading and the transaction stands", async () => {
  const s = setup();
  try {
    s.claims.setSettings(s.P, { mode: "allow" });
    s.ws.create([task(s, "a")]);
    const first = await s.claims.offer("a", 1, "claude:one");
    // The reading a call makes before its transaction: the pending offer then, and its session, found not eligible.
    const reading = { offer: first.offer, now: null };
    // Meanwhile the reservation is replaced: the first offer is withdrawn, and another is made.
    s.claims.withdrawOffer(first.offer);
    const second = await s.claims.offer("a", 1, "claude:three");
    refusedAs(s.claims.claim(s.caller("two"), "a", { reading }), "reserved");
    assert.equal(s.offer(second.offer).state, "pending", "a different offer id: the earlier reading doesn't apply to it");
    // With no reading at all the reservation stands too.
    refusedAs(s.claims.claim(s.caller("two"), "a"), "reserved");
    // The same offer id: the reading applies.
    assert.equal(claimed(s.claims.claim(s.caller("two"), "a", { reading: { offer: second.offer, now: null } })).state, "active");
    assert.deepEqual([s.offer(second.offer).state, s.offer(second.offer).reason], ["ended", "ineligible"]);
  } finally {
    s.done();
  }
});

test("settlement survives refusal: an ineligible offer stays ended when the competing claim is then refused by its session cap", async () => {
  const s = setup();
  try {
    s.claims.setSettings(s.P, { mode: "allow", limits: { claimsPerSession: 1 } });
    s.ws.create([task(s, "a"), task(s, "b")]);
    claimed(await s.claims.claimTask(s.caller("two"), { task: "b" }));
    const o = await s.claims.offer("a", 1, "claude:one");
    s.listing.set("one", "gone");
    refusedAs(await s.claims.claimTask(s.caller("two"), { task: "a" }), "session-cap");
    // Ending it was part of settling what is due, before the call's own operation: the refusal rolled back only that.
    assert.deepEqual([s.offer(o.offer).state, s.offer(o.offer).reason], ["ended", "ineligible"]);
    assert.equal(s.onBoard("a").reservedFor, null);
  } finally {
    s.done();
  }
});

test("housekeeping reads every pending offer's session, with the same rule: an ineligible one ends, one that can't be told stands", async () => {
  const s = setup();
  try {
    s.claims.setSettings(s.P, { mode: "allow" });
    s.ws.create([task(s, "a"), task(s, "b"), task(s, "c")]);
    const a = await s.claims.offer("a", 1, "claude:one");
    const b = await s.claims.offer("b", 1, "claude:two");
    const c = await s.claims.offer("c", 1, "claude:three");
    s.listing.set("one", "gone");
    s.listing.set("two", "unknown");
    await s.claims.sweepOffers();
    assert.deepEqual([s.offer(a.offer).state, s.offer(a.offer).reason], ["ended", "ineligible"]);
    assert.deepEqual([s.offer(b.offer).state, s.offer(c.offer).state], ["pending", "pending"]);
    // The upper bound is the fixed expiry, whatever can or can't be read.
    s.tick(DEFAULT_CLAIM_LIMITS.offerExpiresAfterMs);
    await s.claims.sweepOffers();
    assert.deepEqual([s.offer(b.offer).state, s.offer(c.offer).state], ["expired", "expired"]);
  } finally {
    s.done();
  }
});

// ---- a leader's offer: assign_task ----

const NO_SESSION = { ok: false, code: "no-such-session", refused: "There's no session with that id that this session can offer a task to." };

test("a leader offers a Ready task to a session it could message, in the specification's order; the offer names its designation and is the leader's event", async () => {
  const s = setup();
  try {
    const d = await s.led(["one"]);
    s.ws.create([task(s, "a"), task(s, "b", { dependencies: ["a"] })]);
    const lead = () => s.caller("lead");
    // Who may offer is the project's setting: under the default, a leader's call is refused as owner-only.
    s.claims.setSettings(s.P, { offers: "owner" });
    refusedAs(await s.claims.assignTask(lead(), { designation: d, task: "a", revision: 1, to: "claude:one" }), "owner-only");
    s.claims.setSettings(s.P, { offers: "designated" });
    // The designated-write check comes before everything about the task or the session.
    refusedAs(await s.claims.assignTask(s.caller("two"), { designation: d, task: "a", revision: 1, to: "claude:one" }), "no-designation");
    refusedAs(await s.claims.assignTask(lead(), { designation: "nope", task: "nope", revision: 9, to: "x" }), "no-designation");
    refusedAs(await s.claims.assignTask(lead(), { designation: d, task: "nope", revision: 1, to: "claude:one" }), "not-in-view");
    refusedAs(await s.claims.assignTask(lead(), { designation: d, task: "a", revision: 2, to: "claude:one" }), "stale-revision");
    refusedAs(await s.claims.assignTask(lead(), { designation: d, task: "a", revision: "1", to: "claude:one" }), "invalid");
    refusedAs(await s.claims.assignTask(lead(), { designation: d, task: "b", revision: 1, to: "claude:one" }), "not-ready");
    assert.equal(s.count("SELECT count(*) AS n FROM work_offers"), 0);
    const o = made(await s.claims.assignTask(lead(), { designation: d, task: "a", revision: 1, to: "claude:one" }));
    assert.deepEqual([o.state, o.expiresAt], ["pending", new Date(s.now() + DEFAULT_CLAIM_LIMITS.offerExpiresAfterMs).toISOString()]);
    const row = s.offer(o.offer);
    assert.deepEqual([row.maker, row.designation, row.session, row.state], ["designated", d, "claude:one", "pending"]);
    assert.deepEqual(s.onBoard("a").offers[0].from, { session: "claude:lead", designation: d });
    assert.deepEqual(s.events(o.offer), ["offer/pending//session"]);
    // The offered session sees who it is from only as the owner or a designated session; the leader sees its own open offers.
    assert.equal(s.listed(s.caller("one"), "a").offer?.from, "designated");
    assert.deepEqual(s.claims.view(lead()).designations[0].offers, [
      { id: o.offer, task: "a", to: "claude:one", state: "pending", expiresAt: new Date(row.expires_at!).toISOString() },
    ]);
    assert.equal(s.claims.view(s.caller("one")).designations.length, 0);
    // A repeated offer of the same task to the same session returns the earlier one: it isn't refused as reserved by itself.
    const again = made(await s.claims.assignTask(lead(), { designation: d, task: "a", revision: 1, to: "claude:one" }));
    assert.deepEqual([again.offer, again.existing, again.state], [o.offer, true, "pending"]);
    // To another session, the task is reserved.
    s.pair("claude:lead", "claude:two");
    refusedAs(await s.claims.assignTask(lead(), { designation: d, task: "a", revision: 1, to: "claude:two" }), "reserved");
    // The leader can do nothing else: it approves no claim. The offered session's claim follows the owner's setting.
    const c = claimed(await s.claims.claimTask(s.caller("one"), { task: "a", offer: o.offer }));
    assert.deepEqual([c.state, s.offer(o.offer).state], ["active", "accepted"]);
    // Claims that came from a leader's offers stay when its designation ends: a claim stands on its own authorization.
    s.claims.removeDesignation(d);
    assert.equal(s.onBoard("a").claim?.id, c.claim);
  } finally {
    s.done();
  }
});

test("contact is messaging's own rules: every session a leader can't reach gets one identical refusal, and nothing is sent or approved", async () => {
  const s = setup();
  try {
    const d = await s.led(["one", "hidden", "revoked", "away", "lead", "nobody-knows"]);
    s.ws.create([task(s, "a")]);
    const offer = (to: unknown) => s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to });
    s.listing.set("hidden", "gone");
    s.listing.set("nobody-knows", "gone");
    s.access.revoke({ kind: "session", agent: "claude", sessionId: "revoked" }, null, s.now());
    s.listing.set("away", { workspace: s.folder("away", s.Q) });
    // An unknown session, a hidden one, a revoked one, one in another project, the leader itself, a name that is no session's.
    for (const to of ["claude:nobody-knows", "claude:hidden", "claude:revoked", "claude:away", "claude:lead", "not a session", 7, null])
      assert.deepEqual({ ...(await offer(to)) }, NO_SESSION, String(to));
    // A direction the owner allowed for messages between two projects never allows an offer across them.
    assert.equal(s.projects.allow(s.P, s.Q), true);
    assert.deepEqual({ ...(await offer("claude:away")) }, NO_SESSION);
    // Messaging turned off: the same refusal, for a session the leader could otherwise reach.
    s.policy.enabled = false;
    assert.deepEqual({ ...(await offer("claude:one")) }, NO_SESSION);
    s.policy.enabled = true;
    // An integration whose session can't be listed now is not a verdict: nothing is created, and the call says to try again.
    s.listing.set("one", "unknown");
    refusedAs(await offer("claude:one"), "unavailable");
    s.listing.delete("one");
    assert.equal(s.count("SELECT count(*) AS n FROM work_offers"), 0);
    assert.equal(made(await offer("claude:one")).state, "pending");
  } finally {
    s.done();
  }
  // Without messaging's contact rules wired in, no leader's offer is let through.
  const bare = setup({ contact: false });
  try {
    const d = await bare.led(["one"]);
    bare.ws.create([task(bare, "a")]);
    assert.deepEqual({ ...(await bare.claims.assignTask(bare.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:one" })) }, NO_SESSION);
  } finally {
    bare.done();
  }
});

test("first contact: an unapproved pair's offer is held for the owner; an approved pair's, or any with first-contact approval off, is pending", async () => {
  const s = setup();
  try {
    const d = await s.led(["known"]);
    // Ordinary message consent cannot satisfy an offer's first-contact check.
    assert.ok(s.projects.consents.add(s.projects.consents.preview(s.P)!.confirmation));
    s.ws.create([task(s, "a"), task(s, "b"), task(s, "c")]);
    const offer = (taskId: string, to: string) => s.claims.assignTask(s.caller("lead"), { designation: d, task: taskId, revision: 1, to });
    assert.equal(made(await offer("a", "claude:known")).state, "pending");
    const held = made(await offer("b", "claude:stranger"));
    assert.deepEqual(
      [held.state, held.awaiting, held.heldUntil],
      ["held", "the owner's approval of this first contact", new Date(s.now() + DEFAULT_CLAIM_LIMITS.requestExpiresAfterMs).toISOString()],
    );
    assert.deepEqual([s.offer(held.offer).pending_at, s.offer(held.offer).expires_at], [null, null]);
    // With first-contact approval turned off in the owner's messaging policy, no offer is held, as no message would be.
    s.policy.firstContactApproval = false;
    assert.equal(made(await offer("c", "claude:another")).state, "pending");
    // Letting offers through approved no pair: done() holds that approvePair was never called.
    assert.equal(s.projects.pairApproved("claude:lead", "claude:stranger"), false);
    assert.equal(s.projects.pairApproved("claude:lead", "claude:another"), false);
  } finally {
    s.done();
  }
});

test("the last word is inside the transaction: a session that became subordinate, or a hierarchy that can't be read, on creation and on a held offer's approval", async () => {
  const s = setup();
  try {
    const d = await s.led(["one"]);
    s.ws.create([task(s, "a"), task(s, "b")]);
    const args = { designation: d, task: "a", revision: 1, to: "claude:one" };
    // The eligibility read before the transaction found the session listed; by the write it works for another session.
    s.hierarchy.set("claude:one", "subordinate");
    assert.deepEqual({ ...s.claims.assign(s.caller("lead"), args, { toNow: { workspace: s.folder("one") } }) }, NO_SESSION);
    // The leader itself became subordinate: the same.
    s.hierarchy.delete("claude:one");
    s.hierarchy.set("claude:lead", "subordinate");
    assert.deepEqual({ ...(await s.claims.assignTask(s.caller("lead"), args)) }, NO_SESSION);
    // A hierarchy that can't be read now: refused for now, nothing created. The refusal is recorded, charged and
    // replayed for its request id, as every agent write's is.
    s.hierarchy.set("claude:lead", "unknown");
    const writes = s.count("SELECT count(*) AS n FROM work_agent_writes");
    const first = refusedAs(await s.claims.assignTask(s.caller("lead", { request: "u1" }), args), "unavailable");
    assert.equal(s.count("SELECT count(*) AS n FROM work_agent_writes"), writes + 1);
    assert.equal(
      s.count("SELECT count(*) AS n FROM work_events WHERE request = 'u1' AND action = 'assign' AND outcome = 'refused' AND reason = 'unavailable'"),
      1,
    );
    s.hierarchy.delete("claude:lead");
    assert.deepEqual(await s.claims.assignTask(s.caller("lead", { request: "u1" }), args), first, "the same request id gets the same refusal");
    assert.equal(s.count("SELECT count(*) AS n FROM work_offers"), 0);
    // A held offer's approval reads the hierarchy again, in its own transaction.
    const held = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "b", revision: 1, to: "claude:stranger" }));
    assert.equal(held.state, "held");
    s.hierarchy.set("claude:stranger", "unknown");
    await assert.rejects(s.claims.decideOffer(held.offer, true), /Nothing changed\. Try again\./);
    assert.equal(s.offer(held.offer).state, "held");
    s.hierarchy.set("claude:stranger", "subordinate");
    assert.deepEqual(await s.claims.decideOffer(held.offer, true), { state: "ended", reason: "no-contact" });
    assert.deepEqual(s.events(held.offer), ["offer/held//session", "offer-end/ended/no-contact/owner"]);
  } finally {
    s.done();
  }
});

// ---- a held offer ----

test("a held offer reserves nothing, and the session it names can't see it, accept it or decline it until the owner lets it through", async () => {
  const s = setup();
  try {
    const d = await s.led();
    s.ws.create([task(s, "a")]);
    const held = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:one" }));
    assert.equal(held.state, "held");
    assert.equal(s.onBoard("a").reservedFor, null);
    assert.deepEqual(
      s.onBoard("a").offers.map((o: OfferView) => [o.id, o.state, o.heldUntil]),
      [[held.offer, "held", s.offer(held.offer).held_until]],
    );
    // Its maker sees it as held.
    assert.deepEqual(s.claims.view(s.caller("lead")).designations[0].offers, [
      { id: held.offer, task: "a", to: "claude:one", state: "held", heldUntil: new Date(s.offer(held.offer).held_until!).toISOString() },
    ]);
    // The session it names sees nothing of it, and its id gets the refusal an unknown id gets.
    const view = s.listed(s.caller("one"), "a");
    assert.deepEqual([view.offer, view.reservedForAnotherSession], [undefined, undefined]);
    const unknown = refusedAs(await s.claims.claimTask(s.caller("one"), { task: "a", offer: "no-such-offer" }), "no-offer");
    assert.equal(refusedAs(await s.claims.claimTask(s.caller("one"), { task: "a", offer: held.offer }), "no-offer").refused, unknown.refused);
    assert.equal(refusedAs(s.claims.release(s.caller("one"), { offer: held.offer }), "no-offer").refused, unknown.refused);
    // Its refused calls aren't linked to the offer either: nothing in the owner's history ties the session to it yet.
    assert.deepEqual(s.events(held.offer), ["offer/held//session"]);
    // A repeated offer returns the held one, as held.
    const again = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:one" }));
    assert.deepEqual([again.offer, again.existing, again.state], [held.offer, true, "held"]);
    // The owner lets it through: it is pending from that moment, and its expiry runs from then.
    s.tick(HOUR);
    assert.deepEqual(await s.claims.decideOffer(held.offer, true), { state: "pending" });
    const row = s.offer(held.offer);
    assert.deepEqual([row.state, row.pending_at, row.expires_at], ["pending", s.now(), s.now() + DEFAULT_CLAIM_LIMITS.offerExpiresAfterMs]);
    assert.deepEqual(s.events(held.offer).slice(-1), ["offer-approve/pending//owner"]);
    assert.equal(s.onBoard("a").reservedFor, "claude:one");
    assert.equal(s.listed(s.caller("one"), "a").offer?.id, held.offer);
    // Approving it again records only the attempt. The pair is still not approved for messages.
    assert.deepEqual(await s.claims.decideOffer(held.offer, true), { state: "pending", reason: "offer-pending" });
    assert.equal(s.projects.pairApproved("claude:lead", "claude:one"), false);
    await assert.rejects(s.claims.decideOffer("nope", true), /no such offer/);
    assert.equal(claimed(await s.claims.claimTask(s.caller("one"), { task: "a", offer: held.offer })).state, "active");
  } finally {
    s.done();
  }
});

/** A held offer of a new task. Made with the listing the offered session has now; a test may change what is reported afterwards. */
async function hold(s: Setup, designation: string, id: string, to = "claude:one") {
  s.ws.create([task(s, id)]);
  const o = made(await s.claims.assignTask(s.caller("lead"), { designation, task: id, revision: 1, to }));
  assert.equal(o.state, "held");
  return o.offer;
}

test("approving a held offer makes every check again, with nothing carried over; a failed check ends it with that reason, and an unanswered one expires", async () => {
  const s = setup();
  try {
    const d = await s.led();
    const ends = async (offer: string, reason: string) => {
      assert.deepEqual(await s.claims.decideOffer(offer, true), { state: "ended", reason }, reason);
      assert.deepEqual([s.offer(offer).state, s.offer(offer).reason], ["ended", reason]);
    };
    // The offered session, read as three answers: not listed, or now in another project.
    const gone = await hold(s, d, "gone");
    s.listing.set("one", "gone");
    await ends(gone, "ineligible");
    s.listing.delete("one");
    const moved = await hold(s, d, "moved");
    s.listing.set("one", { workspace: s.folder("one", s.Q) });
    await ends(moved, "ineligible");
    s.listing.delete("one");
    // Can't be told now: nothing changes, and the owner is told to try again.
    const unknown = await hold(s, d, "unknown");
    s.listing.set("one", "unknown");
    await assert.rejects(s.claims.decideOffer(unknown, true), (e: unknown) => e instanceof ClaimError && e.code === "session-unknown");
    assert.equal(s.offer(unknown).state, "held");
    s.listing.delete("one");
    // The leader's own session likewise: it makes no new call, so its listing is read now.
    s.listing.set("lead", "gone");
    await ends(unknown, "maker-ineligible");
    s.listing.delete("lead");
    // Contact apart from pair approval: messaging turned off since.
    const quiet = await hold(s, d, "quiet");
    s.policy.enabled = false;
    await ends(quiet, "no-contact");
    s.policy.enabled = true;
    // The offered session's access revoked since: storage already ended it, in the revocation's own statement.
    const revoked = await hold(s, d, "revoked", "claude:three");
    s.access.revoke({ kind: "session", agent: "claude", sessionId: "three" }, null, s.now());
    assert.deepEqual(await s.claims.decideOffer(revoked, true), { state: "ended", reason: "offer-ended" });
    assert.equal(s.offer(revoked).reason, "revoked");
    // The task no longer Ready: claimed meanwhile, which ended the held offer with it.
    const taken = await hold(s, d, "taken");
    claimed(await s.claims.claimTask(s.caller("two"), { task: "taken" }));
    assert.deepEqual([s.offer(taken).state, s.offer(taken).reason], ["ended", "claimed"]);
    // Another offer for the task pending by then: the owner's own, made while this one waited.
    const beaten = await hold(s, d, "beaten");
    const owners = await s.claims.offer("beaten", 1, "claude:two");
    await ends(beaten, "reserved");
    assert.equal(s.offer(owners.offer).state, "pending");
    // The owner declines one; one the owner doesn't answer expires as a claim request does.
    const declined = await hold(s, d, "declined");
    assert.deepEqual(await s.claims.decideOffer(declined, false), { state: "declined" });
    assert.deepEqual([s.offer(declined).state, s.offer(declined).reason], ["declined", "owner-declined"]);
    const ignored = await hold(s, d, "ignored");
    s.tick(DEFAULT_CLAIM_LIMITS.requestExpiresAfterMs);
    assert.deepEqual(await s.claims.decideOffer(ignored, true), { state: "expired", reason: "offer-expired" });
    assert.deepEqual(s.events(ignored), ["offer/held//session", "offer-end/expired/expired/engine", "offer-approve/not-applied/offer-expired/owner"]);
    // Who may offer returned to the owner, and the designation removed: each ended what was held, in its own transaction.
    const policy = await hold(s, d, "policy");
    const decision = s.claims.setSettings(s.P, { offers: "owner" }).decision;
    assert.deepEqual([s.offer(policy).state, s.offer(policy).reason, s.offer(policy).decision], ["ended", "owner-only", decision]);
    s.claims.setSettings(s.P, { offers: "designated" });
    const orphan = await hold(s, d, "orphan");
    s.claims.removeDesignation(d);
    assert.deepEqual([s.offer(orphan).state, s.offer(orphan).reason], ["ended", "designation-ended"]);
    assert.deepEqual(s.events(orphan), ["offer/held//session", "offer-end/ended/designation-ended/owner"]);
  } finally {
    s.done();
  }
});

test("limits under a designation: ten pending offers, three held; a held offer takes no pending room and frees its own when it is approved or ends", async () => {
  const s = setup();
  try {
    const sessions = Array.from({ length: 16 }, (_, i) => `s${i}`);
    const d = await s.led(sessions.slice(0, 11));
    s.ws.create(Array.from({ length: 16 }, (_, i) => task(s, `t${i}`)));
    const offer = (i: number, to = `claude:${sessions[i]}`) => s.claims.assignTask(s.caller("lead"), { designation: d, task: `t${i}`, revision: 1, to });
    const open = (state: string) => s.count("SELECT count(*) AS n FROM work_offers WHERE designation = ? AND state = ?", d, state);
    for (let i = 0; i < 9; i++) assert.equal(made(await offer(i)).state, "pending");
    // Held offers: the third is recorded and the fourth refused. They take no pending room.
    const held = [made(await offer(11)), made(await offer(12)), made(await offer(13))];
    assert.deepEqual(
      held.map((h) => h.state),
      ["held", "held", "held"],
    );
    assert.match(refusedAs(await offer(14), "offer-cap").refused, /3 offers waiting for the owner's approval/);
    // The tenth pending offer by approval of a held one succeeds; the eleventh is refused, whichever way it would arrive.
    assert.deepEqual(await s.claims.decideOffer(held[0].offer, true), { state: "pending" });
    assert.equal(open("pending"), 10);
    assert.match(refusedAs(await offer(9), "offer-cap").refused, /10 pending offers/);
    assert.deepEqual(await s.claims.decideOffer(held[1].offer, true), { state: "ended", reason: "offer-cap" });
    // Approved and ended, each freed its held room: two more can wait, and no more.
    assert.equal(made(await offer(14)).state, "held");
    const fourth = made(await offer(15));
    assert.equal(fourth.state, "held");
    assert.equal(open("held"), 3);
    refusedAs(await offer(12), "offer-cap");
    // Declined and withdrawn free it too.
    await s.claims.decideOffer(fourth.offer, false);
    const again = made(await offer(15));
    assert.equal(made(s.claims.assign(s.caller("lead"), { designation: d, withdraw: again.offer })).state, "withdrawn");
    assert.equal(made(await offer(15)).state, "held");
    assert.equal(open("held"), 3);
    // And expiry: everything open has expired a day on, held and pending alike, and both kinds of room are free.
    s.tick(DEFAULT_CLAIM_LIMITS.requestExpiresAfterMs);
    assert.equal(made(await offer(12)).state, "held");
    assert.deepEqual([open("held"), open("pending")], [1, 0]);
    assert.equal(made(await offer(10)).state, "pending");
  } finally {
    s.done();
  }
});

test("held offers under another designation don't count, and storage takes one open offer per leader, task and session", async () => {
  const s = setup();
  try {
    const d = await s.led();
    const other = await s.led([], s.Q, "lead-q");
    s.ws.create([task(s, "a"), task(s, "b"), task(s, "c"), task(s, "d"), task(s, "q1", { project: s.Q })]);
    for (const id of ["a", "b", "c"])
      assert.equal(made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: id, revision: 1, to: "claude:one" })).state, "held");
    // The other project's leader has room of its own.
    s.listing.set("far", { workspace: s.folder("far", s.Q) });
    const q = made(await s.claims.assignTask(s.caller("lead-q"), { designation: other, task: "q1", revision: 1, to: "claude:far" }));
    assert.equal(q.state, "held");
    refusedAs(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "d", revision: 1, to: "claude:one" }), "offer-cap");
    // A leader names only its own designation, in its own project.
    refusedAs(await s.claims.assignTask(s.caller("lead"), { designation: other, task: "d", revision: 1, to: "claude:one" }), "no-designation");
    refusedAs(s.claims.assign(s.caller("lead"), { designation: d, withdraw: q.offer }), "no-offer");
    assert.throws(
      () =>
        s.db
          .prepare(
            `INSERT INTO work_offers(id, task, project, revision, session, integration, maker, maker_session, maker_integration, maker_principal, designation, state, created_at, held_until)
             SELECT 'second', task, project, revision, session, integration, maker, maker_session, maker_integration, maker_principal, designation, 'held', created_at, held_until
             FROM work_offers WHERE id = ?`,
          )
          .run(q.offer),
      /UNIQUE/,
    );
  } finally {
    s.done();
  }
});

test("competing offers: the owner offers a task that has held offers, and a claim on a task ends every open offer on it, held ones too", async () => {
  const s = setup();
  try {
    const d = await s.led();
    s.ws.create([task(s, "a"), task(s, "b")]);
    const heldOne = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:one" }));
    const heldTwo = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:two" }));
    assert.deepEqual([heldOne.state, heldTwo.state], ["held", "held"]);
    // Held offers reserve nothing: other offers for the task can be made while they wait.
    const owners = await s.claims.offer("a", 1, "claude:three");
    assert.equal(s.onBoard("a").offers.length, 3);
    // The offered session claims the ordinary way, naming no offer: its pending offer ends as claimed, and so does every held one.
    const c = claimed(await s.claims.claimTask(s.caller("three"), { task: "a" }));
    assert.equal(c.state, "active");
    for (const id of [owners.offer, heldOne.offer, heldTwo.offer])
      assert.deepEqual([s.offer(id).state, s.offer(id).reason, s.offer(id).claim], ["ended", "claimed", null]);
    assert.deepEqual(s.onBoard("a").offers, []);
    // A claimed task takes no offer.
    refusedAs(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:one" }), "claimed");
    await assert.rejects(s.claims.offer("a", 1, "claude:one"), /Only a Ready task can be offered/);
    // A session with no offer claims a task that only has held offers: they end too.
    const held = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "b", revision: 1, to: "claude:one" }));
    claimed(await s.claims.claimTask(s.caller("four"), { task: "b" }));
    assert.deepEqual([s.offer(held.offer).state, s.offer(held.offer).reason], ["ended", "claimed"]);
  } finally {
    s.done();
  }
});

test("two leaders, two offers, one task: a replaced leader's offers end with its designation, and its ids stop working", async () => {
  const s = setup();
  try {
    const first = await s.led(["one"]);
    s.ws.create([task(s, "a"), task(s, "b")]);
    const o = made(await s.claims.assignTask(s.caller("lead"), { designation: first, task: "a", revision: 1, to: "claude:one" }));
    const card = claimed(await s.claims.claimTask(s.caller("one", { trust: "routing" }), { task: "a", offer: o.offer }));
    assert.equal(card.state, "pending-approval");
    // The owner designates another leader: the role has one holder, so the first designation ends, and its offers with it.
    s.pair("claude:next", "claude:two");
    const second = (await s.claims.designate(s.P, "claude:next", "leader")).designation;
    assert.deepEqual([s.offer(o.offer).state, s.offer(o.offer).reason], ["ended", "designation-ended"]);
    // The request bound to the ended offer closed with it, as stale.
    assert.deepEqual(
      { ...s.db.prepare("SELECT state, reason FROM work_claim_requests WHERE id = ?").get(card.request!) },
      { state: "stale", reason: "offer-ended" },
    );
    assert.deepEqual(s.events(o.offer).slice(-2), ["claim-request-close/stale/offer-ended/owner", "offer-end/ended/designation-ended/owner"]);
    // The reservation is released: the second leader offers the same task to another session.
    const p = made(await s.claims.assignTask(s.caller("next"), { designation: second, task: "a", revision: 1, to: "claude:two" }));
    assert.equal(p.state, "pending");
    // The first leader's calls under its ended designation are refused, and it can't use the new one.
    refusedAs(await s.claims.assignTask(s.caller("lead"), { designation: first, task: "b", revision: 1, to: "claude:one" }), "no-designation");
    refusedAs(s.claims.assign(s.caller("lead"), { designation: first, withdraw: o.offer }), "no-designation");
    refusedAs(await s.claims.assignTask(s.caller("lead"), { designation: second, task: "b", revision: 1, to: "claude:one" }), "no-designation");
    // Designated again, the session holds a new id: a call still naming the ended one is refused.
    const third = (await s.claims.designate(s.P, "claude:lead", "leader")).designation;
    assert.deepEqual([s.offer(p.offer).state, s.offer(p.offer).reason], ["ended", "designation-ended"]);
    refusedAs(await s.claims.assignTask(s.caller("lead"), { designation: first, task: "b", revision: 1, to: "claude:one" }), "no-designation");
    assert.equal(made(await s.claims.assignTask(s.caller("lead"), { designation: third, task: "b", revision: 1, to: "claude:one" })).state, "pending");
  } finally {
    s.done();
  }
});

test("a leader withdraws only its own open offer, by its id; the offered session declines by naming the offer alone", async () => {
  const s = setup();
  try {
    const d = await s.led(["one", "two"]);
    s.ws.create([task(s, "a"), task(s, "b")]);
    const o = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:one" }));
    const owners = await s.claims.offer("b", 1, "claude:two");
    // Not its own: the owner's offer gets the refusal an unknown id gets.
    refusedAs(s.claims.assign(s.caller("lead"), { designation: d, withdraw: owners.offer }), "no-offer");
    refusedAs(s.claims.assign(s.caller("lead"), { designation: d, withdraw: "nope" }), "no-offer");
    refusedAs(s.claims.assign(s.caller("lead"), { designation: d, withdraw: o.offer, task: "a" }), "invalid");
    // The session it wasn't made to can neither accept nor decline it.
    refusedAs(s.claims.release(s.caller("two"), { offer: o.offer }), "no-offer");
    refusedAs(await s.claims.claimTask(s.caller("two"), { task: "a", offer: o.offer }), "no-offer");
    // An offer names its task: it accepts no other.
    refusedAs(await s.claims.claimTask(s.caller("one"), { task: "b", offer: o.offer }), "no-offer");
    // Declining takes no text: a claim's reason beside an offer is refused.
    refusedAs(s.claims.release(s.caller("one"), { offer: o.offer, reason: "No time." }), "invalid");
    assert.deepEqual({ ...s.claims.release(s.caller("one"), { offer: o.offer }) }, { ok: true, offer: o.offer, state: "declined" });
    // The refused calls of the two sessions that could know of the offer are part of its history; the others' aren't.
    assert.deepEqual(s.events(o.offer), [
      "offer/pending//session",
      "assign/refused/invalid/session",
      "release/refused/invalid/session",
      "offer-end/declined/session-declined/session",
    ]);
    refusedAs(s.claims.release(s.caller("one"), { offer: o.offer }), "no-offer");
    // Withdrawal, by the leader that made it.
    const again = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:one" }));
    assert.deepEqual({ ...s.claims.assign(s.caller("lead"), { designation: d, withdraw: again.offer }) }, { ok: true, offer: again.offer, state: "withdrawn" });
    assert.deepEqual([s.offer(again.offer).state, s.offer(again.offer).reason], ["withdrawn", "maker-withdrew"]);
    refusedAs(s.claims.assign(s.caller("lead"), { designation: d, withdraw: again.offer }), "no-offer");
    // The owner withdraws any open offer, a leader's too.
    const third = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:one" }));
    assert.equal(s.claims.withdrawOffer(third.offer).state, "withdrawn");
  } finally {
    s.done();
  }
});

test("an offer is valid for one revision: an owner edit ends it, a call naming the earlier revision is refused as stale, and the leader offers again", async () => {
  const s = setup();
  try {
    const d = await s.led(["one"]);
    s.ws.create([task(s, "a"), task(s, "b")]);
    const pending = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:one" }));
    const held = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "b", revision: 1, to: "claude:two" }));
    assert.deepEqual([pending.state, held.state], ["pending", "held"]);
    s.ws.update({ ...task(s, "a"), objective: "Do a, differently." }, 1);
    s.ws.update({ ...task(s, "b"), objective: "Do b, differently." }, 1);
    for (const id of [pending.offer, held.offer]) {
      assert.deepEqual([s.offer(id).state, s.offer(id).reason], ["ended", "task-edited"]);
      assert.equal(s.events(id).at(-1), "offer-end/ended/task-edited/owner");
    }
    // A repeated call naming the earlier revision is refused as stale, for a held and for a pending earlier offer.
    refusedAs(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:one" }), "stale-revision");
    refusedAs(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "b", revision: 1, to: "claude:two" }), "stale-revision");
    const again = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 2, to: "claude:one" }));
    assert.notEqual(again.offer, pending.offer);
    assert.equal(again.existing, undefined);
  } finally {
    s.done();
  }
});

// ---- identity ----

test("identity: a caller at routing level is refused as leader whatever it is designated, from every kind of integration; a designation alone never satisfies the trust check", async () => {
  const s = setup();
  try {
    s.ws.create([task(s, "a")]);
    s.claims.setSettings(s.P, { mode: "allow", offers: "designated", limits: { writesPerMinute: 600 } });
    for (const agent of ["claude", "codex", "grok"]) {
      const d = (await s.claims.designate(s.P, `${agent}:boss`, "leader")).designation;
      s.pair(`${agent}:boss`, "claude:one");
      const args = { designation: d, task: "a", revision: 1, to: "claude:one" };
      // The same session, the same designation: only the identity this call was made with differs.
      refusedAs(await s.claims.assignTask(s.caller("boss", { agent, trust: "routing" }), args), "identity");
      assert.equal(s.count("SELECT count(*) AS n FROM work_offers WHERE state = 'pending'"), 0, agent);
      // It is shown its designation, and that it can't use it now.
      const shown = s.claims.view(s.caller("boss", { agent, trust: "routing" })).designations[0];
      assert.deepEqual([shown.actions[0].usable, shown.offers], [false, undefined]);
      const o = made(await s.claims.assignTask(s.caller("boss", { agent }), args));
      // An integration that sometimes corroborates and sometimes doesn't: its next call, at routing level, is refused again.
      refusedAs(s.claims.assign(s.caller("boss", { agent, trust: "routing" }), { designation: d, withdraw: o.offer }), "identity");
      assert.equal(made(s.claims.assign(s.caller("boss", { agent }), { designation: d, withdraw: o.offer })).state, "withdrawn");
    }
  } finally {
    s.done();
  }
});

test("a leader call refused for insufficient identity before the tool runs is recorded, charged, and replayed for the same request id", async () => {
  const s = setup();
  try {
    const d = await s.led(["one"]);
    s.ws.create([task(s, "a")]);
    const assign = workingStateTools(s.claims).find((t) => t.name === "assign_task")!;
    assert.equal(assign.requiredTrust, "corroborated");
    const args = { designation: d, task: "a", revision: 1, to: "claude:one" };
    const routed = s.caller("lead", { trust: "routing" });
    const writes = s.count("SELECT count(*) AS n FROM work_agent_writes");
    // What the dispatcher does when the caller's identity doesn't meet the tool's trust (src/messaging/agent-api.ts).
    assign.refused?.({ principal: routed.principal, integration: "claude", idempotencyKey: "pre-1", args }, "identity");
    assert.equal(s.count("SELECT count(*) AS n FROM work_agent_writes"), writes + 1, "charged");
    assert.equal(
      s.count("SELECT count(*) AS n FROM work_events WHERE request = 'pre-1' AND action = 'assign' AND outcome = 'refused' AND reason = 'identity'"),
      1,
    );
    // The request id keeps that refusal: the same call again, even at corroborated level, gets it back and offers nothing.
    const replayed = refusedAs(await s.claims.assignTask(s.caller("lead", { request: "pre-1" }), args), "identity");
    assert.match(replayed.refused, /identity isn't established well enough/);
    assert.equal(s.count("SELECT count(*) AS n FROM work_offers"), 0);
    // The same id with other arguments is a conflict, as for every agent write: the ids a call names are in its digest.
    refusedAs(await s.claims.assignTask(s.caller("lead", { request: "pre-1" }), { ...args, to: "claude:two" }), "request-reused");
    const o = made(await s.claims.assignTask(s.caller("lead", { request: "pre-2" }), args));
    refusedAs(s.claims.assign(s.caller("lead", { request: "pre-2" }), { designation: d, withdraw: o.offer }), "request-reused");
    // The tool itself returns a refusal as data, and runs the same write.
    const viaTool = (await assign.run({
      principal: s.caller("lead").principal,
      integration: "claude",
      idempotencyKey: "pre-3",
      args: { ...args, extra: "ignored" },
    } as never)) as Made;
    assert.deepEqual([viaTool.offer, viaTool.existing], [o.offer, true]);
  } finally {
    s.done();
  }
});

test("through the dispatcher: a routing-level leader call is refused before the tool runs, and that refusal is in the record, charged, and what its request id returns", async () => {
  const s = setup();
  try {
    const d = await s.led(["one"]);
    s.ws.create([task(s, "a")]);
    const tools = new AgentTools();
    for (const tool of workingStateTools(s.claims)) tools.register(tool);
    const integrations = new Integrations().register({
      id: "claude",
      tools: ["assign_task"],
      identity: { resolve: () => ({ ok: false, reason: "unused" }), stillMatches: () => true, grantContextKey: () => "ctx" },
      sessions: { list: () => [], eligibility: (sessionId: string) => ({ ok: true, session: { id: sessionId } }) },
      send: () => ({ error: "unused" }),
      status: () => undefined,
    } as never);
    const grants = new Grants({ idleMs: 60_000, lifetimeMs: 600_000 });
    const call = async (trust: TrustLevel, key: string, args: object) => {
      const issue = grants.issue("claude", "relay-1", "ctx", s.caller("lead", { trust }).principal);
      assert.ok(issue.ok);
      const token = issue.grant.token;
      let answer: { status: number; body: Record<string, unknown> } | undefined;
      const handled = await handleAgentApi(
        { headers: { "x-agent-key": "k", "x-agent-grants": token }, socket: {} } as never,
        {} as never,
        "/api/v1/agent/tools/assign_task",
        "POST",
        {
          integrations,
          grants,
          access: s.access,
          projects: s.projects,
          tools,
          agentKey: () => "k",
          readBody: async () => ({ integration: "claude", relayId: "relay-1", idempotencyKey: key, arguments: args }),
          json: (_res: unknown, status: number, body: unknown) => {
            answer = { status, body: body as Record<string, unknown> };
          },
        } as never,
      );
      assert.equal(handled, true);
      grants.revoke(token);
      return answer!;
    };
    const args = { designation: d, task: "a", revision: 1, to: "claude:one" };
    const writes = s.count("SELECT count(*) AS n FROM work_agent_writes");
    const refused = await call("routing", "disp-1", args);
    assert.deepEqual([refused.status, refused.body.error], [403, "assign_task needs corroborated identity; this session has routing."]);
    assert.equal(s.count("SELECT count(*) AS n FROM work_agent_writes"), writes + 1, "charged");
    assert.equal(
      s.count("SELECT count(*) AS n FROM work_events WHERE request = 'disp-1' AND action = 'assign' AND outcome = 'refused' AND reason = 'identity'"),
      1,
    );
    assert.equal(s.count("SELECT count(*) AS n FROM work_offers"), 0);
    // The same request id at corroborated level: the dispatcher lets it through, and the write replays the refusal.
    const replayed = await call("corroborated", "disp-1", args);
    assert.equal(replayed.status, 200);
    assert.match(JSON.stringify(replayed.body), /"code":"identity"/);
    assert.equal(s.count("SELECT count(*) AS n FROM work_offers"), 0);
    // A new request id, properly identified, makes the offer.
    const ok = await call("corroborated", "disp-2", args);
    assert.equal(ok.status, 200);
    assert.equal(s.count("SELECT count(*) AS n FROM work_offers WHERE state = 'pending'"), 1);
  } finally {
    s.done();
  }
});

// ---- structured blockers ----

test("a blocker's task: stored with blocked progress, shown through each reader's view, cleared with the blocker, and it changes no dependency", async () => {
  const s = setup();
  try {
    s.claims.setSettings(s.P, { mode: "allow", limits: { writesPerMinute: 600 } });
    s.claims.setSettings(s.Q, { mode: "allow" });
    s.ws.create([task(s, "a"), task(s, "b"), task(s, "q1", { project: s.Q })]);
    const one = () => s.caller("one");
    const held = claimed(await s.claims.claimTask(one(), { task: "a" })).claim!;
    // Only blocked progress names a task, and only another task in the caller's view at that write.
    refusedAs(s.claims.report(one(), { claim: held, note: "Waiting.", blockedOn: "b" }), "invalid");
    refusedAs(s.claims.report(one(), { claim: held, progress: "in_progress", blockedOn: "b" }), "invalid");
    refusedAs(s.claims.report(one(), { claim: held, progress: "blocked", blocker: "Waiting on myself.", blockedOn: "a" }), "invalid");
    const hidden = refusedAs(s.claims.report(one(), { claim: held, progress: "blocked", blocker: "Needs q1.", blockedOn: "q1" }), "not-in-view");
    assert.deepEqual(
      refusedAs(s.claims.report(one(), { claim: held, progress: "blocked", blocker: "Needs it.", blockedOn: "no-such-task" }), "not-in-view"),
      hidden,
    );
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_notes"), 0);
    assert.equal(s.claims.report(one(), { claim: held, progress: "blocked", blocker: "Needs b first.", blockedOn: "b" }).ok, true);
    assert.deepEqual({ ...s.db.prepare("SELECT blocker, blocked_on FROM work_claims WHERE id = ?").get(held) }, { blocker: "Needs b first.", blocked_on: "b" });
    assert.deepEqual(
      { ...s.db.prepare("SELECT blocker, blocked_on FROM work_claim_notes WHERE claim = ?").get(held) },
      { blocker: "Needs b first.", blocked_on: "b" },
    );
    // The holder sees the id; no other session sees another's blocker; the owner's board shows the link on both cards.
    assert.equal((s.listed(one(), "a").claim as { blockedOn?: string }).blockedOn, "b");
    assert.deepEqual(s.listed(s.caller("two"), "a").claim, { heldByAnotherSession: true });
    assert.deepEqual([s.onBoard("a").claim?.blockedOn, s.onBoard("b").blocking, s.onBoard("a").notes[0].blockedOn], ["b", ["a"], "b"]);
    // It changes no dependency, no readiness and no status: b is still Ready and a's record is as the owner wrote it.
    assert.deepEqual([s.ws.task("a")!.dependencies, s.ws.task("a")!.revision, s.onBoard("b").column], [[], 1, "ready"]);
    assert.equal(claimed(await s.claims.claimTask(s.caller("two"), { task: "b" })).state, "active");
    // The named task leaves the holder's view (the owner moves it): the holder is told only that it waits on one outside it.
    s.ws.update({ ...task(s, "b"), project: s.Q }, 1);
    const outside = s.listed(one(), "a").claim as { blockedOn?: string; blockedOnTaskOutsideView?: true };
    assert.deepEqual([outside.blockedOn, outside.blockedOnTaskOutsideView], [undefined, true]);
    // A note alone leaves it; a new blocked report without a task replaces it; in_progress clears it, as the text is.
    s.claims.report(one(), { claim: held, note: "Still waiting." });
    assert.equal(s.onBoard("a").claim?.blockedOn, "b");
    s.claims.report(one(), { claim: held, progress: "blocked", blocker: "Something else now." });
    assert.deepEqual([s.onBoard("a").claim?.blockedOn, s.onBoard("a").claim?.blocker], [null, "Something else now."]);
    s.ws.create([task(s, "c")]);
    s.claims.report(one(), { claim: held, progress: "blocked", blocker: "Needs c.", blockedOn: "c" });
    s.claims.report(one(), { claim: held, progress: "in_progress" });
    assert.deepEqual([s.onBoard("a").claim?.blockedOn, s.onBoard("a").claim?.blocker, s.onBoard("c").blocking], [null, null, []]);
    assert.equal((s.listed(one(), "a").claim as { blockedOn?: string }).blockedOn, undefined);
  } finally {
    s.done();
  }
});

// ---- settings and policy history ----

test("who may offer is the owner's setting, with its limits; every policy decision records each setting it changed, with its old and new value", async () => {
  const s = setup();
  try {
    assert.deepEqual(
      [s.claims.settings(s.P).offers, s.claims.settings(s.P).limits.pendingOffersPerLeader, s.claims.settings(s.P).limits.heldOffersPerLeader],
      ["owner", 10, 3],
    );
    assert.equal(s.claims.settings(s.P).limits.offerExpiresAfterMs, 24 * HOUR);
    assert.throws(() => s.claims.setSettings(s.P, { offers: "anyone" }), /offers must be one of owner, designated/);
    assert.throws(() => s.claims.setSettings(s.P, { limits: { heldOffersPerLeader: 0 } }), /heldOffersPerLeader must be a whole number/);
    const changesOf = (decision: string) =>
      JSON.parse((s.db.prepare("SELECT changes FROM work_policy_decisions WHERE id = ?").get(decision) as { changes: string }).changes);
    const first = s.claims.setSettings(s.P, { mode: "ask", offers: "designated", limits: { heldOffersPerLeader: 2 } });
    assert.deepEqual([first.offers, first.limits.heldOffersPerLeader], ["designated", 2]);
    assert.deepEqual(changesOf(first.decision), { mode: ["off", "ask"], offers: ["owner", "designated"], "limits.heldOffersPerLeader": [3, 2] });
    // A decision that changes nothing records that it changed nothing; the mode columns stay as they were.
    const same = s.claims.setSettings(s.P, { mode: "ask" });
    assert.deepEqual(changesOf(same.decision), {});
    assert.deepEqual(
      { ...s.db.prepare("SELECT old_mode, new_mode FROM work_policy_decisions WHERE id = ?").get(same.decision) },
      { old_mode: "ask", new_mode: "ask" },
    );
    // The owner's own offers stay when offers return to the owner alone: only a leader's end.
    s.ws.create([task(s, "a"), task(s, "b")]);
    const d = (await s.claims.designate(s.P, "claude:lead", "leader")).designation;
    s.pair("claude:lead", "claude:one");
    const leaders = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:one" }));
    const owners = await s.claims.offer("b", 1, "claude:one");
    const back = s.claims.setSettings(s.P, { offers: "owner" });
    assert.deepEqual(changesOf(back.decision), { offers: ["designated", "owner"] });
    assert.deepEqual([s.offer(leaders.offer).state, s.offer(leaders.offer).reason, s.offer(leaders.offer).decision], ["ended", "owner-only", back.decision]);
    assert.equal(s.offer(owners.offer).state, "pending");
    assert.equal(s.claims.board().projects.find((p) => p.project === s.P)?.offers, "owner");
  } finally {
    s.done();
  }
});

// ---- storage ----

test("storage enforces what no code path may skip: ids, identity, final states, one pending offer, the reservation, and what a request or claim may name", async () => {
  const s = setup();
  try {
    const d = await s.led(["one"]);
    s.ws.create([task(s, "a"), task(s, "b"), task(s, "c")]);
    let pending = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:one" })).offer;
    const held = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "b", revision: 1, to: "claude:two" })).offer;
    const run = (sql: string, ...args: Array<string | number | null>) => s.db.prepare(sql).run(...args);
    const copy = (id: string, from: string, changes = "") =>
      run(
        `INSERT INTO work_offers(id, task, project, revision, session, integration, maker, maker_session, maker_integration, maker_principal, designation, state, created_at, held_until, pending_at, expires_at)
         SELECT ?, task, project, revision, ${changes || "session"}, integration, maker, maker_session, maker_integration, maker_principal, designation, state, created_at, held_until, pending_at, expires_at
         FROM work_offers WHERE id = ?`,
        id,
        from,
      );
    assert.throws(() => copy(pending, pending), /never reused|UNIQUE/);
    assert.throws(() => copy("second-pending", pending, "'claude:three'"), /UNIQUE/, "one pending offer per task");
    assert.throws(() => run("UPDATE work_offers SET session = 'claude:three' WHERE id = ?", pending), /identity never changes/);
    assert.throws(() => run("UPDATE work_offers SET designation = NULL, maker = 'owner' WHERE id = ?", pending), /identity never changes/);
    assert.throws(() => run("UPDATE work_offers SET state = 'held' WHERE id = ?", pending), /never held again/);
    assert.throws(() => run("UPDATE work_offers SET expires_at = expires_at + 1 WHERE id = ?", pending), /expiry is fixed/);
    assert.throws(() => run("UPDATE work_offers SET pending_at = 5, expires_at = 6 WHERE id = ?", held), /expiry is fixed/);
    assert.throws(
      () => run("UPDATE work_offers SET state = 'accepted', reason = 'accepted', ended_at = 1, claim = 'nope' WHERE id = ?", pending),
      /accepted only by a claim/,
    );
    assert.throws(
      () => run("UPDATE work_offers SET state = 'accepted', reason = 'accepted', ended_at = 1, claim = 'nope' WHERE id = ?", held),
      /accepted only by a claim/,
    );
    assert.throws(() => run("DELETE FROM work_offers WHERE id = ?", pending), /kept as long as its task/);
    // A new offer is open, for an open unclaimed task of its project at its current revision, to a session not revoked.
    const fresh = (id: string, set: string) =>
      run(
        `INSERT INTO work_offers(id, task, project, revision, session, integration, maker, state, created_at, pending_at, expires_at) VALUES (?, ${set}, 'claude', 'owner', 'pending', 1, 1, 2)`,
        id,
      );
    assert.throws(() => fresh("x1", `'c', '${s.P}', 2, 'claude:three'`), /open, unclaimed task/);
    assert.throws(() => fresh("x2", `'c', '${s.Q}', 1, 'claude:three'`), /open, unclaimed task|aren't Off/);
    assert.throws(() => fresh("x3", `'nope', '${s.P}', 1, 'claude:three'`), /open, unclaimed task/);
    s.access.revoke({ kind: "session", agent: "claude", sessionId: "barred" }, null, s.now());
    assert.throws(() => fresh("x4", `'c', '${s.P}', 1, 'claude:barred'`), /access isn't revoked/);
    assert.throws(
      () =>
        run(
          `INSERT INTO work_offers(id, task, project, revision, session, integration, maker, state, created_at, ended_at, reason) VALUES ('x5', 'c', ?, 1, 'claude:three', 'claude', 'owner', 'declined', 1, 2, 'x')`,
          s.P,
        ),
      /pending or held when it is made/,
    );
    // A leader's offer needs its own live designation that grants offers, and the project's leave.
    assert.throws(
      () => copy("x6", held, "'claude:three'").changes && run("UPDATE work_offers SET maker_session = 'claude:other' WHERE id = 'x6'"),
      /identity never changes/,
    );
    s.claims.setSettings(s.P, { offers: "owner" });
    assert.equal(s.offer(held).state, "ended");
    assert.throws(
      () =>
        run(
          `INSERT INTO work_offers(id, task, project, revision, session, integration, maker, maker_session, maker_integration, maker_principal, designation, state, created_at, pending_at, expires_at)
           VALUES ('x7', 'c', ?, 1, 'claude:three', 'claude', 'designated', 'claude:lead', 'claude', '{}', ?, 'pending', 1, 1, 2)`,
          s.P,
          d,
        ),
      /under its own live designation/,
    );
    s.claims.setSettings(s.P, { offers: "designated" });
    assert.throws(
      () =>
        run(
          `INSERT INTO work_offers(id, task, project, revision, session, integration, maker, maker_session, maker_integration, maker_principal, designation, state, created_at, pending_at, expires_at)
           VALUES ('x8', 'c', ?, 1, 'claude:three', 'claude', 'designated', 'claude:someone-else', 'claude', '{}', ?, 'pending', 1, 1, 2)`,
          s.P,
          d,
        ),
      /under its own live designation/,
    );
    // The reservation, in storage: a claim on a task with a pending offer is created only for that offer's session.
    const offered = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "c", revision: 1, to: "claude:one" })).offer;
    const claim = (id: string, session: string, offer: string | null, taskId = "c") =>
      run(
        `INSERT INTO work_claims(id, task, project, session, integration, principal, trust, basis, card, state, progress, acquired_at, renewed_at, offer)
         VALUES (?, ?, ?, ?, 'claude', '{}', 'corroborated', 'allow-corroborated', NULL, 'active', 'in_progress', 1, 1, ?)`,
        id,
        taskId,
        s.P,
        session,
        offer,
      );
    assert.throws(() => claim("k1", "claude:two", null), /reserved for one session/);
    // A request or a claim names only a pending offer made to its own session for its own task.
    assert.throws(() => claim("k2", "claude:one", held, "b"), /names only a pending offer/);
    assert.throws(() => claim("k3", "claude:one", "no-such-offer"), /names only a pending offer/);
    const card = (id: string, session: string, offer: string | null, taskId = "c") =>
      run(
        `INSERT INTO work_claim_requests(id, task, project, revision, terms, session, integration, principal, trust, state, created_at, expires_at, offer)
         VALUES (?, ?, ?, 1, '{}', ?, 'claude', '{}', 'routing', 'pending', 1, ?, ?)`,
        id,
        taskId,
        s.P,
        session,
        s.now() + HOUR,
        offer,
      );
    assert.throws(() => card("q1", "claude:two", offered), /names only a pending offer/);
    assert.throws(() => card("q2", "claude:one", pending), /names only a pending offer/);
    card("q3", "claude:one", offered);
    assert.throws(() => run("UPDATE work_claim_requests SET offer = NULL WHERE id = 'q3'"), /never changes which offer/);
    // However a pending offer ends, the pending request bound to it closes as stale in that statement.
    run("UPDATE work_offers SET state = 'withdrawn', reason = 'by-hand', ended_at = ? WHERE id = ?", s.now(), offered);
    assert.deepEqual(
      { ...s.db.prepare("SELECT state, reason, decided_at FROM work_claim_requests WHERE id = 'q3'").get() },
      { state: "stale", reason: "offer-ended", decided_at: s.now() },
    );
    assert.deepEqual(s.events(offered).slice(-1), ["claim-request-close/stale/offer-ended/engine"]);
    // An ended offer stays ended.
    assert.throws(() => run("UPDATE work_offers SET state = 'pending', reason = NULL, ended_at = NULL WHERE id = ?", offered), /stays ended/);
    // The named offer's own session and task: the claim is taken, and only then may the offer be accepted, by that claim.
    assert.equal(s.offer(pending).reason, "owner-only", "ended when offers returned to the owner, above");
    pending = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:one" })).offer;
    claim("k4", "claude:one", pending, "a");
    assert.throws(() => run("UPDATE work_claims SET offer = NULL WHERE id = 'k4'"), /never changes which offer/);
    run("UPDATE work_offers SET state = 'accepted', reason = 'accepted', ended_at = ?, claim = 'k4' WHERE id = ?", s.now(), pending);
    assert.throws(() => fresh("x9", `'a', '${s.P}', 1, 'claude:three'`), /open, unclaimed task/);
    // An offer is deleted with its task, and only then.
    s.db.exec("PRAGMA foreign_keys = OFF");
    run("DELETE FROM work_tasks WHERE id = 'c'");
    assert.equal(s.count("SELECT count(*) AS n FROM work_offers WHERE task = 'c'"), 0);
    assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE offer = ?", offered), 0);
  } finally {
    s.done();
  }
});

test("storage ends offers in the statement of their cause, however it is written: a revocation, a designation's end, a setting, an owner edit", async () => {
  const s = setup();
  try {
    const d = await s.led(["one", "two", "three"]);
    s.ws.create([task(s, "a"), task(s, "b"), task(s, "c"), task(s, "d"), task(s, "e")]);
    const offer = async (id: string, to: string) => made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: id, revision: 1, to })).offer;
    const run = (sql: string, ...args: Array<string | number | null>) => s.db.prepare(sql).run(...args);
    // A revocation written directly: what was due first, as the engine's act; then the offers made to its subject.
    const due = await offer("a", "claude:one");
    s.tick(DEFAULT_CLAIM_LIMITS.offerExpiresAfterMs - 1);
    const live = await offer("b", "claude:one");
    s.tick(1);
    run("INSERT INTO agent_access_revocations (subject, revoked_at, reason) VALUES ('session:claude:one', ?, NULL)", s.now());
    assert.deepEqual([s.offer(due).state, s.offer(due).reason, s.offer(due).ended_at], ["expired", "expired", s.now()]);
    assert.deepEqual([s.offer(live).state, s.offer(live).reason], ["ended", "revoked"]);
    assert.deepEqual(s.events(due).slice(-1), ["offer-end/expired/expired/engine"]);
    assert.deepEqual(s.events(live).slice(-1), ["offer-end/ended/revoked/owner"]);
    assert.equal(s.count("SELECT count(*) AS n FROM audit_log WHERE action = 'work-offer-end' AND subject IN ('a', 'b')"), 2);
    // A project's setting written directly to say offers are the owner's: a leader's open offers end, the owner's don't.
    const leaders = await offer("c", "claude:two");
    const owners = (await s.claims.offer("d", 1, "claude:two")).offer;
    const bound = claimed(await s.claims.claimTask(s.caller("two", { trust: "routing" }), { task: "c", offer: leaders })).request!;
    run("UPDATE work_project_settings SET offers = 'owner', updated_at = ? WHERE project = ?", s.now(), s.P);
    assert.deepEqual([s.offer(leaders).state, s.offer(leaders).reason, s.offer(owners).state], ["ended", "owner-only", "pending"]);
    assert.deepEqual({ ...s.db.prepare("SELECT state, reason FROM work_claim_requests WHERE id = ?").get(bound) }, { state: "stale", reason: "offer-ended" });
    assert.deepEqual(s.events(leaders).slice(-2), ["claim-request-close/stale/offer-ended/owner", "offer-end/ended/owner-only/owner"]);
    // A designation ended directly: the offers made under it end, as the owner's act.
    run("UPDATE work_project_settings SET offers = 'designated', updated_at = ? WHERE project = ?", s.now(), s.P);
    const under = await offer("c", "claude:three");
    run("UPDATE work_designations SET state = 'ended', reason = 'removed', ended_at = ? WHERE id = ?", s.now(), d);
    assert.deepEqual([s.offer(under).state, s.offer(under).reason], ["ended", "designation-ended"]);
    assert.deepEqual(s.events(under).slice(-1), ["offer-end/ended/designation-ended/owner"]);
    // The leader's own revocation ends its designation, and so its offers, in the one statement.
    const again = (await s.claims.designate(s.P, "claude:lead", "leader")).designation;
    const mine = made(await s.claims.assignTask(s.caller("lead"), { designation: again, task: "c", revision: 1, to: "claude:three" })).offer;
    run("INSERT INTO agent_access_revocations (subject, revoked_at, reason) VALUES ('integration:claude', ?, NULL)", s.now());
    assert.deepEqual([s.offer(mine).state, s.offer(owners).state], ["ended", "ended"]);
    assert.equal(s.offer(owners).reason, "revoked");
    run("DELETE FROM agent_access_revocations");
    // An owner edit written directly, and a setting written directly to say Off.
    const edited = (await s.claims.offer("e", 1, "codex:x")).offer;
    run("UPDATE work_tasks SET revision = revision + 1, updated_at = ? WHERE id = 'e'", s.now());
    assert.deepEqual([s.offer(edited).state, s.offer(edited).reason], ["ended", "task-edited"]);
    const last = (await s.claims.offer("e", 2, "codex:x")).offer;
    run("UPDATE work_project_settings SET mode = 'off', updated_at = ? WHERE project = ?", s.now(), s.P);
    assert.deepEqual([s.offer(last).state, s.offer(last).reason], ["ended", "project-off"]);
    assert.equal(s.count("SELECT count(*) AS n FROM work_offers WHERE state IN ('held', 'pending')"), 0);
  } finally {
    s.done();
  }
});

// ---- upgrade ----

test("a ledger with designations, guidelines, reports, claims and requests upgrades: every row is as it was, and offers work from then on", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-offers-upgrade-"));
  const file = join(dir, "ledger.db");
  try {
    const before = MIGRATIONS.filter((m) => m.version < OFFERS.version);
    const old = new DatabaseSync(file);
    old.exec("PRAGMA recursive_triggers = ON");
    old.exec("CREATE TABLE sessions(key TEXT PRIMARY KEY); CREATE TABLE files(agent TEXT, offset INTEGER, size INTEGER, mtime INTEGER, state TEXT)");
    migrate(old as never, before);
    // A ledger in use before the upgrade, written as the code before offers wrote it: these are its statements.
    const P = "C:\\work\\project";
    const body = (extra: object = {}) =>
      JSON.stringify({
        title: "T",
        objective: "O",
        acceptance: ["works"],
        assignee: null,
        dependencies: [],
        status: "open",
        blocker: null,
        evidence: [],
        project: P,
        ...extra,
      });
    for (const id of ["a", "b"])
      old.prepare("INSERT INTO work_tasks(id, schema, body, revision, created_at, updated_at) VALUES (?, 'task/2', ?, 1, 1, 1)").run(id, body());
    old
      .prepare("INSERT INTO work_project_settings(project, mode, acceptance, limits, updated_at) VALUES (?, 'ask', 'owner', '{\"claimsPerSession\":5}', 1)")
      .run(P);
    old.prepare("INSERT INTO work_policy_decisions(id, project, old_mode, new_mode, at) VALUES ('dec-1', ?, 'off', 'ask', 1)").run(P);
    old.prepare("INSERT INTO work_roles(id, schema, label, actions, exclusive) VALUES ('leader', 'role/1', 'Leader', '[\"offer\"]', 1)").run();
    old
      .prepare(
        `INSERT INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at)
         VALUES ('des-1', ?, 'claude:lead', 'claude', 'leader', 'Leader', 'role/1', '["offer"]', 1, 'live', 1)`,
      )
      .run(P);
    old
      .prepare(
        `INSERT INTO work_claims(id, task, project, session, integration, principal, trust, basis, card, state, progress, blocker, notes, acquired_at, renewed_at)
         VALUES ('c1', 'a', ?, 'claude:one', 'claude', ?, 'corroborated', 'owner-approved', NULL, 'active', 'blocked', 'Needs a decision.', 1, 1, 1)`,
      )
      .run(P, JSON.stringify({ kind: "agent-session", agent: "claude", sessionId: "one", workspace: "ws-one", evidence: [], trust: "corroborated" }));
    old
      .prepare(
        "INSERT INTO work_claim_notes(claim, seq, at, text, progress, blocker, report) VALUES ('c1', 1, 1, 'Stuck.', 'blocked', 'Needs a decision.', NULL)",
      )
      .run();
    old
      .prepare(
        `INSERT INTO work_claim_requests(id, task, project, revision, terms, session, integration, principal, trust, state, created_at, expires_at)
         VALUES ('q1', 'b', ?, 1, '{}', 'claude:two', 'claude', ?, 'routing', 'pending', 1, 9999999999999)`,
      )
      .run(P, JSON.stringify({ kind: "agent-session", agent: "claude", sessionId: "two", workspace: "ws-two", evidence: [], trust: "routing" }));
    old.prepare("INSERT INTO work_events(at, action, outcome, actor, task, claim) VALUES (1, 'claim', 'active', '{\"kind\":\"owner\"}', 'a', 'c1')").run();
    const dump = (db: DatabaseSync, table: string, columns: string) =>
      db
        .prepare(`SELECT ${columns} FROM ${table} ORDER BY 1`)
        .all()
        .map((r) => ({ ...r }));
    const kept: Array<[string, string]> = [
      [
        "work_claims",
        "id, task, project, session, integration, principal, trust, basis, card, state, progress, blocker, reason, release_reason, notes, acquired_at, renewed_at, ended_at, decision",
      ],
      [
        "work_claim_requests",
        "id, task, project, revision, terms, session, integration, principal, trust, state, reason, claim, created_at, expires_at, decided_at",
      ],
      ["work_claim_notes", "claim, seq, at, text, progress, blocker, report"],
      ["work_project_settings", "project, mode, acceptance, limits, updated_at"],
      ["work_policy_decisions", "id, project, old_mode, new_mode, at"],
      ["work_designations", "id, project, session, integration, role, label, schema, actions, exclusive, state, reason, decision, created_at, ended_at"],
      ["work_events", "seq, at, action, outcome, reason, actor, request, task, revision, claim, card, proposal, decision, designation"],
    ];
    const was = kept.map(([table, columns]) => dump(old, table, columns));
    old.close();

    const db = openDb(file);
    try {
      assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version >= OFFERS.version, true);
      for (const [i, [table, columns]] of kept.entries()) assert.deepEqual(dump(db as never, table, columns), was[i], table);
      // What the upgrade added reads as nothing was offered, blocked on a task, or changed.
      assert.deepEqual({ ...db.prepare("SELECT offer, blocked_on FROM work_claims WHERE id = 'c1'").get() }, { offer: null, blocked_on: null });
      assert.deepEqual({ ...db.prepare("SELECT offer FROM work_claim_requests WHERE id = 'q1'").get() }, { offer: null });
      assert.deepEqual({ ...db.prepare("SELECT offers FROM work_project_settings").get() }, { offers: "owner" });
      assert.deepEqual({ ...db.prepare("SELECT changes FROM work_policy_decisions").get() }, { changes: null });
      // The engine on the upgraded ledger: the old records read as before, and offers work.
      const ws = new WorkingState(db);
      let now = 2_000_000;
      const access = new AgentAccess(db);
      const claims = new WorkClaims(db, ws, {
        access,
        projectOf: (workspace) => (workspace === P || workspace?.startsWith("ws-") ? P : null),
        sessionNow: async (p) => ({ workspace: `ws-${p.sessionId}` }),
        clock: () => now,
      });
      const board = claims.board();
      const a = board.tasks.find((t) => t.id === "a")!;
      assert.deepEqual(
        [a.claim?.id, a.claim?.blocker, a.claim?.blockedOn, a.claim?.offer, a.notes[0].blockedOn, a.offers.length],
        ["c1", "Needs a decision.", null, null, null, 0],
      );
      assert.deepEqual(
        [board.projects[0].offers, board.projects[0].limits.claimsPerSession, board.projects[0].limits.pendingOffersPerLeader],
        ["owner", 5, 10],
      );
      // The request from before the upgrade meets an offer made after it: reserved for another session, it closes as stale.
      const o = await claims.offer("b", 1, "claude:three");
      assert.deepEqual(await claims.decideRequest("q1", true), { state: "stale", reason: "reserved" });
      const one: AgentCaller = {
        principal: { kind: "agent-session", agent: "claude", sessionId: "three", workspace: "ws-three", evidence: [], trust: "corroborated" },
        integration: "claude",
        request: "up-1",
      };
      const asked = claimed(await claims.claimTask(one, { task: "b", offer: o.offer }));
      assert.equal((await claims.decideRequest(asked.request!, true)).state, "approved");
      // The triggers the upgrade replaced still do what they did: a revocation ends claims and designations, and now offers.
      now += 1;
      access.revoke({ kind: "integration", integration: "claude" }, null, now);
      assert.deepEqual(
        db
          .prepare("SELECT state FROM work_claims ORDER BY id")
          .all()
          .map((r) => (r as { state: string }).state),
        ["revoked", "revoked"],
      );
      assert.deepEqual({ ...db.prepare("SELECT state, reason FROM work_designations WHERE id = 'des-1'").get() }, { state: "ended", reason: "revoked" });
      assert.deepEqual(migrate(db), [], "applied once");
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the owner's route ----

test("the workbench route: the owner offers, withdraws and decides a held offer through it; a refusal is a 409 with its message, and an unknown action a 400", async (t) => {
  const s = setup();
  const port = await freePort();
  const server = startServer({
    db: s.db,
    engine: new Engine(s.db, []),
    requests: new Requests(),
    webDir: join(tmpdir(), "ac-offers-no-web"),
    dataDir: tempDir(t, "ac-offers-http-"),
    port,
    integrations: new Integrations(),
    workingState: s.ws,
    workClaims: s.claims,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await new Promise((ok) => server.once("listening", ok));
  const base = `http://127.0.0.1:${port}`;
  const post = async (path: string, body: unknown, init: RequestInit = wb()) => {
    const res = await fetch(`${base}/api/v1/working-state/${path}`, {
      ...init,
      method: "POST",
      headers: { ...(init.headers as Record<string, string>), "content-type": "application/json", origin: base },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { ok?: boolean; error?: string; result?: Record<string, unknown> } };
  };
  try {
    s.ws.create([task(s, "a"), task(s, "b")]);
    // Who may offer is set with the project's other settings.
    const set = await post("projects", { project: s.P, mode: "allow", offers: "designated" });
    assert.deepEqual([set.status, set.body.result?.offers], [200, "designated"]);
    const offered = await post("offers", { action: "offer", task: "a", revision: 1, session: "claude:one" });
    assert.deepEqual([offered.status, offered.body.result?.state], [200, "pending"]);
    const id = offered.body.result?.offer as string;
    const again = await post("offers", { action: "offer", task: "a", revision: 1, session: "claude:two" });
    assert.deepEqual([again.status, again.body.error], [409, "This task already has a pending offer. Withdraw it before you make another."]);
    assert.equal((await post("offers", { action: "offer", task: "a", revision: 7, session: "claude:two" })).status, 409);
    assert.equal((await post("offers", { action: "invent", offer: id })).status, 400);
    // The board the page reads carries the offer and the reservation.
    const board = (await (await fetch(`${base}/api/v1/working-state/board`, wb())).json()) as {
      tasks: Array<{ id: string; reservedFor: string | null; offers: OfferView[] }>;
    };
    const a = board.tasks.find((t) => t.id === "a")!;
    assert.deepEqual([a.reservedFor, a.offers.map((o) => o.id)], ["claude:one", [id]]);
    const withdrawn = await post("offers", { action: "withdraw", offer: id });
    assert.deepEqual([withdrawn.status, withdrawn.body.result?.state], [200, "withdrawn"]);
    // A held offer a leader made: the owner approves or declines it here.
    const d = (await s.claims.designate(s.P, "claude:lead", "leader")).designation;
    const held = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "b", revision: 1, to: "claude:one" }));
    assert.equal(held.state, "held");
    const approved = await post("offers", { action: "approve", offer: held.offer });
    assert.deepEqual([approved.status, approved.body.result?.state], [200, "pending"]);
    const late = await post("offers", { action: "decline", offer: held.offer });
    assert.deepEqual([late.status, late.body.result?.reason], [200, "offer-pending"]);
    assert.equal((await post("offers", { action: "approve", offer: "nope" })).status, 409);
    // Without the app's session the route answers nothing, as every owner route does.
    assert.equal((await post("offers", { action: "withdraw", offer: held.offer }, {})).status, 401);
    assert.equal(s.offer(held.offer).state, "pending");
    // The task's history carries the offer's events with their link.
    const events = (await (await fetch(`${base}/api/v1/working-state/events?task=b`, wb())).json()) as {
      events: Array<{ action: string; offer: string | null }>;
    };
    assert.deepEqual(
      events.events.filter((e) => e.offer === held.offer).map((e) => e.action),
      ["offer-decline", "offer-approve", "offer"],
    );
  } finally {
    await new Promise((ok) => server.close(ok));
    s.done();
  }
});

// ---- from the independent review of this milestone ----

const refusal = (code: string) => (e: unknown) => e instanceof ClaimError && e.code === code;

test("an owner's offer that is refused still leaves the old reservation ended, with its bound request closed once", async () => {
  for (const cause of ["session-ineligible", "stale-revision"]) {
    const s = setup();
    try {
      s.claims.setSettings(s.P, { mode: "ask" });
      s.ws.create([task(s, "a")]);
      const first = await s.claims.offer("a", 1, "claude:one");
      const asked = claimed(await s.claims.claimTask(s.caller("one"), { task: "a", offer: first.offer }));
      assert.equal(asked.offer, first.offer);
      const card = () => ({ ...(s.db.prepare("SELECT state, reason FROM work_claim_requests WHERE id = ?").get(asked.request!) as object) });
      assert.deepEqual(card(), { state: "pending", reason: null });
      // The session the task is reserved for is gone. So is the one the owner now names, or the revision is stale:
      // the new offer is refused either way.
      s.listing.set("one", "gone");
      if (cause === "session-ineligible") s.listing.set("two", "gone");
      await assert.rejects(s.claims.offer("a", cause === "stale-revision" ? 7 : 1, "claude:two"), refusal(cause));
      // The refusal undid only the new offer. The old reservation ended when what was due was settled, and stays ended.
      assert.deepEqual([s.offer(first.offer).state, s.offer(first.offer).reason], ["ended", "ineligible"]);
      assert.deepEqual(card(), { state: "stale", reason: "offer-ended" });
      assert.equal(s.onBoard("a").reservedFor, null);
      assert.equal(s.count("SELECT count(*) AS n FROM work_offers"), 1);
      const ends = () => s.events(first.offer).filter((e) => e.startsWith("offer-end/"));
      assert.deepEqual(ends(), ["offer-end/ended/ineligible/engine"]);
      // The same refused call again finds nothing left to end.
      await assert.rejects(s.claims.offer("a", cause === "stale-revision" ? 7 : 1, "claude:two"), refusal(cause));
      assert.deepEqual(ends(), ["offer-end/ended/ineligible/engine"]);
      assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE card = ? AND action = 'claim-request-close'", asked.request!), 1);
    } finally {
      s.done();
    }
  }
});

test("the owner's decision on a held offer that can't be made now still leaves an old reservation ended", async () => {
  const s = setup();
  try {
    const d = await s.led();
    s.ws.create([task(s, "a")]);
    const held = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "a", revision: 1, to: "claude:two" }));
    assert.equal(held.state, "held");
    const reserving = await s.claims.offer("a", 1, "claude:one");
    // The reserved session is gone, and the leader's listing can't be read now: letting the held offer through must wait.
    s.listing.set("one", "gone");
    s.listing.set("lead", "unknown");
    await assert.rejects(s.claims.decideOffer(held.offer, true), (e: unknown) => e instanceof ClaimError);
    assert.deepEqual([s.offer(reserving.offer).state, s.offer(reserving.offer).reason], ["ended", "ineligible"]);
    assert.equal(s.offer(held.offer).state, "held");
    // Once it can be read, the held offer goes through and reserves the task.
    s.listing.delete("lead");
    assert.deepEqual(await s.claims.decideOffer(held.offer, true), { state: "pending" });
    assert.equal(s.onBoard("a").reservedFor, "claude:two");
  } finally {
    s.done();
  }
});

test("an offer's id is never reused, after its task is deleted too", async () => {
  const s = setup();
  try {
    s.claims.setSettings(s.P, { mode: "allow" });
    s.ws.create([task(s, "a")]);
    const o = await s.claims.offer("a", 1, "claude:one");
    const saved = s.offer(o.offer) as unknown as Record<string, string | number | null>;
    s.db.prepare("DELETE FROM work_tasks WHERE id = 'a'").run();
    assert.equal(s.count("SELECT count(*) AS n FROM work_offers"), 0);
    assert.equal(s.count("SELECT count(*) AS n FROM work_offer_ids WHERE id = ?", o.offer), 1);
    // The same task again, and the saved row put back under its old id: a call naming that id would decline the new offer.
    s.ws.create([task(s, "a")]);
    const columns = Object.keys(saved);
    assert.throws(
      () => s.db.prepare(`INSERT INTO work_offers(${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`).run(...columns.map((c) => saved[c])),
      /An offer id is never reused/,
    );
    refusedAs(s.claims.release(s.caller("one"), { offer: o.offer }), "no-offer");
    const again = await s.claims.offer("a", 1, "claude:one");
    assert.notEqual(again.offer, o.offer);
    assert.throws(() => s.db.prepare("DELETE FROM work_offer_ids WHERE id = ?").run(o.offer), /once used, is kept/);
    assert.throws(() => s.db.prepare("UPDATE work_offer_ids SET id = 'other' WHERE id = ?").run(o.offer), /once used, is kept/);
    assert.throws(() => s.db.prepare("INSERT INTO work_offer_ids(id) VALUES (?)").run(o.offer), /never reused/);
  } finally {
    s.done();
  }
});

test("revoking the offered session ends its offer first: the request bound to the offer closes with it, on the offer's record, and its other request closes as revoked", async () => {
  const s = setup();
  try {
    s.claims.setSettings(s.P, { mode: "ask" });
    s.ws.create([task(s, "a"), task(s, "b")]);
    const o = await s.claims.offer("a", 1, "claude:one");
    const bound = claimed(await s.claims.claimTask(s.caller("one"), { task: "a", offer: o.offer })).request!;
    const unbound = claimed(await s.claims.claimTask(s.caller("one"), { task: "b" })).request!;
    s.tick(1000);
    s.access.revoke({ kind: "session", agent: "claude", sessionId: "one" }, null, s.now());
    const card = (id: string) => ({ ...(s.db.prepare("SELECT state, reason, decided_at FROM work_claim_requests WHERE id = ?").get(id) as object) });
    assert.deepEqual([s.offer(o.offer).state, s.offer(o.offer).reason, s.offer(o.offer).ended_at], ["ended", "revoked", s.now()]);
    assert.deepEqual(card(bound), { state: "stale", reason: "offer-ended", decided_at: s.now() });
    assert.deepEqual(card(unbound), { state: "stale", reason: "access-revoked", decided_at: s.now() });
    // The bound request's close is on the offer's record, as the owner's act, once.
    assert.deepEqual(s.events(o.offer).slice(-2), ["claim-request-close/stale/offer-ended/owner", "offer-end/ended/revoked/owner"]);
    const closes = (id: string) =>
      (
        s.db.prepare("SELECT reason, offer FROM work_events WHERE card = ? AND action = 'claim-request-close'").all(id) as Array<{
          reason: string;
          offer: string | null;
        }>
      ).map((e) => `${e.reason}/${e.offer ?? ""}`);
    assert.deepEqual(closes(bound), [`offer-ended/${o.offer}`]);
    assert.deepEqual(closes(unbound), ["access-revoked/"]);
  } finally {
    s.done();
  }
});

test("storage keeps a project's setting while a task in it is offered, and one statement that turns it Off and returns offers to the owner ends them as project-off, once", async () => {
  const s = setup();
  try {
    // No designation here: only the offer holds the setting.
    s.claims.setSettings(s.Q, { mode: "ask" });
    s.ws.create([task(s, "q", { project: s.Q })]);
    s.listing.set("far", { workspace: s.folder("far", s.Q) });
    const o = await s.claims.offer("q", 1, "claude:far");
    assert.throws(() => s.db.prepare("DELETE FROM work_project_settings WHERE project = ?").run(s.Q), /kept while a task in it is offered/);
    assert.equal(s.claims.settings(s.Q).mode, "ask");
    assert.equal(s.offer(o.offer).state, "pending");
    s.claims.withdrawOffer(o.offer);
    s.db.prepare("DELETE FROM work_project_settings WHERE project = ?").run(s.Q);
    assert.equal(s.claims.settings(s.Q).mode, "off");

    const d = await s.led(["one"]);
    s.ws.create([task(s, "a"), task(s, "b")]);
    const mine = await s.claims.offer("a", 1, "claude:two");
    const theirs = made(await s.claims.assignTask(s.caller("lead"), { designation: d, task: "b", revision: 1, to: "claude:one" }));
    assert.equal(theirs.state, "pending");
    s.tick(1000);
    s.db.prepare("UPDATE work_project_settings SET mode = 'off', offers = 'owner', updated_at = ? WHERE project = ?").run(s.now(), s.P);
    for (const id of [mine.offer, theirs.offer]) {
      assert.deepEqual([s.offer(id).state, s.offer(id).reason], ["ended", "project-off"], id);
      assert.deepEqual(
        s.events(id).filter((e) => e.startsWith("offer-end/")),
        ["offer-end/ended/project-off/owner"],
      );
    }
    // Returning offers to the owner while the project stays on still ends a designated session's offers for that reason.
    s.claims.setSettings(s.Q, { mode: "allow", offers: "designated" });
    const dq = await s.led(["far"], s.Q, "qlead");
    s.ws.create([task(s, "q2", { project: s.Q })]);
    const leaders = made(await s.claims.assignTask(s.caller("qlead", { project: s.Q }), { designation: dq, task: "q2", revision: 1, to: "claude:far" }));
    s.db.prepare("UPDATE work_project_settings SET offers = 'owner', updated_at = ? WHERE project = ?").run(s.now(), s.Q);
    assert.deepEqual([s.offer(leaders.offer).state, s.offer(leaders.offer).reason], ["ended", "owner-only"]);
  } finally {
    s.done();
  }
});
