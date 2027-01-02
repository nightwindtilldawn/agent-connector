// Shared Working State, increment 3, milestone 1 (docs/working-state-teams.md §1 to §3): designations. The owner
// grants one session, in one project, a fixed set of working-state actions. The engine decides from the actions a
// designation stored and the trust each action needs, never from a role's name or an agent's. A designation belongs
// to its session and never transfers, ends for good, and changes nothing that increment 2 checks.
import "./empty-homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DesignationView } from "../src/api-types.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { MIGRATIONS, migrate } from "../src/migrations.ts";
import { type AgentCaller, ClaimError, type ListedSession, type SessionNow, UNLINKED_RETENTION_MS, WorkClaims } from "../src/working-claims.ts";
import { workingStateTools } from "../src/working-claims-tools.ts";
import { actionTrust, exclusivityConflict, grantedActions, ROLE_SCHEMA, roleTemplate, roleTemplates } from "../src/working-roles.ts";
import { type TaskInput, WorkingState } from "../src/working-state.ts";
import { freshLedger } from "./ledger.ts";
import { tempDir } from "./temp-dir.ts";
import { serveWorkbench, wb } from "./workbench-client.ts";

const P = "C:\\work\\project";
const OTHER = "C:\\work\\other";
/** This milestone's migration. The number is provisional: this is the one place to change it. */
const DESIGNATIONS_MIGRATION = 20;
/** The designated-write check, called the way a write will call it: inside a write transaction. It changes nothing. */
const grantFor = (s: { db: { exec(sql: string): void }; claims: WorkClaims }, ...args: Parameters<WorkClaims["checkDesignation"]>) => {
  s.db.exec("BEGIN IMMEDIATE");
  try {
    return s.claims.checkDesignation(...args);
  } finally {
    s.db.exec("ROLLBACK");
  }
};

/** What a session's integration reports now: its folder, that it isn't listed, or that it can't be told. */
type Listing = "gone" | "unknown" | { workspace: string | null };

function setup(options: { sessionNow?: boolean; sessionsListed?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ac-roles-"));
  const db = freshLedger(join(dir, "ledger.db"));
  const ws = new WorkingState(db);
  let now = 1_000_000;
  const access = new AgentAccess(db);
  /** Folder to project, as the engine places it. A session's folder is "ws-<session id>" unless a test says otherwise. */
  const placement = new Map<string, string | null>();
  /** By session id. A session missing here is listed, in its own folder. */
  const listing = new Map<string, Listing>();
  let changes = 0;
  const sessionNow = async (p: AgentSessionPrincipal): Promise<SessionNow> => {
    const reported = listing.get(p.sessionId);
    if (reported === "gone") return null;
    if (reported === "unknown") return { unavailable: true };
    return reported ?? { workspace: `ws-${p.sessionId}` };
  };
  /** What the integrations list now, for the owner's picker. */
  const listed: ListedSession[] = [];
  const claims = new WorkClaims(db, ws, {
    access,
    projectOf: (workspace) => (workspace ? (placement.get(workspace) ?? null) : null),
    sessionNow: options.sessionNow === false ? undefined : sessionNow,
    sessionsListed: options.sessionsListed === false ? undefined : async () => listed,
    onChange: () => {
      changes++;
    },
    clock: () => now,
  });
  const placed = (workspace: string) => {
    if (!placement.has(workspace)) placement.set(workspace, P);
  };
  let requests = 0;
  const caller = (
    session: string,
    {
      trust = "corroborated" as TrustLevel,
      workspace = `ws-${session}`,
      agent = "claude",
      request,
    }: { trust?: TrustLevel; workspace?: string; agent?: string; request?: string } = {},
  ): AgentCaller => {
    placed(workspace);
    const principal: AgentSessionPrincipal = { kind: "agent-session", agent, sessionId: session, workspace, evidence: [], trust };
    return { principal, integration: agent, request: request ?? `r${++requests}` };
  };
  /** The owner designates a session ("one" is claude:one; "codex:x" names another agent's) with a role. Returns the new id. */
  const designate = async (session: string, role: string, project = P) => {
    const key = session.includes(":") ? session : `claude:${session}`;
    placed(`ws-${key.slice(key.indexOf(":") + 1)}`);
    return (await claims.designate(project, key, role)).designation;
  };
  const count = (sql: string, ...args: Array<string | number>) => Number((db.prepare(sql).get(...args) as { n: number }).n);
  const row = (id: string) => ({ ...(db.prepare("SELECT * FROM work_designations WHERE id = ?").get(id) as Record<string, unknown>) });
  /** A designation's events, oldest first, as "action/outcome/reason/actor kind". */
  const events = (id: string) =>
    (
      db.prepare("SELECT action, outcome, reason, actor FROM work_events WHERE designation = ? ORDER BY seq").all(id) as Array<{
        action: string;
        outcome: string;
        reason: string | null;
        actor: string;
      }>
    ).map((e) => `${e.action}/${e.outcome}/${e.reason ?? ""}/${JSON.parse(e.actor).kind}`);
  return {
    db,
    ws,
    claims,
    access,
    placement,
    listing,
    listed,
    caller,
    designate,
    count,
    row,
    events,
    changes: () => changes,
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

interface Refusal {
  code: string;
  message: string;
}
const asRefusal = (error: unknown): Refusal => {
  if (!(error instanceof ClaimError)) throw error;
  return { code: error.code, message: error.message };
};
/** The refusal a decision threw, or null when it passed. Anything but a refusal is rethrown. */
const refusal = (run: () => unknown): Refusal | null => {
  try {
    run();
    return null;
  } catch (error) {
    return asRefusal(error);
  }
};
const refused = (run: Promise<unknown>): Promise<Refusal | null> => run.then(() => null, asRefusal);
const codeOf = (r: Refusal | null) => r?.code ?? null;

// ---- the registries ----

test("a role grant decodes the stored action list only under its known schema", () => {
  const recorded = { schema: ROLE_SCHEMA, actions: '["offer","propose"]' };
  assert.deepEqual(grantedActions(recorded), ["offer", "propose"]);
  assert.equal(grantedActions({ ...recorded, schema: "role/future" }), null);
  for (const actions of ['["offer"', '"offer"', "[1]", '["offer",""]', "null"]) {
    assert.equal(grantedActions({ ...recorded, actions }), null, actions);
  }
});

test("the registries: role templates are role/1 data, an action names the trust it needs, and callers get copies", () => {
  const roles = roleTemplates();
  assert.deepEqual(
    roles.map((r) => [r.schema, r.id, r.actions, r.exclusive]),
    [
      ["role/1", "leader", ["offer"], true],
      ["role/1", "leader-2", ["offer", "oversee", "propose"], true],
      ["role/1", "reviewer", ["review"], false],
      // The project coordinator (docs/team-coordinator.md): one action, which only a read uses.
      ["role/1", "coordinator", ["coordinate"], true],
      // The coordinator that can be given authority (ADR 0012). A new id, so a designation of the reading role is
      // never widened by an upgrade: the owner appoints this one anew.
      ["role/1", "coordinator-2", ["coordinate", "direct"], true],
      // The arbiter of a dispute about a review (docs/team-review-rounds.md): one action, and any number of holders.
      ["role/1", "arbiter", ["arbitrate"], false],
    ],
  );
  assert.equal(ROLE_SCHEMA, "role/1");
  for (const role of roles) {
    assert.ok(role.label && role.summary, role.id);
    // Every action a template grants is one the engine defines.
    for (const action of role.actions) assert.notEqual(actionTrust(action), null, `${role.id}: ${action}`);
  }
  assert.deepEqual(
    [
      actionTrust("offer"),
      actionTrust("review"),
      actionTrust("oversee"),
      actionTrust("propose"),
      actionTrust("coordinate"),
      actionTrust("direct"),
      actionTrust("approve"),
    ],
    ["corroborated", "routing", "corroborated", "routing", "corroborated", "corroborated", null],
  );
  assert.equal(roleTemplate("leader")?.label, "Leader");
  for (const unknown of ["Leader", "owner", "", null, undefined, 7, { id: "leader" }]) assert.equal(roleTemplate(unknown), null);
  // A caller can't change the registry through what it was handed.
  roles[0].actions.push("review");
  roles[0].exclusive = false;
  roleTemplate("leader")?.actions.push("review");
  assert.deepEqual([roleTemplate("leader")?.actions, roleTemplate("leader")?.exclusive], [["offer"], true]);
});

test("whether an action has one holder is the action's: roles that grant the same action agree on it, in the registry as anywhere", () => {
  assert.equal(exclusivityConflict(roleTemplates()), null);
  const role = (id: string, actions: string[], exclusive: boolean) => ({ id, actions, exclusive });
  assert.equal(exclusivityConflict([]), null);
  // Any number of roles may grant an action, exclusive or not, as long as they agree.
  assert.equal(exclusivityConflict([role("a", ["offer"], true), role("b", ["offer"], true), role("c", ["review"], false), role("d", ["review"], false)]), null);
  assert.equal(exclusivityConflict([role("a", ["offer", "plan"], true), role("b", ["plan"], true), role("c", [], false)]), null);
  // A second role that grants an exclusive action without the limit, in either order,
  assert.match(exclusivityConflict([role("a", ["offer"], true), role("b", ["offer"], false)]) ?? "", /"a" and "b" both grant "offer"/);
  assert.match(exclusivityConflict([role("b", ["offer"], false), role("a", ["offer"], true)]) ?? "", /"b" and "a" both grant "offer"/);
  // and a role that mixes an exclusive action with one many may hold, whichever flag it carries.
  for (const exclusive of [true, false])
    assert.notEqual(exclusivityConflict([role("a", ["offer"], true), role("c", ["review"], false), role("mixed", ["offer", "review"], exclusive)]), null);
});

test("no source file but the role registry names a role: the engine and the page decide from stored data", () => {
  const ids = roleTemplates().map((r) => r.id);
  const quoted = new RegExp(`["'\`](${ids.join("|")})["'\`]`);
  const sources = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return sources(path);
      return /\.(ts|tsx|mjs)$/.test(entry.name) ? [path] : [];
    });
  const root = join(import.meta.dirname, "..");
  const registry = join(root, "src", "working-roles.ts");
  const naming = [...sources(join(root, "src")), ...sources(join(root, "web", "src"))].filter(
    (file) => file !== registry && quoted.test(readFileSync(file, "utf8")),
  );
  assert.deepEqual(naming, []);
  assert.ok(quoted.test(readFileSync(registry, "utf8")));
});

// ---- the owner's decisions ----

test("the owner designates a session with a role: the grant copies the template and is the owner's event; a second of the same is refused", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    const before = s.changes();
    const id = await s.designate("one", "leader");
    assert.deepEqual(s.row(id), {
      id,
      project: P,
      session: "claude:one",
      integration: "claude",
      role: "leader",
      label: "Leader",
      schema: "role/1",
      actions: '["offer"]',
      exclusive: 1,
      state: "live",
      reason: null,
      decision: null,
      created_at: s.now(),
      ended_at: null,
      scope: "",
      scope_identity: null,
      seen_at: null,
      seen_trust: null,
    });
    assert.deepEqual(s.events(id), ["designate/live//owner"]);
    const audit = s.db.prepare("SELECT actor, action, outcome FROM audit_log WHERE subject = ?").all(id) as Array<Record<string, unknown>>;
    assert.deepEqual(
      audit.map((a) => ({ ...a })),
      [{ actor: '{"kind":"user"}', action: "work-designate", outcome: "live" }],
    );
    assert.ok(s.changes() > before);
    // The same session, project and role again is refused, not duplicated.
    assert.equal(codeOf(await refused(s.designate("one", "leader"))), "designated");
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations"), 1);
    // Another role for the same session is its own grant, with its own id.
    const second = await s.designate("one", "reviewer");
    assert.notEqual(second, id);
    assert.deepEqual([s.row(second).actions, s.row(second).exclusive], ['["review"]', 0]);
    // The owner's request must name a project, a session and a role that exist.
    for (const [project, session, role] of [
      [P, "claude:two", "owner"],
      [P, "claude:two", null],
      [P, "two", "reviewer"],
      [P, "claude:two:three", "reviewer"],
      [P, 7, "reviewer"],
      ["", "claude:two", "reviewer"],
      [null, "claude:two", "reviewer"],
      ["x".repeat(501), "claude:two", "reviewer"],
    ])
      assert.equal(codeOf(await refused(s.claims.designate(project, session, role))), "invalid", JSON.stringify([project, session, role]));
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations"), 2);
  } finally {
    s.done();
  }
});

test("designating needs a project that isn't Off and a session listed, not revoked and placed there now; 'can't be told' is said plainly", async () => {
  const s = setup();
  try {
    // Off is the default, for a project the owner never set and for one set back to Off.
    assert.equal(codeOf(await refused(s.designate("one", "reviewer"))), "project-off");
    s.claims.setSettings(P, { mode: "ask" });
    s.claims.setSettings(OTHER, { mode: "allow" });
    s.listing.set("gone", "gone");
    assert.equal(codeOf(await refused(s.designate("gone", "reviewer"))), "session-ineligible");
    // A check that couldn't be made is not a verdict on the session: nothing is designated, and the owner is told why.
    s.listing.set("maybe", "unknown");
    const unknown = await refused(s.designate("maybe", "reviewer"));
    assert.equal(unknown?.code, "session-unknown");
    assert.match(unknown?.message ?? "", /couldn't check that session now/);
    assert.notEqual(unknown?.message, (await refused(s.designate("gone", "reviewer")))?.message);
    // A revoked session, or a session of a revoked integration.
    s.access.revoke({ kind: "session", agent: "claude", sessionId: "barred" }, null, s.now());
    assert.equal(codeOf(await refused(s.designate("barred", "reviewer"))), "access-revoked");
    s.access.revoke({ kind: "integration", integration: "codex" }, null, s.now());
    assert.equal(codeOf(await refused(s.designate("codex:x", "reviewer"))), "access-revoked");
    // Placed in another project, in none, or with no folder its integration reports.
    s.placement.set("ws-far", OTHER);
    assert.equal(codeOf(await refused(s.designate("far", "reviewer"))), "placement");
    s.placement.set("ws-nowhere", null);
    assert.equal(codeOf(await refused(s.designate("nowhere", "reviewer"))), "placement");
    s.listing.set("homeless", { workspace: null });
    assert.equal(codeOf(await refused(s.designate("homeless", "reviewer"))), "placement");
    // Its folder is read from its integration now, not from where it was.
    s.listing.set("moved", { workspace: "ws-far" });
    assert.equal(codeOf(await refused(s.designate("moved", "reviewer"))), "placement");
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations"), 0);
    assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE designation IS NOT NULL"), 0);
    // The project it is in is the one it can be designated in.
    const far = await s.designate("far", "reviewer", OTHER);
    assert.equal(s.row(far).project, OTHER);
  } finally {
    s.done();
  }
  // An engine with no way to ask an integration can't tell, so it designates nothing.
  const bare = setup({ sessionNow: false });
  try {
    bare.claims.setSettings(P, { mode: "ask" });
    assert.equal(codeOf(await refused(bare.designate("one", "reviewer"))), "session-unknown");
    assert.equal(bare.count("SELECT count(*) AS n FROM work_designations"), 0);
  } finally {
    bare.done();
  }
});

test("designating another leader ends the earlier one in the same transaction; reviewers are not exclusive", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    const first = await s.designate("one", "leader");
    s.tick(5);
    s.placement.set("ws-two", P);
    const result = await s.claims.designate(P, "claude:two", "leader");
    assert.deepEqual({ ...result }, { state: "live", designation: result.designation, replaced: [first] });
    const ended = s.row(first);
    assert.deepEqual([ended.state, ended.reason, ended.ended_at, ended.decision], ["ended", "replaced", s.now(), null]);
    assert.equal(s.row(result.designation).state, "live");
    assert.deepEqual(s.events(first), ["designate/live//owner", "designation-end/ended/replaced/owner"]);
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations WHERE project = ? AND exclusive = 1 AND state = 'live'", P), 1);
    // The replaced session holds nothing now, and its old id stays ended if it is designated again.
    assert.deepEqual(s.claims.view(s.caller("one")).designations, []);
    const reviewers = [await s.designate("one", "reviewer"), await s.designate("two", "reviewer"), await s.designate("three", "reviewer")];
    assert.deepEqual(
      reviewers.map((id) => s.row(id).state),
      ["live", "live", "live"],
    );
    // A leader in another project is another project's leader.
    s.claims.setSettings(OTHER, { mode: "ask" });
    s.placement.set("ws-far", OTHER);
    await s.designate("far", "leader", OTHER);
    assert.equal(s.row(result.designation).state, "live");
    // If the new designation can't be written, the earlier leader isn't ended either: one transaction.
    s.db.exec("CREATE TRIGGER test_refuse_new BEFORE INSERT ON work_designations BEGIN SELECT RAISE(ABORT, 'test: no new designation'); END");
    const eventsBefore = s.count("SELECT count(*) AS n FROM work_events");
    await assert.rejects(s.designate("three", "leader"), /test: no new designation/);
    s.db.exec("DROP TRIGGER test_refuse_new");
    assert.equal(s.row(result.designation).state, "live");
    assert.equal(s.count("SELECT count(*) AS n FROM work_events"), eventsBefore);
  } finally {
    s.done();
  }
});

