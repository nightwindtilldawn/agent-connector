// A standing permission after a restoration allows no more than it did then, and no more than it does now
// (src/deployment/allowed.ts). Each is made by the code that makes it in the application, narrow and wide, and gone back
// to in both directions: what was widened since, and what was narrowed since.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Rule } from "../src/billing-types.ts";
import { Billing } from "../src/billing.ts";
import { type Db, openDb } from "../src/db.ts";
import { NARROWER } from "../src/deployment/allowed.ts";
import { copyLedger, tablesOf } from "../src/deployment/checkpoint.ts";
import { BARS, fingerprint, lostBetween, reconcile, ruleOf } from "../src/deployment/reconcile.ts";
import { DEFAULTS, DevelopmentProjects } from "../src/development/settings.ts";
import { ProjectTrust } from "../src/knowledge/project-trust.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { Exchanges } from "../src/messaging/exchanges.ts";
import { Projects } from "../src/messaging/projects.ts";
import { ending } from "./development-repo.ts";
import { tempDir } from "./temp-dir.ts";

const list = (db: Db, sql: string) => (db.prepare(sql).all() as object[]).map((r) => Object.values(r).join(" "));
const inside = (db: Db, work: () => void) => {
  db.exec("BEGIN");
  work();
  db.exec("COMMIT");
};
const check = (command: string) => ({ id: "tests", label: "Tests", command, minutes: 5 });
/** Runs as they are after a while: how a run begins and is counted is tested where it is done (test/team-runs.test.ts). */
const quiet = (db: Db, work: () => void) => {
  const triggers = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'team_runs'").all() as Array<{
    name: string;
    sql: string;
  }>;
  for (const { name } of triggers) db.exec(`DROP TRIGGER ${name}`);
  work();
  for (const { sql } of triggers) db.exec(sql);
};

interface Permission {
  /** Everything both have, before one is narrow and the other wide. */
  base?(db: Db): void;
  narrow(db: Db): void;
  wide(db: Db): void;
  allows(db: Db): unknown;
  /** What has to be left, whichever of the two was then. */
  left: unknown;
}
const enrolled = (db: Db) => db.exec("INSERT INTO knowledge_enrollments (id, root, enrolled_at) VALUES ('e', 'C:/e', 1)");
const trusted =
  (rules: Array<[agent: string, profile: string, read: boolean, contribute: boolean]>, mode: "manual" | "project" = "project") =>
  (db: Db) =>
    inside(db, () => {
      const at = Number(list(db, "SELECT revision FROM knowledge_trust WHERE enrollment = 'e'")[0] ?? 0);
      new ProjectTrust(db).save(
        "e",
        at,
        mode,
        rules.map(([agent, profile, read, contribute]) => ({ agent, profile, read, contribute })),
      );
    });
const develops = (change: object) => (db: Db) => {
  const projects = new DevelopmentProjects(db);
  projects.save("p", { ...DEFAULTS, ...change }, projects.of("p").revision);
};
const works = (columns: Record<string, string>) => (db: Db) => {
  db.exec("DELETE FROM work_project_settings");
  const all: Record<string, string | number> = { project: "p", updated_at: 1, limits: "{}", ...columns };
  const names = Object.keys(all);
  db.prepare(`INSERT INTO work_project_settings (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`).run(...Object.values(all));
};
const everything = { mode: "coordinate", wake: true, github: true, reruns: 2, corrections: 9, checks: [check("npm test")] };

