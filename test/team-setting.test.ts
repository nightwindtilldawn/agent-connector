// Team, milestone 0 (docs/adr/0007-team-coordination-loop.md, docs/team.md): the per-project team setting. It is off
// unless the owner changes it, it is changed only by the owner's settings decision, and nothing acts on it yet: these
// tests hold that a project set to ask is decided exactly as one left off.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { TEAM_MODES } from "../src/api-types.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { Integrations } from "../src/messaging/integration.ts";
import type { AgentSessionPrincipal, TrustLevel } from "../src/messaging/principal.ts";
import { MIGRATIONS, migrate, SCHEMA_VERSION } from "../src/migrations.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { type AgentCaller, WorkClaims } from "../src/working-claims.ts";
import { workingStateTools } from "../src/working-claims-tools.ts";
import { WorkingState } from "../src/working-state.ts";
import { freePort, WORKBENCH_INSTANCE, WORKBENCH_KEY, wb } from "./workbench-client.ts";

const P = "C:\\work\\p";
const TEAM = MIGRATIONS.find((m) => m.description.startsWith("Team: the per-project team setting"))!;

function setup(db = openDb(":memory:")) {
  const ws = new WorkingState(db);
  const access = new AgentAccess(db);
  const claims = new WorkClaims(db, ws, {
    access,
    projectOf: (w) => (w?.startsWith("p/") ? P : null),
    sessionNow: async (p) => ({ workspace: `p/${p.sessionId}` }),
    clock: () => 1_000_000,
  });
  let requests = 0;
  const caller = (session: string, trust: TrustLevel = "corroborated"): AgentCaller => {
    const principal: AgentSessionPrincipal = { kind: "agent-session", agent: "claude", sessionId: session, workspace: `p/${session}`, evidence: [], trust };
    return { principal, integration: "claude", request: `r${++requests}` };
  };
  const task = (id: string) => ws.create([{ id, title: `Task ${id}`, objective: `Do ${id}.`, acceptance: [`${id} works`], project: P }]);
  const decisions = () =>
    (
      db.prepare("SELECT old_mode, new_mode, changes FROM work_policy_decisions ORDER BY at, rowid").all() as Array<{
        old_mode: string;
        new_mode: string;
        changes: string;
      }>
    ).map((d) => ({ ...d, changes: JSON.parse(d.changes) }));
  return { db, ws, claims, caller, task, decisions };
}

test("the team setting is off for a project nobody set, and for one set before Team existed", () => {
  const s = setup();
  assert.equal(s.claims.settings(P).team, "off");
  s.claims.setSettings(P, { mode: "ask" });
  assert.equal(s.claims.settings(P).team, "off");
  assert.equal(s.claims.board().projects.find((p) => p.project === P)?.team, "off");
  assert.deepEqual([...TEAM_MODES], ["off", "ask", "auto"]);
});

test("the owner turns Team on and off in a settings decision that records the old and new value, and changes nothing else", () => {
  const s = setup();
  s.claims.setSettings(P, { mode: "ask", offers: "designated" });
  const on = s.claims.setSettings(P, { team: "ask" });
  assert.equal(on.team, "ask");
  assert.deepEqual([on.mode, on.offers, on.acceptance, on.reviewSeparation, on.reviewTrust], ["ask", "designated", "owner", "session", "corroborated"]);
  // A change of another setting keeps it.
  assert.equal(s.claims.setSettings(P, { reviewTrust: "routing" }).team, "ask");
  const off = s.claims.setSettings(P, { team: "off" });
  assert.equal(off.team, "off");
  assert.deepEqual(
    s.decisions().map((d) => d.changes),
    [
      { mode: ["off", "ask"], offers: ["owner", "designated"] },
      { team: ["off", "ask"] },
      { reviewTrust: ["corroborated", "routing"] },
      { team: ["ask", "off"] },
    ],
  );
  // The mode columns say the mode didn't move.
  assert.deepEqual(
    s
      .decisions()
      .slice(1)
      .map((d) => [d.old_mode, d.new_mode]),
    [
      ["ask", "ask"],
      ["ask", "ask"],
      ["ask", "ask"],
    ],
  );
});