test("the owner removes a designation; removing it again records only the attempt, and designating again is a new id", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    const id = await s.designate("one", "reviewer");
    s.tick(7);
    assert.deepEqual(s.claims.removeDesignation(id), { state: "ended" });
    const ended = s.row(id);
    assert.deepEqual([ended.state, ended.reason, ended.ended_at], ["ended", "removed", s.now()]);
    assert.deepEqual(s.claims.removeDesignation(id), { state: "ended", reason: "designation-ended" });
    assert.deepEqual(s.events(id), ["designate/live//owner", "designation-end/ended/removed/owner", "designation-remove/not-applied/designation-ended/owner"]);
    for (const unknown of ["nope", null, 7, undefined]) assert.equal(codeOf(refusal(() => s.claims.removeDesignation(unknown))), "unknown");
    const again = await s.designate("one", "reviewer");
    assert.notEqual(again, id);
    assert.deepEqual([s.row(id).state, s.row(again).state], ["ended", "live"]);
  } finally {
    s.done();
  }
});

test("the session's listing is read once, before the transaction: Off, a revocation, a moved project boundary or the same grant decided in between still refuse; a later change in the listing isn't seen", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    s.placement.set("ws-one", P);
    s.placement.set("ws-two", P);
    // Each designation below has asked the integration and not yet opened its transaction.
    const off = s.claims.designate(P, "claude:one", "leader");
    s.claims.setSettings(P, { mode: "off" });
    assert.equal(codeOf(await refused(off)), "project-off");
    s.claims.setSettings(P, { mode: "ask" });
    const revoked = s.claims.designate(P, "claude:one", "leader");
    s.access.revoke({ kind: "session", agent: "claude", sessionId: "one" }, null, s.now());
    assert.equal(codeOf(await refused(revoked)), "access-revoked");
    s.access.restore({ kind: "session", agent: "claude", sessionId: "one" });
    // The folder the integration reported is placed inside the transaction: the project boundary as it is then.
    const moved = s.claims.designate(P, "claude:one", "leader");
    s.placement.set("ws-one", OTHER);
    assert.equal(codeOf(await refused(moved)), "placement");
    s.placement.set("ws-one", P);
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations"), 0);
    // What the integration says of the session is not read again: a listing that changes after it was read (the
    // session gone, or reporting another folder) is not seen by this designation. An approval reads its requester the
    // same way (decideRequest).
    s.placement.set("ws-late", P);
    const late = s.claims.designate(P, "claude:late", "reviewer");
    s.listing.set("late", "gone");
    assert.equal(s.row((await late).designation).state, "live");
    // Two requests for the same grant: one is made, the other is refused.
    const same = await Promise.all([refused(s.claims.designate(P, "claude:one", "reviewer")), refused(s.claims.designate(P, "claude:one", "reviewer"))]);
    assert.deepEqual(same.map(codeOf), [null, "designated"]);
    // Two leaders requested together: the later replaces the earlier, and exactly one is live.
    const [a, b] = await Promise.all([s.claims.designate(P, "claude:one", "leader"), s.claims.designate(P, "claude:two", "leader")]);
    assert.deepEqual([s.row(a.designation).state, s.row(b.designation).state, b.replaced], ["ended", "live", [a.designation]]);
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations WHERE exclusive = 1 AND state = 'live'"), 1);
  } finally {
    s.done();
  }
});

test("the sessions offered for a role are the ones the engine places in the project now and hasn't revoked, wherever their folder is", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    const session = (agent: string, sessionId: string, workspace: string | null, title: string | null = sessionId) => ({ agent, sessionId, workspace, title });
    // Placement is the engine's, not the folder's spelling: a linked worktree elsewhere on disk is in the project,
    // and a folder under the project's root that is its own project is not.
    s.placement.set("C:\\work\\project", P);
    s.placement.set("D:\\worktrees\\project-feature", P);
    s.placement.set("C:\\work\\project\\vendor\\nested", OTHER);
    s.placement.set("C:\\work\\other", OTHER);
    s.placement.set("C:\\unregistered", null);
    s.listed.push(
      session("claude", "root", "C:\\work\\project", "Same title"),
      session("codex", "tree", "D:\\worktrees\\project-feature", "Same title"),
      session("claude", "nested", "C:\\work\\project\\vendor\\nested"),
      session("claude", "far", "C:\\work\\other"),
      session("claude", "loose", "C:\\unregistered"),
      session("claude", "homeless", null),
      session("claude", "untitled", "C:\\work\\project", null),
      session("claude", "barred", "C:\\work\\project"),
      session("grok", "any", "C:\\work\\project"),
      // Listed twice, and a key designate would not take: each is offered once, or not at all.
      session("claude", "root", "C:\\work\\project", "Same title"),
      session("claude", "has:colon", "C:\\work\\project"),
      session("bad agent", "x", "C:\\work\\project"),
    );
    s.access.revoke({ kind: "session", agent: "claude", sessionId: "barred" }, null, s.now());
    s.access.revoke({ kind: "integration", integration: "grok" }, null, s.now());
    assert.deepEqual(await s.claims.candidates(P), [
      { session: "claude:root", agent: "claude", title: "Same title" },
      { session: "codex:tree", agent: "codex", title: "Same title" },
      { session: "claude:untitled", agent: "claude", title: null },
    ]);
    assert.deepEqual(await s.claims.candidates(OTHER), [
      { session: "claude:nested", agent: "claude", title: "nested" },
      { session: "claude:far", agent: "claude", title: "far" },
    ]);
    assert.deepEqual(await s.claims.candidates("C:\\no-such-project"), []);
    // Read now, each time: a restored session is offered again, a moved one is offered where it is.
    s.access.restore({ kind: "session", agent: "claude", sessionId: "barred" });
    s.placement.set("D:\\worktrees\\project-feature", OTHER);
    assert.deepEqual(
      (await s.claims.candidates(P)).map((c) => c.session),
      ["claude:root", "claude:untitled", "claude:barred"],
    );
    // Every one offered is one designate accepts, with the listing as it is; one not offered is refused by it.
    for (const [id, workspace] of [
      ["root", "C:\\work\\project"],
      ["nested", "C:\\work\\project\\vendor\\nested"],
    ])
      s.listing.set(id, { workspace });
    assert.equal(s.row((await s.claims.designate(P, "claude:root", "reviewer")).designation).state, "live");
    assert.equal(codeOf(await refused(s.claims.designate(P, "claude:nested", "reviewer"))), "placement");
    // Holding a role doesn't take a session off the list: it can be given another.
    assert.ok((await s.claims.candidates(P)).some((c) => c.session === "claude:root"));
    for (const project of ["", " ", null, undefined, 7, "x".repeat(501)]) assert.equal(codeOf(await refused(s.claims.candidates(project))), "invalid");
    // It only lists: nothing was written by asking.
    assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE action NOT IN ('policy', 'designate')"), 0);
  } finally {
    s.done();
  }
  // The list is only an offer. An agent may have no listing at all, or list only its recent sessions, while it can
  // still say of any one session whether it is eligible: the owner names such a session, and designate decides.
  const partial = setup();
  try {
    partial.claims.setSettings(P, { mode: "ask" });
    partial.listed.push({ agent: "codex", sessionId: "recent", workspace: "ws-recent", title: "Recent" });
    partial.placement.set("ws-recent", P);
    partial.placement.set("ws-solo", P);
    partial.placement.set("ws-old", P);
    assert.deepEqual(
      (await partial.claims.candidates(P)).map((c) => c.session),
      ["codex:recent"],
    );
    // An agent whose source answers for one session and lists none, and a session older than its agent's listing.
    const solo = await partial.claims.designate(P, "grok:solo", "reviewer");
    const old = await partial.claims.designate(P, "codex:old", "leader");
    assert.deepEqual([partial.row(solo.designation).state, partial.row(old.designation).session], ["live", "codex:old"]);
    assert.deepEqual(
      (await partial.claims.candidates(P)).map((c) => c.session),
      ["codex:recent"],
    );
    // Named by hand, a session is checked exactly as one from the list: not placed here, placed nowhere, not listed
    // by its agent, not confirmable now, revoked, or not a session key at all.
    partial.placement.set("ws-elsewhere", OTHER);
    partial.placement.set("ws-nowhere", null);
    partial.listing.set("gone", "gone");
    partial.listing.set("maybe", "unknown");
    partial.access.revoke({ kind: "session", agent: "grok", sessionId: "barred" }, null, partial.now());
    partial.placement.set("ws-barred", P);
    const before = partial.count("SELECT count(*) AS n FROM work_designations");
    for (const [session, code] of [
      ["grok:elsewhere", "placement"],
      ["grok:nowhere", "placement"],
      ["grok:never-placed", "placement"],
      ["grok:gone", "session-ineligible"],
      ["grok:maybe", "session-unknown"],
      ["grok:barred", "access-revoked"],
      ["grok", "invalid"],
      ["grok:has:colon", "invalid"],
      ["grok:has space", "invalid"],
      [":solo", "invalid"],
    ])
      assert.equal(codeOf(await refused(partial.claims.designate(P, session, "reviewer"))), code, session);
    assert.equal(partial.count("SELECT count(*) AS n FROM work_designations"), before);
    // The keys designate takes and the keys the list offers are the same ones: a listed session it would call
    // invalid is not offered.
    partial.listed.push({ agent: "grok", sessionId: "has:colon", workspace: "ws-solo", title: null });
    assert.deepEqual(
      (await partial.claims.candidates(P)).map((c) => c.session),
      ["codex:recent"],
    );
  } finally {
    partial.done();
  }
  // An engine with no session listing offers none.
  const bare = setup({ sessionsListed: false });
  try {
    assert.deepEqual(await bare.claims.candidates(P), []);
  } finally {
    bare.done();
  }
});

// ---- what storage enforces ----

test("storage: ended is final, an id is never reused, a grant's identity never changes, and a live designation is never deleted", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    const live = await s.designate("one", "leader");
    const ended = await s.designate("two", "reviewer");
    s.claims.removeDesignation(ended);
    for (const change of ["state = 'live', reason = NULL, ended_at = NULL", "seen_at = 5", "reason = 'revoked'", "ended_at = 0", "decision = 'd'"])
      assert.throws(() => s.db.prepare(`UPDATE work_designations SET ${change} WHERE id = ?`).run(ended), /stays ended/, change);
    for (const change of [
      "id = 'other'",
      "project = 'C:\\elsewhere'",
      "session = 'claude:two'",
      "integration = 'codex'",
      "role = 'reviewer'",
      "label = 'Boss'",
      "schema = 'role/2'",
      `actions = '["offer","review"]'`,
      "exclusive = 0",
      "created_at = 0",
    ]) {
      assert.throws(() => s.db.prepare(`UPDATE work_designations SET ${change} WHERE id = ?`).run(live), /identity never changes/, change);
      assert.throws(() => s.db.prepare(`UPDATE OR REPLACE work_designations SET ${change} WHERE id = ?`).run(live), /identity never changes/, change);
    }
    const insert = (verb: string, id: string, session: string, state = "live") =>
      s.db
        .prepare(
          `${verb} INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, reason, created_at, ended_at)
           VALUES (?, ?, ?, 'claude', 'reviewer', 'Reviewer', 'role/1', '["review"]', 0, ?, ?, 0, ?)`,
        )
        .run(id, P, session, state, state === "live" ? null : "removed", state === "live" ? null : 1);
    for (const id of [live, ended])
      for (const verb of ["INSERT", "INSERT OR REPLACE", "REPLACE"]) assert.throws(() => insert(verb, id, "claude:fresh"), /never reused/, `${verb} ${id}`);
    // History can't be written in: a designation starts live, and ends with a reason and a time.
    assert.throws(() => insert("INSERT", "made-up", "claude:fresh", "ended"), /live when it is made/);
    assert.throws(() => s.db.prepare("UPDATE work_designations SET state = 'ended' WHERE id = ?").run(live), /CHECK constraint failed/);
    assert.throws(() => s.db.prepare("UPDATE work_designations SET decision = 'd' WHERE id = ?").run(live), /CHECK constraint failed/);
    assert.throws(() => insert("INSERT", "bad-state", "claude:fresh", "paused"), /live when it is made/);
    assert.throws(
      () =>
        s.db
          .prepare(
            "INSERT INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at) VALUES ('bad-actions', ?, 'claude:fresh', 'claude', 'x', 'X', 'role/1', 'offer', 0, 'live', 0)",
          )
          .run(P),
      /recorded role|malformed JSON|CHECK constraint failed/,
    );
    // A live designation can't be deleted, directly or by a write that would replace it.
    assert.throws(() => s.db.prepare("DELETE FROM work_designations WHERE id = ?").run(live), /kept while it is live/);
    const reviewer = await s.designate("three", "reviewer");
    assert.throws(() => insert("INSERT OR REPLACE", "usurper", "claude:three"), /kept while it is live/);
    assert.equal(s.row(reviewer).state, "live");
    assert.deepEqual([s.row(live).state, s.row(ended).state], ["live", "ended"]);
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations"), 3);
    // An ended designation that nothing refers to can be deleted, as housekeeping does after its retention. Its id
    // is still never used again: every id a designation had is kept, and that record can't be changed or removed.
    s.db.prepare("DELETE FROM work_designations WHERE id = ?").run(ended);
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations WHERE id = ?", ended), 0);
    for (const verb of ["INSERT", "INSERT OR REPLACE", "INSERT OR IGNORE", "REPLACE"])
      assert.throws(() => insert(verb, ended, "claude:fresh"), /never reused/, `${verb} after deletion`);
    assert.equal(s.count("SELECT count(*) AS n FROM work_designation_ids"), 3);
    assert.throws(() => s.db.prepare("DELETE FROM work_designation_ids WHERE id = ?").run(ended), /once used, is kept/);
    assert.throws(() => s.db.prepare("UPDATE work_designation_ids SET id = 'freed' WHERE id = ?").run(ended), /once used, is kept/);
    assert.throws(() => s.db.prepare("UPDATE OR REPLACE work_designation_ids SET id = ? WHERE id = ?").run(live, ended), /once used, is kept/);
    for (const verb of ["INSERT", "INSERT OR REPLACE", "REPLACE"])
      assert.throws(() => s.db.prepare(`${verb} INTO work_designation_ids(id) VALUES (?)`).run(ended), /never reused/, verb);
    // An id reserved before any designation used it can't be used by one either.
    s.db.prepare("INSERT INTO work_designation_ids(id) VALUES ('reserved')").run();
    assert.throws(() => insert("INSERT", "reserved", "claude:fresh"), /never reused/);
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations"), 2);
  } finally {
    s.done();
  }
});