const PERMISSIONS: Record<string, Permission> = {
  "what an agent may do with shared memory": {
    base: enrolled,
    narrow: trusted([
      ["claude", "full", true, false],
      ["codex", "full", true, false],
    ]),
    wide: trusted([
      ["claude", "full", true, true],
      ["codex", "full", true, true],
      ["grok", "full", true, true],
    ]),
    allows: (db) => [list(db, "SELECT mode FROM knowledge_trust"), list(db, "SELECT agent, can_read, contribute FROM knowledge_trust_rules ORDER BY agent")],
    left: [["project"], ["claude 1 0", "codex 1 0"]],
  },
  "whether a project is trusted at all": {
    base: enrolled,
    narrow: trusted([], "manual"),
    wide: trusted([["claude", "full", true, true]]),
    allows: (db) => [list(db, "SELECT mode FROM knowledge_trust"), list(db, "SELECT agent FROM knowledge_trust_rules")],
    left: [["manual"], []],
  },
  "one that reads and one that writes: neither was given at both times": {
    base: enrolled,
    narrow: trusted([["claude", "full", true, false]]),
    wide: trusted([["claude", "full", false, true]]),
    allows: (db) => list(db, "SELECT agent FROM knowledge_trust_rules"),
    left: [],
  },
  "a rule for another profile of the same agent": {
    base: enrolled,
    narrow: trusted([["claude", "one", true, true]]),
    wide: trusted([["claude", "another", true, true]]),
    allows: (db) => list(db, "SELECT agent FROM knowledge_trust_rules"),
    left: [],
  },
  "what a collection shares by itself": {
    narrow: (db) => db.exec("INSERT OR REPLACE INTO knowledge_read_collections VALUES ('e', 'c1', 'Notes', 'a', 0)"),
    wide: (db) => db.exec("INSERT OR REPLACE INTO knowledge_read_collections VALUES ('e', 'c2', 'Notes', 'a', 1)"),
    allows: (db) => list(db, "SELECT audience, include_new FROM knowledge_read_collections"),
    left: ["a 0"],
  },
  "a collection for another audience, with what was chosen for it": {
    base: (db) => db.exec("INSERT INTO knowledge_read_items VALUES ('e', 'i')"),
    narrow: (db) => db.exec("INSERT OR REPLACE INTO knowledge_read_collections VALUES ('e', 'c1', 'Notes', 'a', 0)"),
    wide: (db) => db.exec("INSERT OR REPLACE INTO knowledge_read_collections VALUES ('e', 'c2', 'Notes', 'b', 0)"),
    allows: (db) => [list(db, "SELECT audience FROM knowledge_read_collections"), list(db, "SELECT item FROM knowledge_read_items")],
    left: [[], []],
  },
  "the profile that may read by itself": {
    base: (db) => db.exec("INSERT OR IGNORE INTO knowledge_read_settings (singleton, accounting_key) VALUES (1, x'00')"),
    narrow: (db) => db.exec("UPDATE knowledge_read_settings SET profile = NULL, epoch = 'e1'"),
    wide: (db) => db.exec("UPDATE knowledge_read_settings SET profile = 'full', epoch = 'e2'"),
    allows: (db) => list(db, "SELECT coalesce(profile, 'none') FROM knowledge_read_settings"),
    left: ["none"],
  },
  "whether another project may answer": {
    narrow: (db) => new Projects(db).allow("a", "b", false),
    wide: (db) => new Projects(db).allow("a", "b", true),
    allows: (db) => list(db, "SELECT from_project, to_project, replies FROM agent_project_directions"),
    left: ["a b 0"],
  },
  "a folder that messages were allowed for, and another one of that name": {
    narrow: (db) => db.exec("INSERT OR REPLACE INTO agent_contact_consents VALUES ('C:/a', 'git', NULL, 'one', 'r1', 1)"),
    wide: (db) => db.exec("INSERT OR REPLACE INTO agent_contact_consents VALUES ('C:/a', 'git', NULL, 'other', 'r2', 2)"),
    allows: (db) => list(db, "SELECT root FROM agent_contact_consents"),
    left: [],
  },
  "a version that starts by itself, and another one": {
    base: (db) => db.exec(`INSERT INTO billing_policy VALUES ('grok', 0, (SELECT settings FROM billing_policy WHERE provider = ''))`),
    narrow: (db) => db.exec("INSERT OR REPLACE INTO native_startup VALUES ('grok', 'one', 'b1')"),
    wide: (db) => db.exec("INSERT OR REPLACE INTO native_startup VALUES ('grok', 'other', 'b2')"),
    allows: (db) => list(db, "SELECT selection FROM native_startup"),
    left: [],
  },
  "what development coordination does by itself": {
    narrow: develops({ ...everything, mode: "observe", wake: false, reruns: 1, corrections: 2 }),
    wide: develops(everything),
    allows: (db) => {
      const { mode, wake, github, reruns, corrections, checks } = new DevelopmentProjects(db).of("p");
      return { mode, wake, github, reruns, corrections, checks: checks.length, column: list(db, "SELECT mode FROM development_projects")[0] };
    },
    left: { mode: "observe", wake: false, github: true, reruns: 1, corrections: 2, checks: 1, column: "observe" },
  },
  "whether a project may have several runs at once": {
    narrow: (db) => db.exec("INSERT INTO team_execution VALUES ('p', 'single', 1) ON CONFLICT DO UPDATE SET mode = 'single', revision = revision + 1"),
    wide: (db) => db.exec("INSERT INTO team_execution VALUES ('p', 'workstreams', 1) ON CONFLICT DO UPDATE SET mode = 'workstreams', revision = revision + 1"),
    allows: (db) => [list(db, "SELECT mode, revision FROM team_execution"), list(db, "SELECT project FROM team_parallel")],
    // The number is another one than any page has read.
    left: [["single 3"], []],
  },
  "sessions organized in one folder, and in another one at that path": {
    narrow: works({ mode: "allow", acceptance: "owner", team: "ask", organize: "auto", organize_identity: "one" }),
    wide: works({ mode: "allow", acceptance: "owner", team: "ask", organize: "auto", organize_identity: "other" }),
    allows: (db) => list(db, "SELECT organize FROM work_project_settings"),
    left: ["off"],
  },
  "the commands it runs on this computer": {
    narrow: develops({ ...everything, checks: [] }),
    wide: develops({ ...everything, checks: [check("npm run other")] }),
    allows: (db) => new DevelopmentProjects(db).on(),
    left: [],
  },
  "how a project's work is shared": {
    narrow: works({
      ...{ mode: "ask", acceptance: "owner-after-review", offers: "owner", review_separation: "integration", review_trust: "corroborated" },
      ...{ team: "ask", organize: "off", limits: '{"claimsPerSession":2,"writesPerMinute":5}' },
    }),
    wide: works({
      ...{ mode: "allow", acceptance: "owner", offers: "designated", review_separation: "session", review_trust: "routing", team: "auto", organize: "auto" },
      limits: '{"claimsPerSession":9,"workstreamsPerDay":100}',
    }),
    allows: (db) => list(db, "SELECT mode, acceptance, offers, review_separation, review_trust, team, organize, limits FROM work_project_settings"),
    left: ['ask owner-after-review owner integration corroborated ask off {"claimsPerSession":2,"writesPerMinute":5}'],
  },
};