test("a word that isn't a team mode is refused, auto is refused until it is built, and a refusal writes nothing", () => {
  const s = setup();
  s.claims.setSettings(P, { mode: "ask" });
  // Null is a setting the request doesn't name, as for every other setting: it keeps its value.
  assert.equal(s.claims.setSettings(P, { team: null }).team, "off");
  const before = s.decisions().length;
  for (const bad of ["on", "allow", "", 1, true, ["ask"]])
    assert.throws(() => s.claims.setSettings(P, { team: bad }), /team must be one of off, ask, auto/, `team: ${JSON.stringify(bad)}`);
  assert.throws(() => s.claims.setSettings(P, { team: "auto" }), /can't be set to auto yet/);
  // Refused together with a valid change: neither is written.
  assert.throws(() => s.claims.setSettings(P, { mode: "allow", team: "auto" }), /can't be set to auto yet/);
  assert.equal(s.decisions().length, before);
  assert.deepEqual([s.claims.settings(P).team, s.claims.settings(P).mode], ["off", "ask"]);
});

test("storage holds the setting to its three words", () => {
  const s = setup();
  s.claims.setSettings(P, { team: "ask" });
  assert.throws(() => s.db.prepare("UPDATE work_project_settings SET team = 'on' WHERE project = ?").run(P), /CHECK constraint failed/);
  assert.throws(() => s.db.prepare("UPDATE work_project_settings SET team = NULL WHERE project = ?").run(P), /NOT NULL constraint failed/);
  assert.equal(s.claims.settings(P).team, "ask");
});

test("with nothing built on it, a project set to ask is decided exactly as one left off, through the tools agents call", async () => {
  const ids = (value: unknown) =>
    JSON.parse(
      JSON.stringify(value, (k, v) =>
        (k === "id" || k === "request") && typeof v === "string" && v.length > 20
          ? "<id>"
          : k === "request" && v && typeof v === "object"
            ? { ...v, id: "<id>" }
            : v,
      ),
    );
  const through = async (team: "off" | "ask") => {
    const s = setup();
    s.claims.setSettings(P, { mode: "ask", team });
    s.task("a");
    // The tools as a client is given them: a tool that isn't offered now (AgentTool.listed) is in no list. With no
    // Team module built on the claims, as here, none is added whatever the setting.
    const registry = new AgentTools();
    for (const tool of workingStateTools(s.claims)) registry.register(tool);
    const tools = new Map(registry.list().map((t) => [t.name, registry.get(t.name)!]));
    let key = 0;
    /** One call through a tool's own handler, as the relay's dispatcher makes it. */
    const call = (name: string, args: Record<string, unknown>) => {
      const tool = tools.get(name)!;
      const base = {
        principal: s.caller("w", "routing").principal,
        integration: "claude",
        args,
        idempotencyKey: `k${++key}`,
        meta: undefined,
        grantExpiresAt: 0,
      };
      return tool.run(base as Parameters<typeof tool.run>[0]);
    };
    // Under Ask a claim still waits for the owner's card, Team or not (D4b holds until a plan is approved).
    const claimed = ids(await call("claim_task", { task: "a" }));
    const listed = ids(await call("list_tasks", {}));
    return {
      claimed,
      listed,
      // Everything a client is told about each tool: its name, words, arguments and the trust it needs.
      declared: [...tools.values()].map((t) => ({
        name: t.name,
        description: t.description,
        guidance: t.guidance ?? null,
        inputSchema: t.inputSchema,
        requiredTrust: t.requiredTrust,
      })),
      cards: Number((s.db.prepare("SELECT COUNT(*) AS n FROM work_claim_requests WHERE state = 'pending'").get() as { n: number }).n),
      claims: Number((s.db.prepare("SELECT COUNT(*) AS n FROM work_claims").get() as { n: number }).n),
    };
  };
  const off = await through("off");
  const ask = await through("ask");
  assert.deepEqual(ask, off);
  assert.deepEqual([off.cards, off.claims], [1, 0]);
  // No tool's answer or argument shows or takes the setting.
  assert.ok(Array.isArray(ask.listed.tasks) && ask.listed.tasks.length === 1, "list_tasks answered with the task");
  for (const text of [JSON.stringify(ask.listed), JSON.stringify(ask.claimed), JSON.stringify(ask.declared.map((d) => d.inputSchema))])
    assert.ok(!/"team"/i.test(text), "no tool carries a team field");
  // And nothing a client is told about a tool mentions Team, whatever the setting: nothing is built for an agent yet.
  for (const d of ask.declared)
    for (const text of [d.name, d.description, d.guidance ?? "", JSON.stringify(d.inputSchema)])
      assert.ok(!/\bteams?\b|wake-?ups?\b|propose_plan|\bturn limit/i.test(text), `${d.name} says nothing about Team`);
});

test("upgrading a ledger from before Team keeps every project's settings and triggers, and reads each as off", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ac-team-upgrade-"));
  const before = MIGRATIONS.filter((m) => m.version < TEAM.version);
  const old = openDb(join(dir, "ledger.db"), before);
  t.after(() => {
    if (old.isOpen) old.close();
    rmSync(dir, { recursive: true, force: true });
  });
  // Written as the earlier version wrote them: this version's code reads the new column, so it can't write an old ledger.
  const put = old.prepare(
    "INSERT INTO work_project_settings(project, mode, acceptance, offers, review_separation, review_trust, limits, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  put.run(P, "allow", "owner-after-review", "designated", "integration", "routing", JSON.stringify({ claimsPerSession: 5 }), 900_000);
  put.run("C:\\work\\q", "ask", "owner", "owner", "session", "corroborated", "{}", 900_001);
  const triggers = (db: typeof old) =>
    db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all() as Array<{ name: string; sql: string }>;
  const rows = (db: typeof old) =>
    db
      .prepare("SELECT project, mode, acceptance, offers, review_separation, review_trust, limits, updated_at FROM work_project_settings ORDER BY project")
      .all();
  const keptTriggers = triggers(old);
  const keptRows = rows(old);
  assert.equal(Number((old.prepare("PRAGMA user_version").get() as { user_version: number }).user_version), TEAM.version - 1);
  // This migration alone: the rows and every trigger are as they were, word for word.
  assert.deepEqual(
    migrate(
      old,
      MIGRATIONS.filter((m) => m.version <= TEAM.version),
    ),
    [TEAM.version],
  );
  assert.deepEqual(rows(old), keptRows);
  assert.deepEqual(triggers(old), keptTriggers);
  assert.ok(keptTriggers.length > 0);
  // And through every later migration: the rows stay, and no trigger the ledger had is changed or dropped.
  // Later migrations may add their own.
  migrate(old);
  assert.deepEqual(rows(old), keptRows);
  const later = new Map(triggers(old).map((g) => [g.name, g.sql]));
  for (const g of keptTriggers) assert.equal(later.get(g.name), g.sql, `trigger ${g.name} is kept unchanged`);
  assert.deepEqual(
    (old.prepare("SELECT project, team FROM work_project_settings ORDER BY project").all() as Array<{ project: string; team: string }>).map((r) => r.team),
    ["off", "off"],
  );
  assert.ok(SCHEMA_VERSION >= TEAM.version);
  // The upgraded ledger takes the setting like a new one.
  assert.equal(setup(old).claims.setSettings(P, { team: "ask" }).team, "ask");
});

test("the workbench route: the owner sets team with the project's other settings, and a refusal says why", async (t) => {
  const s = setup();
  const port = await freePort();
  const dataDir = mkdtempSync(join(tmpdir(), "ac-team-http-"));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const server = startServer({
    db: s.db,
    engine: new Engine(s.db, []),
    requests: new Requests(),
    webDir: join(tmpdir(), "ac-team-no-web"),
    dataDir,
    port,
    integrations: new Integrations(),
    workingState: s.ws,
    workClaims: s.claims,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await new Promise((done) => server.once("listening", done));
  const base = `http://127.0.0.1:${port}`;
  const post = async (body: unknown) => {
    const init = wb();
    const res = await fetch(`${base}/api/v1/working-state/projects`, {
      ...init,
      method: "POST",
      headers: { ...(init.headers as Record<string, string>), "content-type": "application/json", origin: base },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { ok?: boolean; error?: string; result?: Record<string, unknown> } };
  };
  try {
    const set = await post({ project: P, mode: "ask", team: "ask" });
    assert.deepEqual([set.status, set.body.result?.mode, set.body.result?.team], [200, "ask", "ask"]);
    const kept = await post({ project: P, mode: "allow" });
    assert.deepEqual([kept.status, kept.body.result?.mode, kept.body.result?.team], [200, "allow", "ask"]);
    for (const stale of [{ mode: "ask", expectedMode: "off" }, { mode: "ask" }, { team: "off" }, { team: "off", expectedTeam: "off", expectedRuns: [] }]) {
      const conflict = await post({ project: P, ...stale });
      assert.equal(conflict.status, 409);
      assert.match(conflict.body.error ?? "", /review/i);
      assert.equal(s.claims.settings(P).mode, "allow");
      assert.equal(s.claims.settings(P).team, "ask");
    }
    const confirmed = await post({ project: P, mode: "ask", expectedMode: "allow", expectedClaims: [] });
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.result?.mode, "ask");
    const refused = await post({ project: P, team: "auto" });
    assert.equal(refused.status, 409);
    assert.match(refused.body.error ?? "", /can't be set to auto yet/);
    const board = (await (await fetch(`${base}/api/v1/working-state/board`, wb())).json()) as { projects: Array<{ project: string; team: string }> };
    assert.equal(board.projects.find((p) => p.project === P)?.team, "ask");
  } finally {
    await new Promise((done) => server.close(done));
  }
});