/** A designation written past every check in the code, as another connection might write it. */
const rawDesignation = (
  s: ReturnType<typeof setup>,
  d: { id: string; session: string; role: string; label: string; schema?: string; actions: string; exclusive: number; project?: string },
) =>
  s.db
    .prepare(
      `INSERT INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'live', 0)`,
    )
    .run(d.id, d.project ?? P, d.session, d.session.slice(0, d.session.indexOf(":")), d.role, d.label, d.schema ?? "role/1", d.actions, d.exclusive);
const rawRole = (s: ReturnType<typeof setup>, id: string, label: string, actions: string, exclusive: number, schema = "role/1") =>
  s.db.prepare("INSERT INTO work_roles(id, schema, label, actions, exclusive) VALUES (?, ?, ?, ?, ?)").run(id, schema, label, actions, exclusive);

test("storage: a designation grants exactly what its recorded role does, so no write makes a second live leader by storing other flags or actions", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    s.claims.setSettings(OTHER, { mode: "ask" });
    // The engine recorded its templates when it started: the catalogue is the registry, to the letter.
    const catalogue = s.db.prepare("SELECT id, schema, label, actions, exclusive FROM work_roles ORDER BY id").all() as Array<Record<string, unknown>>;
    assert.deepEqual(
      catalogue.map((r) => ({ ...r })),
      roleTemplates()
        .map((t) => ({ id: t.id, schema: t.schema, label: t.label, actions: JSON.stringify(t.actions), exclusive: t.exclusive ? 1 : 0 }))
        .sort((a, b) => a.id.localeCompare(b.id)),
    );
    const first = await s.designate("one", "leader");
    const leader = { role: "leader", label: "Leader", actions: '["offer"]', exclusive: 1 };
    type Raw = Parameters<typeof rawDesignation>[1];
    /**
     * A write that doesn't copy its role's record is refused where the project has a leader (P) and where it has none
     * (OTHER): there, no other rule could be what refused it.
     */
    const notAsRecorded = (d: Omit<Raw, "id" | "session">, note: string) => {
      assert.throws(() => rawDesignation(s, { id: "x-other", session: "claude:two", ...d, project: OTHER }), /recorded role|NOT NULL/, note);
      assert.throws(() => rawDesignation(s, { id: "x-here", session: "claude:two", ...d }), /recorded role|one live holder|NOT NULL/, note);
    };
    // A second live leader, written exactly as the role is recorded: refused, because the action has its holder.
    assert.throws(() => rawDesignation(s, { id: "x1", session: "claude:two", ...leader }), /one live holder/);
    // The same with the exclusive flag left off: refused, because the flag is the role's, not the writer's.
    for (const exclusive of [0, "0", 0.0, null]) notAsRecorded({ ...leader, exclusive: exclusive as number }, JSON.stringify(exclusive));
    // With other actions, more or fewer, or the same ones written another way.
    for (const actions of ['["offer","review"]', '["review"]', "[]", '[ "offer" ]', '["offer"] ', '["offer","offer"]'])
      notAsRecorded({ ...leader, actions }, actions);
    // Under another label or schema, or a role the catalogue doesn't have, in any spelling.
    notAsRecorded({ ...leader, label: "Reviewer" }, "label");
    notAsRecorded({ ...leader, schema: "role/2" }, "schema");
    for (const role of ["Leader", "leader ", "captain", ""]) notAsRecorded({ ...leader, role, exclusive: 0 }, role);
    // A reviewer can't be written with the leader's action either.
    notAsRecorded({ role: "reviewer", label: "Reviewer", actions: '["offer"]', exclusive: 0 }, "reviewer");
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations WHERE state = 'live'"), 1);
    assert.equal(s.row(first).state, "live");
    // Written as recorded, in the project with no leader, it is accepted: the guard refuses only what differs.
    rawDesignation(s, { id: "x-ok", session: "claude:two", ...leader, project: OTHER });
    assert.equal(s.row("x-ok").exclusive, 1);
    // The same session and role twice: refused by the role's own index.
    await s.designate("four", "reviewer");
    assert.throws(
      () => rawDesignation(s, { id: "x9", session: "claude:four", role: "reviewer", label: "Reviewer", actions: '["review"]', exclusive: 0 }),
      /UNIQUE constraint failed/,
    );
  } finally {
    s.done();
  }
});

/** The sessions that would pass the designated-write check for `action` in `project` now, at the strongest identity. */
const holdersOf = (s: ReturnType<typeof setup>, action: string, project = P) => {
  const rows = s.db.prepare("SELECT id, session FROM work_designations WHERE project = ? ORDER BY session").all(project) as Array<{
    id: string;
    session: string;
  }>;
  const passing = rows.filter(({ id, session }) => {
    const [agent, sessionId] = [session.slice(0, session.indexOf(":")), session.slice(session.indexOf(":") + 1)];
    return refusal(() => grantFor(s, s.caller(sessionId, { agent, trust: "verified" }), project, id, action)) === null;
  });
  return [...new Set(passing.map((r) => r.session))];
};

test("an exclusive action has one holder in a project, whatever roles grant it: no other role id, recorded or designated, makes a second session that may offer", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "allow" });
    s.claims.setSettings(OTHER, { mode: "allow" });
    const first = await s.designate("one", "leader");
    assert.deepEqual(holdersOf(s, "offer"), ["claude:one"]);
    const offers = '["offer"]';
    // A role under another id that grants the same action without the limit can't be recorded,
    assert.throws(() => rawRole(s, "mate", "Mate", offers, 0), /agrees on whether it is exclusive/);
    // nor one that mixes it with an action many may hold, whichever flag it carries,
    for (const exclusive of [0, 1])
      assert.throws(() => rawRole(s, "both", "Both", '["offer","review"]', exclusive), /agrees on whether it is exclusive/, String(exclusive));
    assert.throws(() => rawRole(s, "both", "Both", '["review","offer"]', 0), /agrees on whether it is exclusive/);
    // nor a second exclusive reviewer while reviewing is open to many.
    assert.throws(() => rawRole(s, "chief-reviewer", "Chief reviewer", '["review"]', 1), /agrees on whether it is exclusive/);
    assert.equal(s.count("SELECT count(*) AS n FROM work_roles"), roleTemplates().length);
    // A role under another id that grants it with the limit can be recorded: a revised template, or one retired since.
    rawRole(s, "captain", "Captain", offers, 1);
    rawRole(s, "admiral", "Admiral", '["offer","plan"]', 1);
    const captain = { role: "captain", label: "Captain", actions: offers, exclusive: 1 };
    const admiral = { role: "admiral", label: "Admiral", actions: '["offer","plan"]', exclusive: 1 };
    // But no write gives a second session the action while the leader holds it, under either role,
    for (const session of ["claude:two", "codex:x", "claude:one"]) {
      assert.throws(() => rawDesignation(s, { id: "c-x", session, ...captain }), /one live holder/, session);
      assert.throws(() => rawDesignation(s, { id: "a-x", session, ...admiral }), /one live holder/, session);
      for (const verb of ["INSERT OR REPLACE", "INSERT OR IGNORE"])
        assert.throws(
          () =>
            s.db
              .prepare(
                `${verb} INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at)
                 VALUES ('c-y', ?, ?, 'claude', 'captain', 'Captain', 'role/1', '["offer"]', 1, 'live', 0)`,
              )
              .run(P, session),
          /one live holder/,
          `${verb} ${session}`,
        );
    }
    // nor with the flag spelled another way, or left off.
    for (const exclusive of ["1", 1.0, 0, "0"])
      assert.throws(
        () => rawDesignation(s, { id: "c-z", session: "claude:two", ...captain, exclusive: exclusive as number }),
        /one live holder|recorded role/,
        JSON.stringify(exclusive),
      );
    assert.deepEqual(holdersOf(s, "offer"), ["claude:one"]);
    assert.equal(s.row(first).state, "live");
    // Another project has its own holder, and a role that shares no action is beside the point.
    rawDesignation(s, { id: "c-other", session: "claude:far", ...captain, project: OTHER });
    assert.throws(() => rawDesignation(s, { id: "a-other", session: "claude:near", ...admiral, project: OTHER }), /one live holder/);
    assert.deepEqual([holdersOf(s, "offer"), holdersOf(s, "offer", OTHER)], [["claude:one"], ["claude:far"]]);
    await s.designate("two", "reviewer");
    await s.designate("three", "reviewer");
    assert.deepEqual(holdersOf(s, "review"), ["claude:three", "claude:two"]);
    // Once the holder's designation has ended, the action is free, for any role that grants it: here an older role
    // than the registry's holds it,
    s.claims.removeDesignation(first);
    assert.deepEqual(holdersOf(s, "offer"), []);
    rawDesignation(s, { id: "c1", session: "claude:two", ...captain });
    assert.deepEqual(holdersOf(s, "offer"), ["claude:two"]);
    assert.throws(() => rawDesignation(s, { id: "a1", session: "claude:three", ...admiral }), /one live holder/);
    // and designating the leader replaces it, though it was made from another role id. One holder, before and after.
    s.tick(5);
    const second = await s.claims.designate(P, "claude:one", "leader");
    assert.deepEqual(second.replaced, ["c1"]);
    assert.deepEqual([s.row("c1").state, s.row("c1").reason, s.row("c1").ended_at], ["ended", "replaced", s.now()]);
    assert.deepEqual(s.events("c1"), ["designation-end/ended/replaced/owner"]);
    assert.deepEqual(holdersOf(s, "offer"), ["claude:one"]);
    // The same when the older role's designation is the designated session's own: it is replaced, not kept beside.
    s.claims.removeDesignation(second.designation);
    rawDesignation(s, { id: "a2", session: "claude:three", ...admiral });
    const third = await s.claims.designate(P, "claude:three", "leader");
    assert.deepEqual(third.replaced, ["a2"]);
    assert.deepEqual(holdersOf(s, "offer"), ["claude:three"]);
    // Designating a role that isn't exclusive ends nothing, and the reviewers were never touched.
    assert.deepEqual((await s.claims.designate(P, "claude:three", "reviewer").then(() => null, asRefusal))?.code, "designated");
    assert.deepEqual((await s.claims.designate(P, "claude:one", "reviewer")).replaced, []);
    assert.deepEqual(holdersOf(s, "review"), ["claude:one", "claude:three", "claude:two"]);
    assert.deepEqual(holdersOf(s, "offer"), ["claude:three"]);
    // Two leaders asked for at once, and a raw holder written between: still one.
    const [a, b] = await Promise.all([s.claims.designate(P, "claude:one", "leader"), s.claims.designate(P, "claude:two", "leader")]);
    assert.deepEqual([a.replaced, b.replaced], [[third.designation], [a.designation]]);
    assert.deepEqual(holdersOf(s, "offer"), ["claude:two"]);
    assert.equal(
      s.count("SELECT count(*) AS n FROM work_designations d, json_each(d.actions) a WHERE d.project = ? AND d.state = 'live' AND a.atom = 'offer'", P),
      1,
    );
  } finally {
    s.done();
  }
});

test("storage: a recorded role never changes or goes, and its actions are non-empty strings", () => {
  const s = setup();
  try {
    const before = JSON.stringify(s.db.prepare("SELECT * FROM work_roles ORDER BY id").all());
    // No write redefines a recorded role, so none can take the exclusive flag off it and then write a second holder.
    for (const change of ["exclusive = 0", `actions = '["offer","review"]'`, "label = 'Lead'", "schema = 'role/2'", "id = 'chief'", "exclusive = exclusive"]) {
      assert.throws(() => s.db.prepare(`UPDATE work_roles SET ${change} WHERE id = 'leader'`).run(), /recorded role never changes/, change);
      assert.throws(() => s.db.prepare(`UPDATE OR REPLACE work_roles SET ${change} WHERE id = 'leader'`).run(), /recorded role never changes/, change);
    }
    assert.throws(() => s.db.prepare("DELETE FROM work_roles WHERE id = 'leader'").run(), /recorded role is kept/);
    assert.throws(() => s.db.prepare("DELETE FROM work_roles").run(), /recorded role is kept/);
    for (const verb of ["INSERT", "INSERT OR REPLACE", "INSERT OR IGNORE", "REPLACE"])
      assert.throws(
        () => s.db.prepare(`${verb} INTO work_roles(id, schema, label, actions, exclusive) VALUES ('leader', 'role/1', 'Leader', '["offer"]', 1)`).run(),
        /recorded role never changes/,
        verb,
      );
    // The same id with the flag taken off is refused twice over: the role is recorded, and its action is exclusive.
    assert.throws(
      () => s.db.prepare(`REPLACE INTO work_roles(id, schema, label, actions, exclusive) VALUES ('leader', 'role/1', 'Leader', '["offer"]', 0)`).run(),
      /recorded role never changes|agrees on whether it is exclusive/,
    );
    // What a role grants is a list of non-empty strings; the flag is 0 or 1; the id is a name.
    for (const actions of ['["plan",7]', '[""]', '["plan",null]', '[["plan"]]', '[{"action":"plan"}]', '"plan"', '{"0":"plan"}', "plan", "7"])
      assert.throws(() => rawRole(s, "odd", "Odd", actions, 0), /non-empty strings|malformed JSON|CHECK constraint failed/, actions);
    assert.throws(() => rawRole(s, "odd", "Odd", '["plan"]', 2), /CHECK constraint failed/);
    assert.throws(() => rawRole(s, "", "Odd", '["plan"]', 0), /CHECK constraint failed/);
    assert.equal(JSON.stringify(s.db.prepare("SELECT * FROM work_roles ORDER BY id").all()), before);
    // A role that grants nothing is a role; it is still recorded once.
    rawRole(s, "observer", "Observer", "[]", 0);
    assert.throws(() => rawRole(s, "observer", "Observer", '["review"]', 0), /recorded role never changes/);
  } finally {
    s.done();
  }
});