const both = async (t: { after(fn: () => void): void }, p: Permission, now: "narrow" | "wide") => {
  const at = tempDir(ending(t), "ac-allowed-");
  const file = (name: string) => join(at, name);
  const db = openDb(file("ledger.db"));
  p.base?.(db);
  p[now === "wide" ? "narrow" : "wide"](db);
  await copyLedger(file("ledger.db"), file("then.db"));
  p[now](db);
  await copyLedger(file("ledger.db"), file("now.db"));
  db.close();
  await copyLedger(file("then.db"), file("back.db"));
  reconcile(file("back.db"), file("now.db"));
  const back = openDb(file("back.db"));
  assert.deepEqual(back.prepare("PRAGMA foreign_key_check").all(), []);
  return { back, file };
};
for (const [name, p] of Object.entries(PERMISSIONS))
  test(`after a restoration no wider than then, and no wider than now: ${name}`, async (t) => {
    for (const now of ["wide", "narrow"] as const) {
      const { back, file } = await both(t, p, now);
      assert.deepEqual(p.allows(back), p.left, `${now} since`);
      back.close();
      // A permission that is taken from what there is now is named before the owner says yes.
      if (now === "wide")
        assert.ok(
          lostBetween(file("now.db"), file("back.db")).some((l) => l.added || l.changed),
          "the preview says so",
        );
    }
  });

test("a run's turns and an exchange's messages are no more than at either time, and no fewer than were used", async (t) => {
  const at = tempDir(ending(t), "ac-allowed-");
  const file = (name: string) => join(at, name);
  const db = openDb(file("ledger.db"));
  const exchanges = new Exchanges(db);
  for (const id of ["raised", "used"]) db.prepare("INSERT INTO agent_exchanges VALUES (?, 4, 2, 'open', NULL, 1, 1)").run(id);
  quiet(db, () => {
    const put = db.prepare("INSERT INTO team_runs (id, project, goal, state, turn_limit, turns_used, started_at) VALUES (?1, ?1, 'g', 'running', 10, 3, 1)");
    for (const id of ["raised", "used", "lowered", "ended"]) put.run(id);
  });
  await copyLedger(file("ledger.db"), file("then.db"));
  for (const id of ["raised", "used"]) exchanges.extend(id, 6);
  quiet(db, () =>
    db.exec(`UPDATE agent_exchanges SET used = 7 WHERE id = 'used';
    UPDATE team_runs SET turn_limit = 30 WHERE id <> 'lowered'; UPDATE team_runs SET turn_limit = 5 WHERE id = 'lowered';
    UPDATE team_runs SET turns_used = 14 WHERE id = 'used'; UPDATE team_runs SET state = 'ended', reason = 'stopped', ended_at = 2, turns_used = 20 WHERE id = 'ended'`),
  );
  await copyLedger(file("ledger.db"), file("now.db"));
  db.close();
  reconcile(file("then.db"), file("now.db"));
  const back = openDb(file("then.db"));
  assert.deepEqual(list(back, "SELECT id, turn_limit, turns_used FROM team_runs ORDER BY id"), ["ended 30 20", "lowered 5 3", "raised 10 3", "used 14 14"]);
  assert.deepEqual(list(back, "SELECT id, budget, used, state FROM agent_exchanges ORDER BY id"), ["raised 4 2 open", "used 7 7 capped"]);
  back.close();
});