test("the engine records its role templates in the ledger when it starts, and doesn't start on a ledger that records one of them differently", () => {
  const template = roleTemplate("leader")!;
  const recorded: { schema: string; label: string; actions: string; exclusive: number } = {
    schema: template.schema,
    label: template.label,
    actions: JSON.stringify(template.actions),
    exclusive: template.exclusive ? 1 : 0,
  };
  const start = (role: Partial<typeof recorded> | null) => {
    const dir = mkdtempSync(join(tmpdir(), "ac-roles-catalogue-"));
    const db = freshLedger(join(dir, "ledger.db"));
    try {
      // The migration names no role: until an engine starts on it, the catalogue is empty.
      assert.equal((db.prepare("SELECT count(*) AS n FROM work_roles").get() as { n: number }).n, 0);
      if (role) {
        const r = { ...recorded, ...role };
        db.prepare("INSERT INTO work_roles(id, schema, label, actions, exclusive) VALUES (?, ?, ?, ?, ?)").run(
          template.id,
          r.schema,
          r.label,
          r.actions,
          r.exclusive,
        );
      }
      db.prepare("INSERT INTO work_roles(id, schema, label, actions, exclusive) VALUES ('retired', 'role/1', 'Retired', '[\"retired-action\"]', 1)").run();
      const engine = () => new WorkClaims(db, new WorkingState(db), { access: new AgentAccess(db), projectOf: () => null });
      engine();
      // Starting again on the same ledger records nothing twice, and a role the registry no longer has stays recorded.
      engine();
      return (db.prepare("SELECT id FROM work_roles ORDER BY id").all() as Array<{ id: string }>).map((r) => r.id);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
  const all = [...roleTemplates().map((t) => t.id), "retired"].sort();
  assert.deepEqual(start(null), all);
  // The ledger already records the role exactly as the template has it: nothing to do.
  assert.deepEqual(start({}), all);
  // It records the same id with another meaning: a changed role needs a new id, and this engine won't decide by it.
  for (const changed of [
    { exclusive: template.exclusive ? 0 : 1 },
    { actions: '["offer","review"]' },
    { actions: "[]" },
    { label: "Lead" },
    { schema: "role/2" },
  ])
    assert.throws(() => start(changed), /records the role "leader" differently.*needs a new id/, JSON.stringify(changed));
});

test("the engine doesn't start on a ledger whose recorded roles disagree with its templates about whether an action is exclusive", () => {
  const start = (id: string, actions: string, exclusive: number) => {
    const dir = mkdtempSync(join(tmpdir(), "ac-roles-agree-"));
    const db = freshLedger(join(dir, "ledger.db"));
    try {
      // A role an earlier engine recorded, which this one's registry no longer has.
      db.prepare("INSERT INTO work_roles(id, schema, label, actions, exclusive) VALUES (?, 'role/1', 'Earlier', ?, ?)").run(id, actions, exclusive);
      new WorkClaims(db, new WorkingState(db), { access: new AgentAccess(db), projectOf: () => null });
      return (db.prepare("SELECT count(*) AS n FROM work_roles").get() as { n: number }).n;
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
  // It agrees with the templates, or shares no action with them: the engine starts and records its own beside it.
  assert.equal(start("earlier-lead", '["offer"]', 1), roleTemplates().length + 1);
  assert.equal(start("earlier-check", '["review"]', 0), roleTemplates().length + 1);
  assert.equal(start("planner", '["plan"]', 0), roleTemplates().length + 1);
  // It grants an action a template grants, with the other answer: its live designations would be a second holder of
  // an exclusive action, or make an open action exclusive. Nothing is recorded, and the engine doesn't start.
  assert.throws(() => start("earlier-lead", '["offer"]', 0), /both grant "offer".*agrees on whether it is exclusive.*don't fit the roles this ledger records/);
  assert.throws(() => start("earlier-check", '["review"]', 1), /both grant "review".*agrees on whether it is exclusive/);
  assert.throws(() => start("earlier-all", '["plan","offer"]', 0), /both grant "offer"/);
});

// ---- what ends a designation ----

test("revoking the session or its integration ends the designation in the revocation's own statement, with its event; restoring revives nothing", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    const one = await s.designate("one", "leader");
    const oneToo = await s.designate("one", "reviewer");
    const two = await s.designate("two", "reviewer");
    const codex = await s.designate("codex:x", "reviewer");
    const before = { events: s.count("SELECT count(*) AS n FROM work_events"), audit: s.count("SELECT count(*) AS n FROM audit_log") };
    s.tick(9);
    s.access.revoke({ kind: "session", agent: "claude", sessionId: "one" }, null, s.now());
    for (const id of [one, oneToo]) {
      const d = s.row(id);
      assert.deepEqual([d.state, d.reason, d.ended_at, d.decision], ["ended", "revoked", s.now(), null]);
      assert.deepEqual(s.events(id), ["designate/live//owner", "designation-end/ended/revoked/owner"]);
      const audit = s.db.prepare("SELECT at, actor, outcome, reason FROM audit_log WHERE action = 'work-designation-end' AND subject = ?").all(id);
      assert.deepEqual(
        audit.map((a) => ({ ...a })),
        [{ at: s.now(), actor: '{"kind":"user"}', outcome: "ended", reason: "revoked" }],
      );
    }
    assert.deepEqual([s.row(two).state, s.row(codex).state], ["live", "live"]);
    // One event and one audit entry for each designation ended, and nothing else.
    assert.equal(s.count("SELECT count(*) AS n FROM work_events") - before.events, 2);
    assert.equal(s.count("SELECT count(*) AS n FROM audit_log") - before.audit, 2);
    // Restored access revives nothing: the session holds no designation until the owner designates it again.
    s.access.restore({ kind: "session", agent: "claude", sessionId: "one" });
    assert.equal(s.row(one).state, "ended");
    assert.deepEqual(s.claims.view(s.caller("one")).designations, []);
    assert.equal(codeOf(refusal(() => grantFor(s, s.caller("one"), P, one, "offer"))), "no-designation");
    const fresh = await s.designate("one", "leader");
    assert.notEqual(fresh, one);
    // A revocation recorded another way, by a raw write as another connection might make it: the integration's
    // sessions lose their designations in that statement, and other integrations' keep theirs.
    s.db.prepare("INSERT INTO agent_access_revocations (subject, revoked_at, reason) VALUES ('integration:claude', 77, NULL)").run();
    assert.deepEqual(
      [two, fresh].map((id) => [s.row(id).state, s.row(id).reason, s.row(id).ended_at]),
      [
        ["ended", "revoked", 77],
        ["ended", "revoked", 77],
      ],
    );
    assert.equal(s.row(codex).state, "live");
    assert.equal(s.count("SELECT count(*) AS n FROM work_events") - before.events, s.count("SELECT count(*) AS n FROM audit_log") - before.audit);
    // A revocation can't be moved onto another subject, which would revoke that subject with nothing ended: the
    // revocation of claude can't become codex's. It is recorded as its own, and that ends codex's designation.
    for (const verb of ["UPDATE", "UPDATE OR REPLACE", "UPDATE OR IGNORE"])
      assert.throws(
        () => s.db.prepare(`${verb} agent_access_revocations SET subject = 'integration:codex' WHERE subject = 'integration:claude'`).run(),
        /subject never changes/,
        verb,
      );
    assert.throws(() => s.db.prepare("UPDATE agent_access_revocations SET subject = subject, revoked_at = 5").run(), /subject never changes/);
    assert.equal(s.row(codex).state, "live");
    assert.equal(s.access.check(s.caller("x", { agent: "codex" }).principal, "codex").ok, true);
    // Its other fields can change; that revokes nobody new.
    s.db.prepare("UPDATE agent_access_revocations SET reason = 'noted' WHERE subject = 'integration:claude'").run();
    s.db.prepare("INSERT INTO agent_access_revocations (subject, revoked_at, reason) VALUES ('session:codex:x', 88, NULL)").run();
    assert.deepEqual([s.row(codex).state, s.row(codex).reason, s.row(codex).ended_at], ["ended", "revoked", 88]);
    // While a session or its integration is revoked, no write gives it a designation.
    const reviewer = { role: "reviewer", label: "Reviewer", actions: '["review"]', exclusive: 0 };
    for (const session of ["codex:x", "claude:two", "claude:never-seen"])
      assert.throws(() => rawDesignation(s, { id: `r-${session}`, session, ...reviewer }), /whose access isn't revoked/, session);
    assert.throws(
      () =>
        s.db
          .prepare(
            `INSERT INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at)
             VALUES ('r-mixed', ?, 'other:y', 'claude', 'reviewer', 'Reviewer', 'role/1', '["review"]', 0, 'live', 0)`,
          )
          .run(P),
      /whose access isn't revoked/,
    );
    rawDesignation(s, { id: "r-ok", session: "other:y", ...reviewer });
    assert.equal(s.row("r-ok").state, "live");
  } finally {
    s.done();
  }
});

/**
 * A ledger where a revocation has every kind of thing to do. Session one: a leader and a reviewer designation, a claim
 * past its lapse time with a pending proposal (task a), a claim not yet due, also with one (b), a request past its
 * expiry (c) and one still waiting (d). Session two, of the same agent: a reviewer designation, a claim past its lapse
 * time (e) and a waiting request (f). Another agent's session: a reviewer designation and a claim not yet due (g).
 * Nothing has settled what is due.
 *
 * With `reversed`, the ledger then reads every select that has no ORDER BY backwards (SQLite's own switch for finding
 * code that leans on an order nothing promises), so what is asserted of the revocation's records can't depend on the
 * order rows happen to come in.
 */
async function revocationScene(reversed: boolean) {
  const s = setup();
  const HOUR = 60 * 60_000;
  s.ws.create(["a", "b", "c", "d", "e", "f", "g"].map((id) => task(id)));
  s.claims.setSettings(P, { mode: "ask", limits: { claimsPerSession: 5, pendingRequestsPerSession: 5, writesPerMinute: 100 } });
  const labels = new Map<string, string>();
  for (const [session, role] of [
    ["one", "leader"],
    ["one", "reviewer"],
    ["two", "reviewer"],
    ["codex:x", "reviewer"],
  ])
    labels.set(await s.designate(session, role), `${session}'s ${role}`);
  const one = () => s.caller("one");
  const two = () => s.caller("two");
  const x = () => s.caller("x", { agent: "codex" });
  const request = (caller: AgentCaller, id: string) => (s.claims.claim(caller, id) as unknown as { request: string }).request;
  const claimed = async (caller: AgentCaller, id: string) => (await s.claims.decideRequest(request(caller, id), true)).claim as string;
  const propose = (claim: string) =>
    assert.equal(s.claims.report(one(), { claim, proposal: { revision: 1, evidence: [{ label: "PR", ref: "#1" }] } }).ok, true);
  // Early: what will be due when the revocation comes.
  propose(await claimed(one(), "a"));
  request(one(), "c");
  await claimed(two(), "e");
  s.tick(13 * HOUR);
  // Later: what won't be.
  propose(await claimed(one(), "b"));
  request(one(), "d");
  request(two(), "f");
  await claimed(x(), "g");
  s.tick(13 * HOUR);
  const marks = {
    events: s.count("SELECT coalesce(max(seq), 0) AS n FROM work_events"),
    audit: s.count("SELECT coalesce(max(id), 0) AS n FROM audit_log"),
  };
  if (reversed) {
    s.db.exec("PRAGMA reverse_unordered_selects = ON");
    assert.deepEqual({ ...s.db.prepare("PRAGMA reverse_unordered_selects").get() }, { reverse_unordered_selects: 1 });
  }
  const subject = (id: string | null) => labels.get(id ?? "") ?? id;
  /** What the revocation recorded, in the order it was written: "action/outcome/reason/actor kind subject". */
  const recorded = () => ({
    events: (
      s.db.prepare("SELECT action, outcome, reason, actor, task, designation FROM work_events WHERE seq > ? ORDER BY seq").all(marks.events) as Array<{
        action: string;
        outcome: string;
        reason: string | null;
        actor: string;
        task: string | null;
        designation: string | null;
      }>
    ).map((e) => `${e.action}/${e.outcome}/${e.reason ?? ""}/${JSON.parse(e.actor).kind} ${subject(e.task ?? e.designation)}`),
    audit: (
      s.db.prepare("SELECT action, outcome, reason, actor, subject FROM audit_log WHERE id > ? ORDER BY id").all(marks.audit) as Array<{
        action: string;
        outcome: string;
        reason: string | null;
        actor: string;
        subject: string | null;
      }>
    ).map((a) => `${a.action}/${a.outcome}/${a.reason ?? ""}/${JSON.parse(a.actor).kind} ${subject(a.subject)}`),
    states: Object.fromEntries(
      (
        s.db
          .prepare(
            `SELECT 'claim ' || task AS what, state FROM work_claims UNION ALL SELECT 'request ' || task, state FROM work_claim_requests WHERE claim IS NULL
             UNION ALL SELECT 'proposal ' || task, state FROM work_proposals UNION ALL SELECT id, state || coalesce(' ' || reason, '') FROM work_designations`,
          )
          .all() as Array<{ what: string; state: string }>
      ).map((r) => [subject(r.what), r.state]),
    ),
  });
  return { s, recorded };
}
/** Each of these tests runs as SQLite happens to read unordered rows, and again with those reads reversed. */
const READ_ORDERS = [false, true];

/**
 * The order a revocation's records are promised in. A step is what one statement writes, or one pass over rows read in
 * no order: the steps come one after another, and inside a step the units come in any order, because nothing orders
 * the rows they are written for. A unit is one record, or several the engine writes together for one row, in order.
 */
type Step = Array<string | string[]>;
const unitsOf = (step: Step) => step.map((unit) => (typeof unit === "string" ? [unit] : unit));
const byContent = (a: string[], b: string[]) => (a.join("\n") < b.join("\n") ? -1 : a.join("\n") > b.join("\n") ? 1 : 0);
/** The steps' records, with each step's units put in the order of their content. */
const inSteps = (steps: Step[]) => steps.flatMap((step) => unitsOf(step).sort(byContent).flat());
/**
 * `lines` with each step's units put in the order of their content, if `lines` is exactly those steps one after
 * another, whatever the order inside each. Otherwise `lines` as they are, so a failed comparison shows what was recorded.
 */
function bySteps(lines: string[], steps: Step[]): string[] {
  const out: string[] = [];
  let at = 0;
  for (const step of steps) {
    const left = unitsOf(step);
    const found: string[][] = [];
    while (left.length) {
      const next = left.findIndex((unit) => unit.every((line, i) => lines[at + i] === line));
      if (next < 0) return lines;
      found.push(left[next]);
      at += left[next].length;
      left.splice(next, 1);
    }
    out.push(...found.sort(byContent).flat());
  }
  return at === lines.length ? out : lines;
}
/** The audit entry beside an event. */
const auditOf = (event: string) => `work-${event}`.replace("/engine ", "/system ").replace("/owner ", "/user ");
/** The order of a record's kinds: what was due (the engine's act), what the revocation ended (the owner's), the designations. */
const phases = (events: string[]) => {
  const phase = events.map((e) => (e.startsWith("designation-end/") ? "designations" : e.includes("/engine ") ? "due" : "revoked"));
  return phase.filter((p, i) => p !== phase[i - 1]);
};
/** The revocation recorded exactly `steps`, as events and as audit entries, each at its time, and its three phases in order. */
function assertRevocationRecorded(s: ReturnType<typeof setup>, recorded: { events: string[]; audit: string[] }, steps: Step[], note: string) {
  assert.deepEqual(bySteps(recorded.events, steps), inSteps(steps), note);
  const audited = steps.map((step) => unitsOf(step).map((unit) => unit.map(auditOf)));
  assert.deepEqual(bySteps(recorded.audit, audited), inSteps(audited), note);
  assert.deepEqual(phases(recorded.events), ["due", "revoked", "designations"], note);
  assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE at = ?", s.now()), inSteps(steps).length, note);
  assert.equal(s.count("SELECT count(*) AS n FROM audit_log WHERE at = ?", s.now()), inSteps(steps).length, note);
}

test("the order asserted of a revocation's records: steps in order, the records of one step in any order, and nothing else", () => {
  const steps: Step[] = [["x"], [["a1", "a2"], "b"], ["c", "d"]];
  assert.deepEqual(inSteps(steps), ["x", "a1", "a2", "b", "c", "d"]);
  for (const fits of [
    ["x", "a1", "a2", "b", "c", "d"],
    ["x", "b", "a1", "a2", "d", "c"],
  ])
    assert.deepEqual(bySteps(fits, steps), inSteps(steps));
  for (const differs of [
    ["a1", "a2", "b", "x", "c", "d"], // a step out of its place
    ["x", "a2", "a1", "b", "c", "d"], // a unit's own order turned round
    ["x", "a1", "b", "a2", "c", "d"], // a unit split by another
    ["x", "a1", "a2", "c", "b", "d"], // a record in another step
    ["x", "a1", "a2", "b", "c"], // one missing
    ["x", "a1", "a2", "b", "c", "d", "d"], // one more
    ["x", "a1", "a2", "b", "c", "c"], // one twice, another missing
  ])
    assert.deepEqual(bySteps(differs, steps), differs);
});

test("a revocation recorded outside the engine records what was due first, then what it ends, then the designations, in one trigger", async () => {
  // The trigger's statements, in their order. Each writes its rows in whatever order it reads them, so the rows of
  // one statement are compared without their order; a proposal's close is an earlier statement than its claim's end.
  const sessionOne: Step[] = [
    ["claim-request-close/expired/expired/engine c"],
    ["proposal-close/stale/claim-lapsed/engine a"],
    ["claim-end/lapsed/no-progress/engine a"],
    ["proposal-close/stale/claim-revoked/owner b"],
    ["claim-end/revoked/access-revoked/owner b"],
    ["claim-request-close/stale/access-revoked/owner d"],
    ["designation-end/ended/revoked/owner one's leader", "designation-end/ended/revoked/owner one's reviewer"],
  ];
  const oneEnded = {
    "claim a": "lapsed",
    "proposal a": "stale",
    "claim b": "revoked",
    "proposal b": "stale",
    "request c": "expired",
    "request d": "stale",
    "one's leader": "ended revoked",
    "one's reviewer": "ended revoked",
  };
  const untouched = { "claim e": "active", "request f": "pending", "two's reviewer": "live", "claim g": "active", "codex:x's reviewer": "live" };
  for (const reversed of READ_ORDERS) {
    // A revocation by another AgentAccess on the ledger, which has no observer to settle what is due first, and one
    // written straight to the table: the trigger alone orders everything, the same way.
    for (const how of ["another AgentAccess", "a raw INSERT"]) {
      const note = `${how}${reversed ? ", unordered reads reversed" : ""}`;
      const { s, recorded } = await revocationScene(reversed);
      try {
        if (how === "a raw INSERT")
          s.db.prepare("INSERT INTO agent_access_revocations (subject, revoked_at, reason) VALUES ('session:claude:one', ?, NULL)").run(s.now());
        else assert.equal(new AgentAccess(s.db).revoke({ kind: "session", agent: "claude", sessionId: "one" }, null, s.now()), true);
        assertRevocationRecorded(s, recorded(), sessionOne, note);
        assert.deepEqual(recorded().states, { ...oneEnded, ...untouched }, note);
      } finally {
        s.done();
      }
    }
    // An integration's revocation, recorded the same way, covers both of its sessions: still everything due first,
    // for both, then everything revoked, for both, then every designation. The other agent's session is untouched.
    {
      const note = `an integration${reversed ? ", unordered reads reversed" : ""}`;
      const { s, recorded } = await revocationScene(reversed);
      try {
        assert.equal(new AgentAccess(s.db).revoke({ kind: "integration", integration: "claude" }, null, s.now()), true);
        assertRevocationRecorded(
          s,
          recorded(),
          [
            ["claim-request-close/expired/expired/engine c"],
            ["proposal-close/stale/claim-lapsed/engine a"],
            ["claim-end/lapsed/no-progress/engine a", "claim-end/lapsed/no-progress/engine e"],
            ["proposal-close/stale/claim-revoked/owner b"],
            ["claim-end/revoked/access-revoked/owner b"],
            ["claim-request-close/stale/access-revoked/owner d", "claim-request-close/stale/access-revoked/owner f"],
            [
              "designation-end/ended/revoked/owner one's leader",
              "designation-end/ended/revoked/owner one's reviewer",
              "designation-end/ended/revoked/owner two's reviewer",
            ],
          ],
          note,
        );
        assert.deepEqual(
          recorded().states,
          { ...oneEnded, "claim e": "lapsed", "request f": "stale", "two's reviewer": "ended revoked", "claim g": "active", "codex:x's reviewer": "live" },
          note,
        );
      } finally {
        s.done();
      }
    }
  }
});

test("a revocation through the engine records the same order: what was due, what the revocation ends, then the designations", async () => {
  // The engine's own path settles what is due before the revocation is written, as every decision does: for every
  // session, not only the revoked one's; claims before requests; a claim's end and then its proposal's close, claim by
  // claim, in whatever order it reads the claims. The trigger then finds only what the revocation itself ends. So
  // within what was due the two paths differ in order, as they did in increment 2, and the kinds of record come in the
  // same order: due, revoked, designations.
  const due: Step[] = [
    [["claim-end/lapsed/no-progress/engine a", "proposal-close/stale/claim-lapsed/engine a"], "claim-end/lapsed/no-progress/engine e"],
    ["claim-request-close/expired/expired/engine c"],
  ];
  for (const reversed of READ_ORDERS) {
    {
      const note = `a session${reversed ? ", unordered reads reversed" : ""}`;
      const { s, recorded } = await revocationScene(reversed);
      try {
        s.access.revoke({ kind: "session", agent: "claude", sessionId: "one" }, null, s.now());
        assertRevocationRecorded(
          s,
          recorded(),
          [
            ...due,
            ["proposal-close/stale/claim-revoked/owner b"],
            ["claim-end/revoked/access-revoked/owner b"],
            ["claim-request-close/stale/access-revoked/owner d"],
            ["designation-end/ended/revoked/owner one's leader", "designation-end/ended/revoked/owner one's reviewer"],
          ],
          note,
        );
        assert.deepEqual(
          recorded().states,
          {
            "claim a": "lapsed",
            "proposal a": "stale",
            "claim b": "revoked",
            "proposal b": "stale",
            "request c": "expired",
            "request d": "stale",
            "one's leader": "ended revoked",
            "one's reviewer": "ended revoked",
            "claim e": "lapsed",
            "request f": "pending",
            "two's reviewer": "live",
            "claim g": "active",
            "codex:x's reviewer": "live",
          },
          note,
        );
      } finally {
        s.done();
      }
    }
    {
      const note = `an integration${reversed ? ", unordered reads reversed" : ""}`;
      const { s, recorded } = await revocationScene(reversed);
      try {
        s.access.revoke({ kind: "integration", integration: "claude" }, null, s.now());
        assertRevocationRecorded(
          s,
          recorded(),
          [
            ...due,
            ["proposal-close/stale/claim-revoked/owner b"],
            ["claim-end/revoked/access-revoked/owner b"],
            ["claim-request-close/stale/access-revoked/owner d", "claim-request-close/stale/access-revoked/owner f"],
            [
              "designation-end/ended/revoked/owner one's leader",
              "designation-end/ended/revoked/owner one's reviewer",
              "designation-end/ended/revoked/owner two's reviewer",
            ],
          ],
          note,
        );
      } finally {
        s.done();
      }
    }
  }
});

test("turning a project Off ends its live designations in the setting's own transaction, linked to that decision; turning it on revives nothing", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "allow" });
    s.claims.setSettings(OTHER, { mode: "ask" });
    const leader = await s.designate("one", "leader");
    const reviewer = await s.designate("two", "reviewer");
    s.placement.set("ws-far", OTHER);
    const elsewhere = await s.designate("far", "reviewer", OTHER);
    // Ask, Allow and back change no designation.
    s.claims.setSettings(P, { mode: "ask" });
    s.claims.setSettings(P, { mode: "allow", limits: { claimsPerSession: 5 } });
    assert.deepEqual([s.row(leader).state, s.row(reviewer).state], ["live", "live"]);
    s.tick(3);
    const { decision } = s.claims.setSettings(P, { mode: "off" });
    for (const id of [leader, reviewer]) {
      const d = s.row(id);
      assert.deepEqual([d.state, d.reason, d.ended_at, d.decision], ["ended", "project-off", s.now(), decision]);
      const end = s.db.prepare("SELECT actor, decision FROM work_events WHERE designation = ? AND action = 'designation-end'").all(id);
      assert.deepEqual(
        end.map((e) => ({ ...e })),
        [{ actor: '{"kind":"owner"}', decision }],
      );
    }
    assert.equal(s.row(elsewhere).state, "live");
    s.claims.setSettings(P, { mode: "allow" });
    assert.deepEqual([s.row(leader).state, s.row(reviewer).state], ["ended", "ended"]);
    assert.deepEqual(s.claims.view(s.caller("one")).designations, []);
    assert.notEqual(await s.designate("one", "leader"), leader);
    // The owner's path ended them itself, once each: storage's own trigger found nothing left to end.
    for (const id of [leader, reviewer]) assert.deepEqual(s.events(id), ["designate/live//owner", "designation-end/ended/project-off/owner"]);
    // The decision's event comes before the ends that link to it.
    const order = s.db.prepare("SELECT action FROM work_events WHERE decision = ? ORDER BY seq").all(decision) as Array<{ action: string }>;
    assert.deepEqual(
      order.map((e) => e.action),
      ["policy", "designation-end", "designation-end"],
    );
  } finally {
    s.done();
  }
});

test("storage: a project's setting that becomes Off by any write ends its live designations in that statement, and nothing turns them back on", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "allow" });
    s.claims.setSettings(OTHER, { mode: "ask" });
    const leader = await s.designate("one", "leader");
    const reviewer = await s.designate("two", "reviewer");
    s.placement.set("ws-far", OTHER);
    const elsewhere = await s.designate("far", "reviewer", OTHER);
    const one = () => s.caller("one");
    const before = { events: s.count("SELECT count(*) AS n FROM work_events"), audit: s.count("SELECT count(*) AS n FROM audit_log") };
    // A write that changes other things, or sets a mode that isn't Off, ends nothing.
    s.db.prepare("UPDATE work_project_settings SET mode = 'ask', limits = '{}' WHERE project = ?").run(P);
    assert.deepEqual([s.row(leader).state, s.row(reviewer).state], ["live", "live"]);
    // The setting can't be taken from under the designations: not deleted, replaced, or moved to another project.
    assert.throws(() => s.db.prepare("DELETE FROM work_project_settings WHERE project = ?").run(P), /kept while a session is designated/);
    assert.throws(() => s.db.prepare("DELETE FROM work_project_settings").run(), /kept while a session is designated/);
    assert.throws(
      () =>
        s.db.prepare("INSERT OR REPLACE INTO work_project_settings(project, mode, acceptance, limits, updated_at) VALUES (?, 'off', 'owner', '{}', 5)").run(P),
      /kept while a session is designated/,
    );
    for (const verb of ["UPDATE", "UPDATE OR REPLACE"])
      assert.throws(() => s.db.prepare(`${verb} work_project_settings SET project = 'C:\\elsewhere' WHERE project = ?`).run(P), /stays with its project/, verb);
    assert.deepEqual([s.row(leader).state, s.row(reviewer).state], ["live", "live"]);
    // Off, written straight to the table as another connection might: the designations end in that statement, as the
    // owner's act, each with its event and audit entry. No policy decision made it, so none is linked.
    s.tick(4);
    s.db.prepare("UPDATE work_project_settings SET mode = 'off', updated_at = ? WHERE project = ?").run(s.now(), P);
    for (const id of [leader, reviewer]) {
      const d = s.row(id);
      assert.deepEqual([d.state, d.reason, d.ended_at, d.decision], ["ended", "project-off", s.now(), null]);
      assert.deepEqual(s.events(id), ["designate/live//owner", "designation-end/ended/project-off/owner"]);
      const audit = s.db.prepare("SELECT at, actor, outcome, reason FROM audit_log WHERE action = 'work-designation-end' AND subject = ?").all(id);
      assert.deepEqual(
        audit.map((a) => ({ ...a })),
        [{ at: s.now(), actor: '{"kind":"user"}', outcome: "ended", reason: "project-off" }],
      );
    }
    assert.equal(s.count("SELECT count(*) AS n FROM work_events") - before.events, 2);
    assert.equal(s.count("SELECT count(*) AS n FROM audit_log") - before.audit, 2);
    assert.equal(s.row(elsewhere).state, "live");
    // Nothing is usable there, whatever is named, and the session is shown none.
    assert.equal(codeOf(refusal(() => grantFor(s, one(), P, leader, "offer"))), "project-off");
    assert.equal(codeOf(refusal(() => grantFor(s, one(), P, "no-such-id", "offer"))), "project-off");
    assert.deepEqual(s.claims.view(one()).designations, []);
    // While it is Off no write makes a designation there, and none in a project that has no setting at all.
    const reviewerRole = { role: "reviewer", label: "Reviewer", actions: '["review"]', exclusive: 0 };
    assert.throws(() => rawDesignation(s, { id: "o1", session: "claude:three", ...reviewerRole }), /where agents aren't Off/);
    assert.throws(() => rawDesignation(s, { id: "o2", session: "claude:three", ...reviewerRole, project: "C:\\never-set" }), /where agents aren't Off/);
    // Turned on again, by the same kind of write or by the owner: nothing revives. Ended is final.
    s.db.prepare("UPDATE work_project_settings SET mode = 'allow' WHERE project = ?").run(P);
    assert.deepEqual([s.row(leader).state, s.row(reviewer).state], ["ended", "ended"]);
    assert.equal(codeOf(refusal(() => grantFor(s, one(), P, leader, "offer"))), "no-designation");
    s.claims.setSettings(P, { mode: "off" });
    s.claims.setSettings(P, { mode: "allow" });
    assert.equal(codeOf(refusal(() => grantFor(s, one(), P, leader, "offer"))), "no-designation");
    assert.deepEqual(s.claims.view(one()).designations, []);
    assert.throws(() => s.db.prepare("UPDATE work_designations SET state = 'live', reason = NULL, ended_at = NULL WHERE id = ?").run(leader), /stays ended/);
    // An end is never before its beginning, even if the write gives the setting an older time.
    s.tick(10);
    const later = await s.designate("one", "leader");
    s.db.prepare("UPDATE work_project_settings SET mode = 'off', updated_at = 1 WHERE project = ?").run(P);
    assert.deepEqual([s.row(later).state, s.row(later).ended_at], ["ended", s.now()]);
    // With no setting left to delete from under anything, a setting can go; and a new one written as Off ends what
    // a connection without recursive triggers let a replacing write leave live.
    s.db.prepare("DELETE FROM work_project_settings WHERE project = ?").run(P);
    s.db.exec("PRAGMA recursive_triggers = OFF");
    s.db
      .prepare("INSERT OR REPLACE INTO work_project_settings(project, mode, acceptance, limits, updated_at) VALUES (?, 'off', 'owner', '{}', ?)")
      .run(OTHER, s.now());
    s.db.exec("PRAGMA recursive_triggers = ON");
    assert.deepEqual([s.row(elsewhere).state, s.row(elsewhere).reason], ["ended", "project-off"]);
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations WHERE state = 'live'"), 0);
  } finally {
    s.done();
  }
});

// ---- a designation belongs to one session ----

test("a designation never transfers: another session of the same agent in the same folder has none, nor does a session it starts", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    const id = await s.designate("one", "leader");
    const holder = s.claims.view(s.caller("one"));
    assert.deepEqual(
      holder.designations.map((d) => d.id),
      [id],
    );
    // A new chat, a fork, a later session of the same agent in the same folder, or a session the holder started: each
    // is another session. It holds nothing, and naming the holder's designation gets it the answer an unknown id gets.
    for (const other of ["two", "one-fork", "one-child"]) {
      const sibling = () => s.caller(other, { workspace: "ws-one" });
      assert.deepEqual(s.claims.view(sibling()).designations, [], other);
      assert.deepEqual(
        refusal(() => grantFor(s, sibling(), P, id, "offer")),
        refusal(() => grantFor(s, sibling(), P, "no-such-id", "offer")),
      );
      assert.equal(codeOf(refusal(() => grantFor(s, sibling(), P, id, "offer"))), "no-designation");
    }
    // The same session id under another agent is another session too.
    assert.deepEqual(s.claims.view(s.caller("one", { agent: "codex" })).designations, []);
    assert.equal(codeOf(refusal(() => grantFor(s, s.caller("one", { agent: "codex" }), P, id, "offer"))), "no-designation");
    // Nothing was copied, and the holder still has its own.
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations"), 1);
    assert.equal(grantFor(s, s.caller("one"), P, id, "offer").id, id);
  } finally {
    s.done();
  }
});

// ---- what a session sees, and the check a designated write makes ----