test("a bar that was there then is there again though it was lifted since, and one that was put up since holds too", async (t) => {
  const at = tempDir(ending(t), "ac-allowed-");
  const file = (name: string) => join(at, name);
  const db = openDb(file("ledger.db"));
  const access = new AgentAccess(db);
  const bars = (n: number) =>
    inside(db, () => {
      access.revoke({ kind: "integration", integration: `agent${n}` }, "The owner took it away.");
      db.prepare("INSERT INTO agent_pair_manual VALUES (?, 'claude:z', 1, ?)").run(`claude:${n}`, `r${n}`);
      db.prepare("INSERT INTO agent_projects_unregistered VALUES (?, 1)").run(`C:/${n}`);
      new ProjectTrust(db).exclude("e", { agent: "claude", sessionId: `s${n}` } as never);
    });
  enrolled(db);
  trusted([["claude", "full", true, true]])(db);
  bars(1);
  await copyLedger(file("ledger.db"), file("then.db"));
  bars(2);
  db.exec(`DELETE FROM agent_access_revocations WHERE subject LIKE '%agent1%'; DELETE FROM agent_pair_manual WHERE session_a = 'claude:1';
    DELETE FROM knowledge_trust_exclusions WHERE session_id = 's1'`);
  db.exec("DELETE FROM agent_projects_unregistered WHERE root = 'C:/1'");
  await copyLedger(file("ledger.db"), file("now.db"));
  for (const table of BARS) assert.deepEqual(list(db, `SELECT count(*) FROM ${table}`), ["1"], `${table}: the first was lifted`);
  db.close();
  await copyLedger(file("then.db"), file("back.db"));
  reconcile(file("back.db"), file("now.db"));
  const back = openDb(file("back.db"));
  for (const table of BARS) assert.deepEqual(list(back, `SELECT count(*) FROM ${table}`), ["2"], table);
  back.close();
  const lost = lostBetween(file("now.db"), file("back.db"));
  assert.deepEqual(
    lost
      .filter((l) => l.removed)
      .map((l) => `${l.what} ${l.removed}`)
      .sort(),
    ["Permissions of agents 3", "Shared Memory 1"],
    "the owner reads that they come back",
  );
});

test("a form about trust that was read before a restoration isn't saved after it", async (t) => {
  const at = tempDir(ending(t), "ac-allowed-");
  const file = (name: string) => join(at, name);
  const db = openDb(file("ledger.db"));
  const unit = { agent: "claude", sessionId: "s1" } as never;
  enrolled(db);
  trusted([["claude", "full", true, true]])(db);
  inside(db, () => new ProjectTrust(db).exclude("e", unit));
  await copyLedger(file("ledger.db"), file("then.db"));
  inside(db, () => new ProjectTrust(db).restore("e", new ProjectTrust(db).view("e").revision, unit));
  const read = new ProjectTrust(db).view("e").revision;
  await copyLedger(file("ledger.db"), file("now.db"));
  db.close();
  reconcile(file("then.db"), file("now.db"));
  const back = openDb(file("then.db"));
  back.exec("BEGIN");
  assert.throws(() => new ProjectTrust(back).save("e", read, "project", []), "the session is excluded again, and the form doesn't show it");
  new ProjectTrust(back).restore("e", read + 1, unit);
  back.exec("COMMIT");
  back.close();
});