test("list_tasks shows the caller only its own designations, only in the project it is placed in now, and whether each action is usable at this call's trust", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    const leader = await s.designate("one", "leader");
    s.tick(1);
    const reviewer = await s.designate("one", "reviewer");
    const theirs = await s.designate("two", "reviewer");
    assert.deepEqual(s.claims.view(s.caller("one")).designations, [
      { id: leader, role: "leader", label: "Leader", actions: [{ action: "offer", usable: true }] },
      { id: reviewer, role: "reviewer", label: "Reviewer", actions: [{ action: "review", usable: true }] },
    ]);
    // At routing level the leader's action isn't usable, and the answer says what it needs and what the session has.
    const routing = s.claims.view(s.caller("one", { trust: "routing" }));
    assert.deepEqual(routing.designations, [
      {
        id: leader,
        role: "leader",
        label: "Leader",
        actions: [{ action: "offer", usable: false, needs: "This action needs corroborated identity; this session has routing." }],
      },
      { id: reviewer, role: "reviewer", label: "Reviewer", actions: [{ action: "review", usable: true }] },
    ]);
    // Nothing about another session's designations.
    const mine = JSON.stringify(routing);
    for (const hidden of [theirs, "claude:two"]) assert.equal(mine.includes(hidden), false);
    assert.deepEqual(
      s.claims.view(s.caller("two")).designations.map((d) => d.id),
      [theirs],
    );
    assert.deepEqual(s.claims.view(s.caller("three")).designations, []);
    // Placed in another project, or in none, it sees none, and can't use them there. Back again, it sees them again.
    s.claims.setSettings(OTHER, { mode: "ask" });
    s.placement.set("ws-one", OTHER);
    assert.deepEqual([s.claims.view(s.caller("one")).project, s.claims.view(s.caller("one")).designations], [OTHER, []]);
    assert.equal(codeOf(refusal(() => grantFor(s, s.caller("one"), OTHER, leader, "offer"))), "no-designation");
    s.placement.set("ws-one", null);
    assert.deepEqual(s.claims.view(s.caller("one")).designations, []);
    assert.equal(s.row(leader).state, "live");
    s.placement.set("ws-one", P);
    assert.deepEqual(
      s.claims.view(s.caller("one")).designations.map((d) => d.id),
      [leader, reviewer],
    );
    // A call whose grant has ended, or a revoked session, is shown nothing.
    assert.deepEqual(s.claims.view({ ...s.caller("one"), current: () => false }).designations, []);
    // The tool returns them as list_tasks' result.
    const list = workingStateTools(s.claims).find((t) => t.name === "list_tasks")!;
    const call = { principal: s.caller("one").principal, integration: "claude", args: {}, idempotencyKey: "k", meta: undefined, grantExpiresAt: 0 };
    const listed = (await list.run(call as Parameters<typeof list.run>[0])) as { designations: Array<{ id: string }> };
    assert.deepEqual(
      listed.designations.map((d) => d.id),
      [leader, reviewer],
    );
    assert.match(list.description, /designations/);
  } finally {
    s.done();
  }
});

test("list_tasks records, to the minute, when a designated session was last seen in the project and at what trust, and tells the board each time it records", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    const mine = await s.designate("one", "leader");
    const theirs = await s.designate("two", "reviewer");
    assert.deepEqual([s.row(mine).seen_at, s.row(mine).seen_trust], [null, null]);
    s.tick(10);
    let quiet = s.changes();
    s.claims.view(s.caller("one", { trust: "routing" }));
    assert.deepEqual([s.row(mine).seen_at, s.row(mine).seen_trust], [s.now(), "routing"]);
    assert.deepEqual([s.row(theirs).seen_at, s.row(theirs).seen_trust], [null, null]);
    assert.ok(s.changes() > quiet, "a first sighting is news for the board");
    // The same trust again within the minute records nothing and announces nothing: the recorded time stands.
    const first = s.now();
    s.tick(10);
    quiet = s.changes();
    s.claims.view(s.caller("one", { trust: "routing" }));
    assert.deepEqual([s.row(mine).seen_at, s.changes()], [first, quiet]);
    // A changed trust is recorded and announced at once, however soon after the last.
    s.claims.view(s.caller("one", { trust: "corroborated" }));
    assert.deepEqual([s.row(mine).seen_at, s.row(mine).seen_trust, s.changes()], [s.now(), "corroborated", quiet + 1]);
    // Just short of a minute after the recorded sighting, the next records nothing; at a minute it is recorded and announced.
    const one = () => s.caller("one", { trust: "corroborated" });
    const recorded = s.now();
    s.tick(59_999);
    s.claims.view(one());
    assert.deepEqual([s.row(mine).seen_at, s.changes()], [recorded, quiet + 1]);
    s.tick(1);
    s.claims.view(one());
    assert.deepEqual([s.row(mine).seen_at, s.changes()], [s.now(), quiet + 2]);
    // A session that lists its tasks every 30 seconds, for five minutes: the board hears once a minute, not never and
    // not every time. Each recording is announced, nothing is announced without one, and the recorded time is never
    // a minute behind.
    const start = s.now();
    const recordedAt: number[] = [];
    for (let call = 0; call < 10; call++) {
      s.tick(30_000);
      const before = s.changes();
      s.claims.view(one());
      const stored = s.row(mine).seen_at as number;
      assert.ok(s.now() - stored < 60_000, `call ${call}`);
      assert.equal(s.changes() - before, stored === s.now() ? 1 : 0, `call ${call}`);
      if (stored === s.now()) recordedAt.push(s.now() - start);
    }
    assert.deepEqual(recordedAt, [60_000, 120_000, 180_000, 240_000, 300_000]);
    // Calls every few seconds are no different: about one recording a minute, however many calls.
    const busy = s.changes();
    for (let call = 0; call < 60; call++) {
      s.tick(5_000);
      s.claims.view(one());
    }
    assert.equal(s.changes() - busy, 5);
    assert.ok(s.now() - (s.row(mine).seen_at as number) < 60_000);
    // In the middle of a minute, a call at another trust is recorded and announced at once.
    s.tick(5_000);
    quiet = s.changes();
    s.claims.view(s.caller("one", { trust: "routing" }));
    assert.deepEqual([s.row(mine).seen_at, s.row(mine).seen_trust, s.changes()], [s.now(), "routing", quiet + 1]);
    // Seen elsewhere, or by a call that may not act, is not seen here, however long after.
    const seen = s.now();
    s.tick(120_000);
    s.claims.setSettings(OTHER, { mode: "ask" });
    quiet = s.changes();
    s.placement.set("ws-one", OTHER);
    s.claims.view(s.caller("one", { trust: "corroborated" }));
    s.placement.set("ws-one", P);
    s.claims.view({ ...s.caller("one", { trust: "corroborated" }), current: () => false });
    assert.deepEqual([s.row(mine).seen_at, s.row(mine).seen_trust, s.changes()], [seen, "routing", quiet]);
    // A session with no designation announces nothing by listing.
    s.claims.view(s.caller("three"));
    assert.equal(s.changes(), quiet);
  } finally {
    s.done();
  }
});

test("checkDesignation: the call names its designation, and a stale, unknown, ended or foreign id gets one identical refusal", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    s.claims.setSettings(OTHER, { mode: "ask" });
    const stale = await s.designate("one", "leader");
    s.claims.removeDesignation(stale);
    const current = await s.designate("one", "leader");
    const theirs = await s.designate("two", "reviewer");
    s.placement.set("ws-far", OTHER);
    const elsewhere = await s.designate("far", "reviewer", OTHER);
    const one = () => s.caller("one");
    // The engine never looks up "the caller's current designation": the stale id is refused though a newer one is live.
    assert.equal(codeOf(refusal(() => grantFor(s, one(), P, stale, "offer"))), "no-designation");
    assert.deepEqual(grantFor(s, one(), P, current, "offer"), { id: current, project: P, session: "claude:one", actions: ["offer"] });
    // Unknown, ended, another session's, another project's, and no id at all: the same answer, to the letter.
    const answers = [
      refusal(() => grantFor(s, one(), P, "no-such-id", "offer")),
      refusal(() => grantFor(s, one(), P, stale, "offer")),
      refusal(() => grantFor(s, one(), P, theirs, "review")),
      refusal(() => grantFor(s, one(), P, elsewhere, "review")),
      refusal(() => grantFor(s, one(), P, undefined, "offer")),
      refusal(() => grantFor(s, one(), P, { id: current }, "offer")),
      // Its own live designation, named from a project it isn't placed in, or from none.
      refusal(() => grantFor(s, one(), OTHER, current, "offer")),
      refusal(() => grantFor(s, one(), null, current, "offer")),
      // The session the other project's designation belongs to, calling from this project.
      refusal(() => grantFor(s, s.caller("far"), P, elsewhere, "review")),
    ];
    assert.equal(answers[0]?.code, "no-designation");
    for (const answer of answers) assert.deepEqual(answer, answers[0]);
    // A revoked caller is refused as it is for a claim, before anything about a designation is read.
    s.access.revoke({ kind: "session", agent: "claude", sessionId: "three" }, null, s.now());
    assert.equal(codeOf(refusal(() => grantFor(s, s.caller("three"), P, current, "offer"))), "access-revoked");
    // The check reads; it changes nothing.
    assert.equal(s.row(current).seen_at, null);
  } finally {
    s.done();
  }
});

test("checkDesignation: only a stored action, at the trust it needs at this call; a designation alone never satisfies the trust; Off refuses", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "allow" });
    const leader = await s.designate("one", "leader");
    s.tick(1);
    const reviewer = await s.designate("one", "reviewer");
    const one = (trust: TrustLevel = "corroborated") => s.caller("one", { trust });
    // A wrong action, or one the engine doesn't define, isn't granted.
    assert.equal(codeOf(refusal(() => grantFor(s, one(), P, leader, "review"))), "not-granted");
    assert.equal(codeOf(refusal(() => grantFor(s, one(), P, reviewer, "offer"))), "not-granted");
    assert.equal(codeOf(refusal(() => grantFor(s, one(), P, leader, "approve"))), "not-granted");
    // Identity is the trust of this call: routing is refused for offer, with the level needed and the level seen,
    const identity = refusal(() => grantFor(s, one("routing"), P, leader, "offer"));
    assert.deepEqual(identity, { code: "identity", message: "This action needs corroborated identity; this session has routing." });
    // and is enough for review. A stronger identity than needed is enough too.
    assert.equal(grantFor(s, one("routing"), P, reviewer, "review").id, reviewer);
    assert.equal(grantFor(s, one("verified"), P, leader, "offer").id, leader);
    // What list_tasks said is what the check does.
    const shown = s.claims.view(one("routing")).designations.flatMap((d) => d.actions.map((a) => [d.id, a.action, a.usable]));
    assert.deepEqual(shown, [
      [leader, "offer", false],
      [reviewer, "review", true],
    ]);
    // The decision reads the actions the designation stored, never a role's name: a role this engine's registry has
    // never heard of grants what it recorded, at the trust each action needs.
    rawRole(s, "odd-role", "Odd", '["review","retired-action"]', 0);
    rawDesignation(s, { id: "odd", session: "claude:odd", role: "odd-role", label: "Odd", actions: '["review","retired-action"]', exclusive: 0 });
    assert.equal(codeOf(refusal(() => grantFor(s, s.caller("odd"), P, "odd", "offer"))), "not-granted");
    assert.equal(grantFor(s, s.caller("odd"), P, "odd", "review").id, "odd");
    // A stored action the engine no longer defines can't be used, and list_tasks says so.
    assert.equal(codeOf(refusal(() => grantFor(s, s.caller("odd"), P, "odd", "retired-action"))), "not-granted");
    assert.deepEqual(s.claims.view(s.caller("odd")).designations[0].actions, [
      { action: "review", usable: true },
      { action: "retired-action", usable: false, needs: "That designation doesn't grant this action." },
    ]);
    // Turned Off by the owner, the designations end; refused as Off while it is, and as ended once it is on again.
    s.claims.setSettings(P, { mode: "off" });
    assert.equal(codeOf(refusal(() => grantFor(s, one(), P, leader, "offer"))), "project-off");
    s.claims.setSettings(P, { mode: "allow" });
    assert.equal(codeOf(refusal(() => grantFor(s, one(), P, leader, "offer"))), "no-designation");
  } finally {
    s.done();
  }
});

test("checkDesignation is made inside the write's transaction: called outside one it is a programming error, not a refusal", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    const id = await s.designate("one", "reviewer");
    for (const named of [id, "no-such-id"]) {
      let thrown: unknown;
      try {
        s.claims.checkDesignation(s.caller("one"), P, named, "review");
      } catch (error) {
        thrown = error;
      }
      assert.ok(thrown instanceof Error && !(thrown instanceof ClaimError), named);
      assert.match((thrown as Error).message, /inside the designated write's transaction/);
    }
    // Inside one, the same call passes.
    assert.equal(grantFor(s, s.caller("one"), P, id, "review").id, id);
  } finally {
    s.done();
  }
});

test("a stored designation this engine can't read as a grant is never usable: another schema, or actions that aren't strings", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    // A role recorded under a schema this engine doesn't know, as a later version might record one.
    rawRole(s, "future", "Future", '["review"]', 0, "role/9");
    rawDesignation(s, { id: "f1", session: "claude:one", role: "future", label: "Future", schema: "role/9", actions: '["review"]', exclusive: 0 });
    // Actions that aren't strings can't be recorded at all,
    assert.throws(() => rawRole(s, "numbers", "Numbers", '[7,"review"]', 0), /non-empty strings/);
    // so this one is planted with the guard taken away, as a damaged ledger might hold it.
    s.db.exec("DROP TRIGGER work_roles_actions");
    rawRole(s, "numbers", "Numbers", '[7,"review"]', 0);
    rawRole(s, "blank", "Blank", '["review",""]', 0);
    rawDesignation(s, { id: "n1", session: "claude:one", role: "numbers", label: "Numbers", actions: '[7,"review"]', exclusive: 0 });
    rawDesignation(s, { id: "b1", session: "claude:one", role: "blank", label: "Blank", actions: '["review",""]', exclusive: 0 });
    const good = await s.designate("one", "reviewer");
    const one = () => s.caller("one");
    // The check answers as it does for a designation that doesn't exist, whatever action is named.
    const unknown = refusal(() => grantFor(s, one(), P, "no-such-id", "review"));
    assert.equal(unknown?.code, "no-designation");
    for (const id of ["f1", "n1", "b1"])
      for (const action of ["review", "7", ""])
        assert.deepEqual(
          refusal(() => grantFor(s, one(), P, id, action)),
          unknown,
          `${id} ${action}`,
        );
    assert.equal(grantFor(s, one(), P, good, "review").id, good);
    // list_tasks shows them to their session as they are recorded, with nothing usable, and says what to do.
    const needs = "This designation can't be used as it is recorded. Ask the owner to designate this session again.";
    const shown = new Map(s.claims.view(one()).designations.map((d) => [d.id, d.actions]));
    assert.deepEqual(shown.get("f1"), [{ action: "review", usable: false, needs }]);
    assert.deepEqual(shown.get("n1"), [
      { action: "7", usable: false, needs },
      { action: "review", usable: false, needs },
    ]);
    assert.deepEqual(shown.get("b1"), [
      { action: "review", usable: false, needs },
      { action: "", usable: false, needs },
    ]);
    assert.deepEqual(shown.get(good), [{ action: "review", usable: true }]);
    // The board shows them unusable too, though the session was just seen at a trust that review needs.
    const board = new Map(s.claims.board().designations.map((d) => [d.id, d]));
    assert.equal(board.get("f1")?.lastTrust, "corroborated");
    assert.deepEqual(board.get("f1")?.actions, [{ action: "review", requires: null, usable: false }]);
    assert.deepEqual(board.get("n1")?.actions, [
      { action: "7", requires: null, usable: false },
      { action: "review", requires: null, usable: false },
    ]);
    assert.deepEqual(board.get(good)?.actions, [{ action: "review", requires: "routing", usable: true }]);
    // The owner can still remove one.
    assert.deepEqual(s.claims.removeDesignation("f1"), { state: "ended" });
  } finally {
    s.done();
  }
});

// ---- membership and designations grant nothing increment 2 checks ----

test("increment 2 is unchanged for a member: a session with designations claims, reports and releases exactly as one without", async () => {
  const s = setup();
  try {
    s.ws.create([task("a"), task("b"), task("c"), task("d"), task("e"), task("f"), task("g")]);
    // A generous write budget, so the comparison below meets the rules it is about and not the rate limit.
    s.claims.setSettings(P, { mode: "ask", limits: { claimsPerSession: 1, writesPerMinute: 100 } });
    await s.designate("lead", "leader");
    await s.designate("lead", "reviewer");
    const shape = (outcome: Record<string, unknown>) => [outcome.ok, outcome.state ?? outcome.code, Object.keys(outcome).sort().join()];
    const stateOf = (outcome: unknown) => (outcome as { state?: unknown }).state;
    // The same view of the tasks, whoever holds a designation.
    const seen = (session: string) => {
      const { designations: _d, ...view } = s.claims.view(s.caller(session));
      return view;
    };
    assert.deepEqual(seen("lead"), seen("plain"));
    // Ask: a designated session's claim still waits for the owner's card, like anyone's.
    const leadCard = s.claims.claim(s.caller("lead"), "a");
    const plainCard = s.claims.claim(s.caller("plain"), "b");
    assert.deepEqual(shape(leadCard), shape(plainCard));
    assert.equal(stateOf(leadCard), "pending-approval");
    assert.equal(s.count("SELECT count(*) AS n FROM work_claims"), 0);
    // Allow: corroborated identity claims at once, routing still asks, with or without a designation.
    s.claims.setSettings(P, { mode: "allow" });
    assert.deepEqual(shape(s.claims.claim(s.caller("lead", { trust: "routing" }), "c")), shape(s.claims.claim(s.caller("plain", { trust: "routing" }), "d")));
    assert.equal(stateOf(s.claims.claim(s.caller("lead", { trust: "routing" }), "c")), "pending-approval");
    const mine = s.claims.claim(s.caller("lead"), "e") as { ok: boolean; state: string; claim: string };
    const theirs = s.claims.claim(s.caller("plain"), "f") as { ok: boolean; state: string; claim: string };
    assert.deepEqual(shape(mine), shape(theirs));
    assert.equal(mine.state, "active");
    // The caps, the one-holder rule and the holder-only rule bind a designated session like any other.
    assert.equal((s.claims.claim(s.caller("lead"), "g") as { code: string }).code, "session-cap");
    assert.equal((s.claims.claim(s.caller("plain"), "g") as { code: string }).code, "session-cap");
    s.claims.setSettings(P, { limits: { claimsPerSession: 3 } });
    assert.equal((s.claims.claim(s.caller("lead"), "f") as { code: string }).code, "claimed");
    assert.equal((s.claims.report(s.caller("lead"), { claim: theirs.claim, note: "not mine" }) as { code: string }).code, "no-claim");
    assert.equal((s.claims.release(s.caller("lead"), { claim: theirs.claim, reason: "not mine" }) as { code: string }).code, "no-claim");
    assert.equal(
      (s.claims.report(s.caller("lead"), { claim: theirs.claim, proposal: { revision: 1, evidence: [{ label: "PR", ref: "#1" }] } }) as { code: string }).code,
      "no-claim",
    );
    // Its own claim works as anyone's does, and only the owner's confirmation completes it.
    assert.deepEqual(
      shape(s.claims.report(s.caller("lead"), { claim: mine.claim, note: "working" })),
      shape(s.claims.report(s.caller("plain"), { claim: theirs.claim, note: "working" })),
    );
    assert.deepEqual(
      shape(s.claims.release(s.caller("lead"), { claim: mine.claim, reason: "handing back" })),
      shape(s.claims.release(s.caller("plain"), { claim: theirs.claim, reason: "handing back" })),
    );
    assert.equal(s.ws.task("e")?.status, "open");
    // Claiming, reporting and releasing read no designation and write none.
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations WHERE state = 'live'"), 2);
    assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE designation IS NOT NULL AND action NOT IN ('designate')"), 0);
    // Ending the designations ends no claim and closes no request.
    const held = s.claims.claim(s.caller("lead"), "e") as unknown as { claim: string };
    const cards = s.count("SELECT count(*) AS n FROM work_claim_requests WHERE state = 'pending'");
    for (const d of s.db.prepare("SELECT id FROM work_designations WHERE state = 'live'").all() as Array<{ id: string }>) s.claims.removeDesignation(d.id);
    assert.equal((s.db.prepare("SELECT state FROM work_claims WHERE id = ?").get(held.claim) as { state: string }).state, "active");
    assert.equal(s.count("SELECT count(*) AS n FROM work_claim_requests WHERE state = 'pending'"), cards);
    assert.equal(s.claims.report(s.caller("lead"), { claim: held.claim, note: "still mine" }).ok, true);
  } finally {
    s.done();
  }
});

test("an owner's approval still treats a requester it can't confirm as not eligible, as before", async () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "ask" });
    const card = s.claims.claim(s.caller("one"), "a") as unknown as { request: string };
    s.listing.set("one", "unknown");
    assert.deepEqual(await s.claims.decideRequest(card.request, true), { state: "stale", reason: "session-ineligible" });
  } finally {
    s.done();
  }
});

// ---- retention ----

test("housekeeping reads run history once for all expired designations and only when a task doesn't already keep them", async () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    s.ws.create([task("a")]);
    const event = s.db.prepare("INSERT INTO main.team_run_events(run, action, actor, detail, at) VALUES ('run', ?, 'owner', ?, ?)");
    for (let i = 0; i < 40; i++) event.run("pause", "{}", s.now());
    let visits = 0;
    s.db.function("read_action", (action) => {
      visits++;
      return action;
    });
    // Count visits to the actual run events, independently of the query plan or the time a sweep takes.
    s.db.exec("CREATE TEMP VIEW team_run_events AS SELECT seq, run, read_action(action) AS action, actor, detail, at FROM main.team_run_events");
    const sweep = () => {
      visits = 0;
      s.claims.sweep();
      return visits;
    };
    assert.equal(sweep(), 0);
    const first = await s.designate("first", "leader");
    event.run("start", JSON.stringify({ leader: first }), s.now());
    const second = await s.designate("second", "leader");
    const unused = await s.designate("unused", "leader");
    const live = await s.designate("live", "leader");
    s.tick(UNLINKED_RETENTION_MS - 1);
    assert.equal(sweep(), 0, "no ended designation has reached the retention limit");
    const link = s.db.prepare("INSERT INTO work_events(at, action, outcome, actor, task, designation) VALUES (?, 'offer', 'pending', '{}', 'a', ?)");
    for (const id of [first, second, unused]) link.run(s.now(), id);
    s.tick(1);
    assert.equal(sweep(), 0, "the task still keeps every ended designation");
    // The later replacement and the removal of the last task reference must count even at the same clock reading.
    event.run("set-leader", JSON.stringify({ from: first, to: second }), s.now());
    s.db.prepare("DELETE FROM work_tasks WHERE id = 'a'").run();
    assert.equal(sweep(), 42);
    assert.deepEqual(
      [first, second, unused, live].map((id) => s.row(id).state),
      ["ended", "ended", undefined, "live"],
    );
    assert.deepEqual(
      [first, second, unused, live].map((id) => s.events(id).length),
      [2, 2, 0, 1],
    );
    assert.equal(s.count("SELECT count(*) AS n FROM main.team_run_events"), 42);
  } finally {
    s.done();
  }
});

test("run history keeps the original SQLite comparisons of leader and to on both leadership events", () => {
  const s = setup();
  try {
    s.claims.setSettings(P, { mode: "ask" });
    const ids = ["Exact", "exact", "Other", "42", "042", "1", "0", "null", "ignored", '{"a":7}', '["item"]'];
    for (const id of ids) {
      rawDesignation(s, { id, session: "claude:one", role: "reviewer", label: "Reviewer", actions: '["review"]', exclusive: 0 });
      s.claims.removeDesignation(id);
    }
    const event = s.db.prepare("INSERT INTO team_run_events(run, action, actor, detail, at) VALUES ('run', ?, 'owner', ?, ?)");
    assert.throws(() => event.run("start", "{", s.now()), /CHECK constraint/);
    event.run("start", '{"leader":"Exact","to":"Other"}', s.now());
    event.run("set-leader", '{"leader":42,"to":false}', s.now());
    event.run("start", '{"leader":true,"to":null}', s.now());
    event.run("set-leader", '{"leader":{"a":7},"to":["item"]}', s.now());
    event.run("set-leader", "{}", s.now());
    event.run("pause", '{"leader":"ignored"}', s.now());
    s.tick(UNLINKED_RETENTION_MS);
    s.claims.sweep();
    assert.deepEqual(
      ids.filter((id) => s.row(id).state),
      ["Exact", "Other", "42", "1", "0", '{"a":7}', '["item"]'],
    );
  } finally {
    s.done();
  }
});