test("sessions that were placed for a folder aren't placed again once another one was found at its path", async (t) => {
  const at = tempDir(ending(t), "ac-allowed-");
  const file = (name: string) => join(at, name);
  const db = openDb(file("ledger.db"));
  const project = db.prepare(`INSERT INTO work_project_settings (project, mode, acceptance, limits, updated_at, team, organize, organize_identity)
    VALUES (?1, 'ask', 'owner', '{}', 1, 'ask', 'auto', ?1) ON CONFLICT DO UPDATE SET organize = ?2, organize_identity = coalesce(?3, organize_identity)`);
  const place = db.prepare(`INSERT INTO session_places (id, project, session, workstream, ground, author, why, evidence, waits, state, at, placed_at)
    VALUES (?1, ?2, ?1, ?3, 'lead', '{}', '', '', CASE ?4 WHEN 'waiting' THEN 'suggest' END, ?4, 1, 1)`);
  for (const [i, p] of ["replaced", "found", "kept", "owner"].entries()) {
    db.prepare(
      "INSERT INTO workstreams (id, project, name, position, state, revision, created_at, updated_at) VALUES (?1, ?1, 'W', ?2, 'active', 1, 1, 1)",
    ).run(p, i);
    project.run(p, "auto", null);
    for (const state of ["placed", "waiting"]) place.run(`${p} ${state}`, p, p, state);
  }
  await copyLedger(file("ledger.db"), file("then.db"));
  const end = db.prepare("UPDATE session_places SET state = 'ended', reason = ?, ended_at = 2 WHERE project = ? AND state <> 'ended'");
  // Turned on for the other folder, as the settings do it. Found by the engine's own pass, which turns it off for both.
  project.run("replaced", "auto", "another");
  project.run("found", "off", null);
  end.run("folder", "found");
  project.run("owner", "off", null);
  end.run("owner", "owner");
  await copyLedger(file("ledger.db"), file("now.db"));
  db.close();
  reconcile(file("then.db"), file("now.db"));
  const back = openDb(file("then.db"));
  assert.deepEqual(list(back, "SELECT id, coalesce(reason, 'there') FROM session_places ORDER BY id"), [
    ...["found placed folder", "found waiting off", "kept placed there", "kept waiting there"],
    // What the owner took out of a workstream is content like the workstream. Nothing waits where nothing is organized.
    ...["owner placed there", "owner waiting off", "replaced placed folder", "replaced waiting folder"],
  ]);
  back.close();
});

test("how often somebody called in the last minute isn't forgotten", async (t) => {
  const at = tempDir(ending(t), "ac-allowed-");
  const file = (name: string) => join(at, name);
  const db = openDb(file("ledger.db"));
  const tables = ["work_agent_writes", "team_plan_calls", "organize_calls"];
  const call = (at: number) => {
    for (const table of tables) db.prepare(`INSERT INTO ${table} (session, at) VALUES ('claude:a', ?)`).run(at);
  };
  call(1);
  await copyLedger(file("ledger.db"), file("then.db"));
  for (const table of tables) db.exec(`DELETE FROM ${table}`);
  for (const n of [2, 3, 4]) call(n);
  await copyLedger(file("ledger.db"), file("now.db"));
  db.close();
  reconcile(file("then.db"), file("now.db"));
  const back = openDb(file("then.db"));
  for (const table of tables) assert.deepEqual(list(back, `SELECT at FROM ${table} ORDER BY at`), ["2", "3", "4"], table);
  back.close();
});