test("housekeeping never removes a live designation; an ended one stays while a kept task's event refers to it, and otherwise for 90 days", async () => {
  const s = setup();
  try {
    s.ws.create([task("a")]);
    s.claims.setSettings(P, { mode: "ask" });
    s.claims.setSettings(OTHER, { mode: "ask" });
    s.placement.set("ws-far", OTHER);
    s.placement.set("ws-near", OTHER);
    const live = await s.designate("one", "leader");
    const unlinked = await s.designate("two", "reviewer");
    const linked = await s.designate("three", "reviewer");
    const off = await s.designate("far", "reviewer", OTHER);
    const offLinked = await s.designate("near", "reviewer", OTHER);
    // A kept task's event refers to a designation, as a designated write will record it.
    const refer = (designation: string) =>
      s.db
        .prepare(`INSERT INTO work_events(at, action, outcome, actor, task, designation) VALUES (?, 'offer', 'pending', '{"kind":"owner"}', 'a', ?)`)
        .run(s.now(), designation);
    refer(linked);
    refer(offLinked);
    s.claims.removeDesignation(unlinked);
    s.claims.removeDesignation(linked);
    const { decision } = s.claims.setSettings(OTHER, { mode: "off" });
    const ownEvents = (id: string) => s.count("SELECT count(*) AS n FROM work_events WHERE task IS NULL AND designation = ?", id);
    const exists = (id: string) => s.count("SELECT count(*) AS n FROM work_designations WHERE id = ?", id) === 1;
    const decisionKept = () => s.count("SELECT count(*) AS n FROM work_policy_decisions WHERE id = ?", decision) === 1;
    // Storage refuses deleting what must be kept, whatever housekeeping does.
    assert.throws(() => s.db.prepare("DELETE FROM work_designations WHERE id = ?").run(live), /kept while it is live/);
    assert.throws(() => s.db.prepare("DELETE FROM work_designations WHERE id = ?").run(linked), /while a task's history refers to it/);
    assert.throws(() => s.db.prepare("DELETE FROM work_events WHERE designation = ? AND task IS NULL").run(unlinked), /kept as long as the designation/);
    // Just inside 90 days, everything is still there.
    s.tick(UNLINKED_RETENTION_MS - 1);
    s.claims.sweep();
    assert.deepEqual([live, unlinked, linked, off, offLinked].map(exists), [true, true, true, true, true]);
    assert.deepEqual([ownEvents(unlinked), ownEvents(off)], [2, 2]);
    // At 90 days: the unlinked ended ones go, with their own events. The live one and the linked ones stay, with theirs.
    s.tick(1);
    s.claims.sweep();
    assert.deepEqual([live, unlinked, linked, off, offLinked].map(exists), [true, false, true, false, true]);
    assert.deepEqual([ownEvents(live), ownEvents(unlinked), ownEvents(linked), ownEvents(off), ownEvents(offLinked)], [1, 0, 2, 0, 2]);
    // The ids housekeeping removed are still used up: no designation is ever made with one again.
    assert.equal(s.count("SELECT count(*) AS n FROM work_designation_ids WHERE id IN (?, ?)", unlinked, off), 2);
    for (const id of [unlinked, off])
      for (const verb of ["INSERT", "INSERT OR REPLACE"])
        assert.throws(
          () =>
            s.db
              .prepare(
                `${verb} INTO work_designations(id, project, session, integration, role, label, schema, actions, exclusive, state, created_at)
                 VALUES (?, ?, 'claude:again', 'claude', 'reviewer', 'Reviewer', 'role/1', '["review"]', 0, 'live', 0)`,
              )
              .run(id, P),
          /never reused/,
          `${verb} ${id}`,
        );
    // The policy decision that ended a kept designation is kept with it, and so is that decision's own event.
    assert.equal(decisionKept(), true);
    assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE action = 'policy' AND decision = ?", decision), 1);
    // Much later the live one is still there, never having been used.
    s.tick(10 * UNLINKED_RETENTION_MS);
    s.claims.sweep();
    assert.deepEqual([live, linked, offLinked].map(exists), [true, true, true]);
    assert.equal(s.row(live).state, "live");
    // When the task goes, its events go with it, and nothing refers to those designations any more.
    s.db.prepare("DELETE FROM work_tasks WHERE id = 'a'").run();
    s.claims.sweep();
    assert.deepEqual([live, linked, offLinked].map(exists), [true, false, false]);
    assert.deepEqual([ownEvents(linked), ownEvents(offLinked), decisionKept()], [0, 0, false]);
    assert.equal(s.count("SELECT count(*) AS n FROM work_events WHERE decision = ?", decision), 0);
    assert.deepEqual(s.events(live), ["designate/live//owner"]);
  } finally {
    s.done();
  }
});

// ---- upgrade ----

test("upgrading a version-19 ledger that has tasks, claims and events keeps them all and adds designations", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-roles-upgrade-"));
  const db = new DatabaseSync(join(dir, "ledger.db"));
  try {
    // As openDb does, with the version-1 tables the migrations refer to.
    db.exec(
      "PRAGMA recursive_triggers = ON; CREATE TABLE sessions(key TEXT PRIMARY KEY); CREATE TABLE files(agent TEXT,offset INTEGER,size INTEGER,mtime INTEGER,state TEXT)",
    );
    migrate(
      db,
      MIGRATIONS.filter((m) => m.version < DESIGNATIONS_MIGRATION),
    );
    assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, DESIGNATIONS_MIGRATION - 1);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'work_designations'").get(), undefined);
    // A ledger in use before the upgrade: a project's setting, tasks, an active and an ended claim, a note, a pending
    // request, a proposal, a refusal's record, and their events.
    new WorkingState(db).create([task("a"), task("b"), task("c")], 100);
    db.exec(`
      INSERT INTO work_project_settings(project, mode, acceptance, limits, updated_at) VALUES ('${P}', 'allow', 'owner', '{"claimsPerSession":5}', 100);
      INSERT INTO work_policy_decisions(id, project, old_mode, new_mode, at) VALUES ('d1', '${P}', 'off', 'allow', 100);
      INSERT INTO work_claims(id, task, project, session, integration, principal, trust, basis, state, progress, notes, acquired_at, renewed_at)
        VALUES ('c1', 'a', '${P}', 'claude:one', 'claude', '{"kind":"agent-session","agent":"claude","sessionId":"one","workspace":"ws-one","evidence":[],"trust":"corroborated"}', 'corroborated', 'allow-corroborated', 'active', 'in_progress', 1, 200, 999000);
      INSERT INTO work_claims(id, task, project, session, integration, principal, trust, basis, state, progress, reason, release_reason, acquired_at, renewed_at, ended_at)
        VALUES ('c0', 'b', '${P}', 'claude:two', 'claude', '{}', 'corroborated', 'allow-corroborated', 'released', 'in_progress', 'released', 'later', 150, 150, 160);
      INSERT INTO work_claim_notes(claim, seq, at, text, progress, blocker) VALUES ('c1', 1, 210, 'first note', NULL, NULL);
      INSERT INTO work_proposals(id, claim, task, revision, evidence, state, at) VALUES ('p1', 'c1', 'a', 1, '[{"label":"PR","ref":"#1"}]', 'pending', 220);
      INSERT INTO work_claim_requests(id, task, project, revision, terms, session, integration, principal, trust, state, created_at, expires_at)
        VALUES ('r1', 'c', '${P}', 1, '{}', 'codex:x', 'codex', '{"kind":"agent-session","agent":"codex","sessionId":"x","workspace":"ws-x","evidence":[],"trust":"routing"}', 'routing', 'pending', 230, 99999999);
      INSERT INTO work_agent_requests(session, request, operation, digest, task, outcome, at) VALUES ('claude:one', 'k1', 'claim', 'x', 'a', '{"ok":true}', 200);
      INSERT INTO work_events(at, action, outcome, reason, actor, request, task, revision, claim, card, proposal, decision) VALUES
        (100, 'policy', 'off->allow', NULL, '{"kind":"owner"}', NULL, NULL, NULL, NULL, NULL, NULL, 'd1'),
        (200, 'claim', 'active', NULL, '{"kind":"session","session":"claude:one","integration":"claude","trust":"corroborated"}', 'k1', 'a', 1, 'c1', NULL, NULL, NULL),
        (220, 'propose', 'pending', NULL, '{"kind":"session","session":"claude:one","integration":"claude","trust":"corroborated"}', 'k2', 'a', 1, 'c1', NULL, 'p1', NULL),
        (240, 'claim', 'refused', 'not-in-view', '{"kind":"session","session":"claude:one","integration":"claude","trust":"corroborated"}', 'k3', NULL, NULL, NULL, NULL, NULL, NULL);
    `);
    const tables = ["work_tasks", "work_task_history", "work_project_settings", "work_policy_decisions", "work_claims", "work_claim_notes", "work_proposals"];
    tables.push("work_claim_requests", "work_agent_requests", "work_events", "audit_log");
    const snapshot = () => Object.fromEntries(tables.map((t) => [t, JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).all())]));
    const before = snapshot();
    const eventColumns = () => (db.prepare("PRAGMA table_info(work_events)").all() as Array<{ name: string }>).map((c) => c.name);
    assert.equal(eventColumns().includes("designation"), false);
    // What acts when a revocation is recorded: the knowledge layer's access epoch, and working state's one trigger.
    const onRevocation = () =>
      db
        .prepare(
          "SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'agent_access_revocations' AND sql LIKE '% AFTER INSERT ON %' ORDER BY name",
        )
        .all() as Array<{
        name: string;
        sql: string;
      }>;
    const before19 = onRevocation();
    assert.deepEqual(
      before19.map((t) => t.name),
      ["knowledge_access_revoked", "work_access_revoked"],
    );
    // Migration 18 still creates, to the letter, the trigger that ledgers at versions 18 and 19 hold.
    assert.equal(createHash("sha256").update(before19[1].sql).digest("hex"), "69ec0aa0d59895ebdf64f6be7c08700ca4e8710dbe5acd5603458b67b07e0108");

    assert.deepEqual(
      migrate(
        db,
        MIGRATIONS.filter((m) => m.version <= DESIGNATIONS_MIGRATION),
      ),
      [DESIGNATIONS_MIGRATION],
    );
    // Every existing row is as it was; events gained an empty designation column and nothing else.
    const after = snapshot();
    for (const t of tables) if (t !== "work_events") assert.equal(after[t], before[t], t);
    assert.equal(eventColumns().at(-1), "designation");
    const eventsAfter = db.prepare("SELECT * FROM work_events ORDER BY seq").all() as Array<Record<string, unknown>>;
    assert.ok(eventsAfter.every((e) => e.designation === null));
    assert.equal(JSON.stringify(eventsAfter.map(({ designation: _none, ...rest }) => rest)), before.work_events);
    assert.equal((db.prepare("SELECT count(*) AS n FROM work_designations").get() as { n: number }).n, 0);
    // The migration names no role and no id: the engine records its templates when it starts on the ledger.
    assert.equal((db.prepare("SELECT count(*) AS n FROM work_roles").get() as { n: number }).n, 0);
    assert.equal((db.prepare("SELECT count(*) AS n FROM work_designation_ids").get() as { n: number }).n, 0);
    // Still exactly one working-state trigger on a revocation, beside the epoch's, which is untouched: SQLite orders
    // nothing between two. It is migration 18's statements, whole and first, and then the designations' ending.
    const after20 = onRevocation();
    assert.deepEqual(
      after20.map((t) => t.name),
      ["knowledge_access_revoked", "work_access_revoked"],
    );
    assert.equal(after20[0].sql, before19[0].sql);
    const body = (sql: string) => sql.slice(sql.indexOf(" BEGIN") + " BEGIN".length, sql.lastIndexOf("END"));
    assert.ok(body(after20[1].sql).startsWith(body(before19[1].sql).trimEnd()));
    assert.match(
      body(after20[1].sql).slice(body(before19[1].sql).trimEnd().length),
      /^\s*INSERT INTO work_events\(at, action, outcome, reason, actor, designation\)/,
    );
    // The guards of migration 18 still hold on the upgraded tables.
    assert.throws(() => db.prepare("UPDATE work_events SET outcome = 'x'").run(), /append-only/);
    assert.throws(() => db.prepare("UPDATE work_claims SET state = 'active' WHERE id = 'c0'").run(), /stays ended/);

    // The rest of the schema, then the engine on the upgraded ledger: the old records read as before, and the new
    // decisions work beside them.
    migrate(db);
    let now = 1_000_000;
    const access = new AgentAccess(db);
    const claims = new WorkClaims(db, new WorkingState(db), {
      access,
      projectOf: (workspace) => (workspace ? P : null),
      sessionNow: async (p) => ({ workspace: `ws-${p.sessionId}` }),
      clock: () => now,
    });
    const one: AgentCaller = {
      principal: { kind: "agent-session", agent: "claude", sessionId: "one", workspace: "ws-one", evidence: [], trust: "corroborated" },
      integration: "claude",
      request: "after-1",
    };
    assert.equal((db.prepare("SELECT count(*) AS n FROM work_roles").get() as { n: number }).n, roleTemplates().length);
    // The existing project's setting, written before the upgrade, is guarded like any other from now on.
    assert.throws(() => db.prepare("UPDATE work_project_settings SET project = 'C:\\moved'").run(), /stays with its project/);
    const view = claims.view(one);
    assert.deepEqual(
      view.tasks.map((t) => [t.id, t.column]),
      [
        ["a", "in_progress"],
        ["b", "ready"],
        ["c", "ready"],
      ],
    );
    assert.deepEqual(view.designations, []);
    const board = claims.board();
    assert.deepEqual([board.tasks[0].claim?.id, board.tasks[0].proposal?.id, board.tasks[2].requests.length, board.designations.length], ["c1", "p1", 1, 0]);
    assert.equal(claims.report({ ...one, request: "after-2" }, { claim: "c1", note: "after the upgrade" }).ok, true);
    const { designation } = await claims.designate(P, "claude:one", "leader");
    assert.equal(grantFor({ db, claims }, one, P, designation, "offer").id, designation);
    assert.deepEqual(
      claims.view(one).designations.map((d) => d.id),
      [designation],
    );
    // One revocation now ends the old claim and the new designation, each by its own migration's trigger.
    now += 10;
    access.revoke({ kind: "session", agent: "claude", sessionId: "one" }, null, now);
    assert.equal((db.prepare("SELECT state FROM work_claims WHERE id = 'c1'").get() as { state: string }).state, "revoked");
    const ended = db.prepare("SELECT state, reason FROM work_designations WHERE id = ?").get(designation) as { state: string; reason: string };
    assert.deepEqual({ ...ended }, { state: "ended", reason: "revoked" });
    // The pending request of another integration's session is untouched.
    assert.equal((db.prepare("SELECT state FROM work_claim_requests WHERE id = 'r1'").get() as { state: string }).state, "pending");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the owner's board, and the route ----

test("the board carries the role templates, every live designation and each project's newest ended few, with what the session could do at the trust last seen", async () => {
  const s = setup();
  try {
    // The task records' own board knows no designations.
    assert.deepEqual([s.ws.board().roles, s.ws.board().designations], [[], []]);
    // Team is off in every project here, so the picker gets the roles that need no Team (test/team-leader-view.test.ts
    // holds the rest: a Team role is listed once a project has Team on).
    assert.deepEqual(
      s.claims.board().roles,
      roleTemplates().filter((r) => !r.team),
    );
    assert.deepEqual(s.claims.board().designations, []);
    s.claims.setSettings(P, { mode: "ask" });
    s.claims.setSettings(OTHER, { mode: "ask" });
    s.placement.set("ws-far", OTHER);
    const leader = await s.designate("one", "leader");
    const created = s.now();
    s.tick(1);
    const reviewer = await s.designate("two", "reviewer");
    const elsewhere = await s.designate("far", "leader", OTHER);
    // Five reviewers come and go in this project: the board keeps the newest three.
    const gone: string[] = [];
    for (const session of ["e1", "e2", "e3", "e4", "e5"]) {
      s.tick(1);
      const id = await s.designate(session, "reviewer");
      s.tick(1);
      s.claims.removeDesignation(id);
      gone.push(id);
    }
    const shown = (project: string, state: string) =>
      s.claims
        .board()
        .designations.filter((d) => d.project === project && d.state === state)
        .map((d) => d.id);
    assert.deepEqual(shown(P, "live"), [leader, reviewer]);
    assert.deepEqual(shown(P, "ended"), [gone[4], gone[3], gone[2]]);
    assert.deepEqual([shown(OTHER, "live"), shown(OTHER, "ended")], [[elsewhere], []]);
    const view = (id: string) => s.claims.board().designations.find((d) => d.id === id) as DesignationView;
    // Not seen yet: whether it could act isn't known.
    assert.deepEqual(view(leader), {
      id: leader,
      project: P,
      session: "claude:one",
      role: "leader",
      label: "Leader",
      actions: [{ action: "offer", requires: "corroborated", usable: null }],
      state: "live",
      reason: null,
      createdAt: created,
      endedAt: null,
      lastSeenAt: null,
      lastTrust: null,
    });
    // Seen at routing level: the board can say it can't act as leader yet. A reviewer at routing level can review.
    s.tick(1);
    s.claims.view(s.caller("one", { trust: "routing" }));
    s.claims.view(s.caller("two", { trust: "routing" }));
    assert.deepEqual(
      [view(leader).actions, view(leader).lastSeenAt, view(leader).lastTrust],
      [[{ action: "offer", requires: "corroborated", usable: false }], s.now(), "routing"],
    );
    assert.deepEqual(view(reviewer).actions, [{ action: "review", requires: "routing", usable: true }]);
    s.claims.view(s.caller("one"));
    assert.deepEqual([view(leader).actions[0].usable, view(leader).lastTrust], [true, "corroborated"]);
    // An ended one says why and when, and that it can't be used.
    const last = view(gone[4]);
    assert.deepEqual(
      [last.state, last.reason, last.endedAt, last.actions],
      ["ended", "removed", s.now() - 1, [{ action: "review", requires: "routing", usable: false }]],
    );
    // Replaced and switched off, each with its reason.
    s.tick(1);
    const next = await s.designate("three", "leader");
    assert.deepEqual([view(leader).state, view(leader).reason, view(next).state], ["ended", "replaced", "live"]);
    s.claims.setSettings(OTHER, { mode: "off" });
    assert.deepEqual([view(elsewhere).state, view(elsewhere).reason], ["ended", "project-off"]);
  } finally {
    s.done();
  }
});

test("the workbench route: the owner designates and removes through it; a refusal is a 409 with its message, and an unknown action a 400", async (t) => {
  const s = setup();
  const { server, base } = await serveWorkbench({ db: s.db, dataDir: tempDir(t, "ac-roles-http-"), workingState: s.ws, workClaims: s.claims });
  const post = async (body: unknown, init: RequestInit = wb()) => {
    const res = await fetch(`${base}/api/v1/working-state/designations`, {
      ...init,
      method: "POST",
      headers: { ...(init.headers as Record<string, string>), "content-type": "application/json", origin: base },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { ok?: boolean; error?: string; result?: Record<string, unknown> } };
  };
  try {
    s.claims.setSettings(P, { mode: "ask" });
    s.placement.set("ws-one", P);
    // Without the workbench's credential nothing is designated.
    assert.equal((await post({ action: "designate", project: P, session: "claude:one", role: "leader" }, {})).status, 401);
    assert.equal(s.count("SELECT count(*) AS n FROM work_designations"), 0);
    const made = await post({ action: "designate", project: P, session: "claude:one", role: "leader" });
    assert.equal(made.status, 200);
    const id = made.body.result?.designation as string;
    assert.deepEqual(made.body, { ok: true, result: { state: "live", designation: id, replaced: [] } });
    const board = (await (await fetch(`${base}/api/v1/working-state/board`, wb())).json()) as { roles: unknown[]; designations: DesignationView[] };
    assert.deepEqual(
      board.designations.map((d) => [d.id, d.session, d.role, d.state]),
      [[id, "claude:one", "leader", "live"]],
    );
    // Team is off here: the roles that need no Team.
    assert.deepEqual(
      board.roles,
      roleTemplates().filter((r) => !r.team),
    );
    const again = await post({ action: "designate", project: P, session: "claude:one", role: "leader" });
    assert.deepEqual([again.status, again.body.error], [409, "That session already has this role in this project."]);
    assert.equal((await post({ action: "designate", project: P, session: "claude:one", role: "owner" })).status, 409);
    assert.equal((await post({ action: "designate", project: OTHER, session: "claude:one", role: "reviewer" })).status, 409);
    for (const body of [{ action: "promote", designation: id }, { designation: id }, null, "designate"]) assert.equal((await post(body)).status, 400);
    assert.equal((await post({ action: "remove", designation: "missing" })).status, 409);
    assert.deepEqual((await post({ action: "remove", designation: id })).body, { ok: true, result: { state: "ended" } });
    assert.deepEqual((await post({ action: "remove", designation: id })).body, { ok: true, result: { state: "ended", reason: "designation-ended" } });
    assert.equal(s.row(id).reason, "removed");
    // The sessions the owner could designate in a project, as the engine places them: the owner's to read, by GET.
    s.listed.push(
      { agent: "claude", sessionId: "one", workspace: "ws-one", title: "First" },
      { agent: "claude", sessionId: "far", workspace: "ws-far", title: "Elsewhere" },
    );
    s.placement.set("ws-far", OTHER);
    const candidates = async (query: string, init: RequestInit = wb()) => {
      const res = await fetch(`${base}/api/v1/working-state/designations/candidates${query}`, init);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    };
    assert.deepEqual(await candidates(`?project=${encodeURIComponent(P)}`), {
      status: 200,
      body: { project: P, candidates: [{ session: "claude:one", agent: "claude", title: "First" }] },
    });
    assert.deepEqual((await candidates(`?project=${encodeURIComponent(OTHER)}`)).body.candidates, [
      { session: "claude:far", agent: "claude", title: "Elsewhere" },
    ]);
    assert.equal((await candidates("")).status, 400);
    assert.equal((await candidates("?project=")).status, 400);
    assert.equal((await candidates(`?project=${encodeURIComponent(P)}`, {})).status, 401);
    // It is a read: a POST there is no route.
    const posted = await fetch(`${base}/api/v1/working-state/designations/candidates?project=${encodeURIComponent(P)}`, {
      ...wb(),
      method: "POST",
      headers: { ...(wb().headers as Record<string, string>), "content-type": "application/json", origin: base },
      body: "{}",
    });
    assert.equal(posted.status, 404);
  } finally {
    await new Promise((ok) => server.close(ok));
    s.done();
  }
});