test("what may be spent is the stricter of then and now, for a provider with a rule of its own and for one without", async (t) => {
  const at = tempDir(ending(t), "ac-allowed-");
  const file = (name: string) => join(at, name);
  const none: Rule = { mode: "subscription", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };
  const rules: Rule[] = [
    none,
    { mode: "strict", monthlyCents: 5000, taskCents: 100, stopPercent: 90, sources: ["api"] },
    { mode: "monitored", monthlyCents: 1000, taskCents: 500, stopPercent: 50, sources: ["credits", "api"] },
  ];
  const own: Array<Rule | null> = [null, ...rules, { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] }];
  // Several at once, each a provider of its own: every pair of rules of its own, or none, then and now.
  const pairs = own.flatMap((then, i) => own.map((now, j) => ({ id: `p${i}${j}`, then, now })));
  const agents = pairs.map(({ id }) => ({ id, name: id })) as never[];
  const effective = (db: Db) => {
    const view = new Billing(db).view(agents);
    return new Map(view.providers.map((p) => [p.id, p.override ?? view.rule]));
  };
  const order = ["subscription", "strict", "monitored", "provider"];
  const within = (a: Rule, b: Rule) =>
    order.indexOf(a.mode) <= order.indexOf(b.mode) &&
    (a.mode === "subscription" ||
      b.mode === "provider" ||
      (a.monthlyCents <= b.monthlyCents && a.taskCents <= b.taskCents && a.stopPercent <= b.stopPercent && a.sources.every((s) => b.sources.includes(s))));
  let changed = 0;
  for (const general of rules)
    for (const since of rules) {
      const write = (name: string, rule: Rule, which: "then" | "now", revision: number) => {
        rmSync(file(name), { force: true });
        const db = openDb(file(name));
        db.prepare("UPDATE billing_policy SET settings = ?, revision = ? WHERE provider = ''").run(JSON.stringify(rule), revision);
        const put = db.prepare("INSERT INTO billing_policy VALUES (?, ?, ?)");
        for (const p of pairs) if (p[which]) put.run(p.id, revision, JSON.stringify(p[which]));
        const found = effective(db);
        db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        db.close();
        return found;
      };
      const [then, now] = [write("then.db", general, "then", 3), write("now.db", since, "now", 7)];
      reconcile(file("then.db"), file("now.db"));
      const db = openDb(file("then.db"));
      const left = effective(db);
      for (const { id } of pairs) {
        const [a, b, c] = [then.get(id)!, now.get(id)!, left.get(id)!];
        assert.ok(within(c, a) && within(c, b), `${id}: ${JSON.stringify([a, b, c])}`);
        // No narrower than it has to be: what both say is what is left.
        if (JSON.stringify(a) === JSON.stringify(b)) assert.deepEqual(c, a, id);
        if (JSON.stringify(c) !== JSON.stringify(b)) changed++;
      }
      assert.ok(new Billing(db).view(agents).revision > 7, "a form from before is old");
      db.close();
    }
  assert.ok(changed > 50, String(changed));
});

test("work that was paid for by a rule that is narrower now is withdrawn, as when the owner changes it", async (t) => {
  const at = tempDir(ending(t), "ac-allowed-");
  const file = (name: string) => join(at, name);
  const db = openDb(file("ledger.db"));
  await copyLedger(file("ledger.db"), file("then.db"));
  db.exec(`INSERT INTO billing_policy VALUES ('grok', 1, '{"mode":"strict","monthlyCents":500,"taskCents":100,"stopPercent":80,"sources":["api"]}');
    INSERT INTO billing_tasks (id, provider, integration, source, month, mode, reserved, stop_at, opened, observed) VALUES
      ('t1', 'grok', 'grok', 'api', '2026-12', 'strict', 100, 80, 1, 1), ('t2', 'codex', 'codex', 'api', '2026-12', 'strict', 100, 80, 1, 1)`);
  await copyLedger(file("ledger.db"), file("now.db"));
  db.close();
  reconcile(file("then.db"), file("now.db"));
  const back = openDb(file("then.db"));
  assert.deepEqual(list(back, "SELECT id, reserved, stopping FROM billing_tasks ORDER BY id"), ["t1 100 1", "t2 100 0"], "what it reserved stays reserved");
  back.close();
});

test("the digest of what the owner says yes to changes with a bar and with a rule for spending", async (t) => {
  const at = tempDir(ending(t), "ac-allowed-");
  const db = openDb(join(at, "ledger.db"));
  const seen = [JSON.stringify(fingerprint(join(at, "ledger.db")))];
  for (const sql of [
    "INSERT INTO agent_projects_unregistered VALUES ('C:/x', 1)",
    `UPDATE billing_policy SET settings = '{"mode":"strict","monthlyCents":500,"taskCents":100,"stopPercent":80,"sources":["api"]}'`,
  ]) {
    db.exec(sql);
    seen.push(JSON.stringify(fingerprint(join(at, "ledger.db"))));
  }
  db.close();
  assert.equal(new Set(seen).size, 3);
});

test("every table that is narrowed or a bar is one the ledger has, and under the rule that this goes with", () => {
  const db = openDb(":memory:");
  const tables = tablesOf(db as never);
  db.close();
  for (const table of Object.keys(NARROWER)) assert.ok(tables.includes(table) && ruleOf(table) === "as now", table);
  for (const table of BARS) assert.ok(tables.includes(table) && ruleOf(table) === "stays", table);
});
