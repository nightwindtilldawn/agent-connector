import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.ts";
import { migrate, MIGRATIONS } from "../src/migrations.ts";
import { Workstreams } from "../src/workstreams.ts";
import type { Board, SessionView } from "../src/api-types.ts";
import { workspace } from "../web/src/workspace.ts";

test("migration 32 is additive, interruptible and refuses older engines", () => {
  const old = MIGRATIONS.filter((m) => m.version <= 31);
  const db = openDb(":memory:", old);
  db.prepare("INSERT INTO agent_pair_approvals VALUES('a:x','b:x',1)").run();
  const next = MIGRATIONS.find((m) => m.version === 32)!;
  assert.throws(
    () =>
      migrate(db, [
        ...old,
        {
          ...next,
          up(db) {
            next.up(db);
            throw new Error("interrupted");
          },
        },
      ]),
    /interrupted/,
  );
  assert.equal(db.prepare("pragma user_version").get()?.user_version, 31);
  assert.deepEqual(migrate(db, [...old, next]), [32]);
  assert.deepEqual(migrate(db, [...old, next]), []);
  assert.throws(() => migrate(db, old), /newer/);
  assert.equal(db.prepare("SELECT count(*) AS n FROM agent_pair_approvals").get()?.n, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM initiative_roots").get()?.n, 0);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(db.prepare("pragma integrity_check").get()?.integrity_check, "ok");
});

const root = "C:\\synthetic";
const self = "example:self";
function history(db = openDb(":memory:")) {
  const deps = {
    projects: { contactProject: (folder: string) => (folder === root ? { id: root, kind: "git" as const } : null) },
    sessions: () => "top" as const,
  };
  const ws = new Workstreams(db, deps);
  const apply = (action: string, fields: object) => ws.apply({ action, expectedRevision: ws.snapshot().revision, ...fields });
  const create = (name: string) => apply("create", { project: root, name }).workstream!;
  const stream = create("Tests");
  db.prepare("INSERT INTO initiative_roots VALUES(?,2,'new','suggest',1)").run(root);
  db.prepare("INSERT INTO initiative_incarnations VALUES('old',?,1),('new',?,2)").run(root, root);
  db.prepare("INSERT INTO initiative_publications VALUES(1,'old',1,?,'Tests','[]',2)").run(stream);
  db.exec(`
    INSERT INTO initiative_intake VALUES
    ('a','1','digest','proposal','old','propose','pending',1),
    ('a','2','digest','link','old','propose','pending',2),
    ('a','3','digest','declined','old','propose','pending',3),
    ('a','4','digest','new-name','new','propose','pending',4),
    ('a','5','digest','receipt-only','new','join','withheld',5);
    INSERT INTO initiative_suppression VALUES('old','example:self',1,1),('new','example:self',1,1);`);
  const propose = db.prepare("INSERT INTO initiative_proposals VALUES(?,?,?,'example','provider',1,'Tests','tests',?,?,1,1)");
  propose.run("proposal", "old", "example:gone", stream, "pending");
  propose.run("link", "old", "example:attached", stream, "approved");
  propose.run("declined", "old", self, null, "declined");
  propose.run("new-name", "new", "example:unknown", null, "pending");
  db.prepare("INSERT INTO initiative_associations VALUES('link','old','example:attached','example','provider',1,?,'owner',1,NULL,NULL)").run(stream);
  return { db, ws, deps, stream, apply, create };
}

test("earlier decisions still protect archive, retired projects and manual choices without adding a placement", () => {
  const { db, ws, apply, stream } = history();
  const session = "example:attached";
  const subject = { key: session, agent: "example", sessionId: "attached", state: "running", project: root, cwd: root, updatedAt: 100 } as SessionView;
  const view = workspace({ tasks: [], projects: [], designations: [] } as unknown as Board, [subject], [], ws.snapshot());
  assert.deepEqual(
    view.general(root).map((s) => s.key),
    [session],
  );
  assert.throws(() => apply("archive", { workstream: stream }), { code: "initiative" });
  apply("place-sessions", { sessions: [session], target: { kind: "unassigned" } });
  assert.equal(db.prepare("SELECT ended FROM initiative_associations").get()?.ended, "displaced");
  assert.throws(() => apply("archive", { workstream: stream }), { code: "initiative" });
  apply("rename", { workstream: stream, name: "Renamed" });
  assert.equal(db.prepare("SELECT state FROM initiative_proposals WHERE receipt='proposal'").get()?.state, "superseded");
  apply("archive", { workstream: stream });
  assert.equal(ws.nameUsed(root, "tests"), true);
  assert.equal(ws.nameUsed(root, "renamed"), true);
  assert.throws(() => apply("create-and-join", { project: root, name: "TESTS", session: self, replaceChoice: false }), { code: "name-taken" });
  const register = db.prepare("INSERT INTO agent_project_folders(root,display,created_at) VALUES(?,?,?)");
  register.run(root, root, 1);
  db.prepare("DELETE FROM agent_project_folders WHERE root=?").run(root);
  register.run(root, root, 2);
  assert.equal(db.prepare("SELECT generation FROM initiative_roots").get()?.generation, 5);
  assert.equal(db.prepare("SELECT count(*) n FROM initiative_protected WHERE session=? AND root=?").get(self, root)?.n, 2);
  assert.equal(db.prepare("SELECT 1 FROM initiative_protected WHERE session=? AND root='another'").get(self), undefined);
  assert.equal(db.prepare("SELECT incarnation FROM initiative_protected WHERE session=?").get(session)?.incarnation, "old");
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  db.close();
});

test("pre-upgrade aliases and normalized collisions remain reserved when the original project has no policy", () => {
  const db = openDb(
    ":memory:",
    MIGRATIONS.filter((m) => m.version <= 31),
  );
  db.prepare("INSERT INTO workstreams(id,project,name,state,position,revision,created_at,updated_at,archived_at) VALUES(?,?,?, ?,1,1,1,1,1)").run(
    "old",
    root,
    "Tests",
    "archived",
  );
  migrate(db, MIGRATIONS);
  const { create, apply } = history(db);
  const id = create("TESTS");
  create("tests");
  apply("rename", { workstream: id, name: "Other" });
  assert.equal(db.prepare("SELECT ambiguous FROM workstream_initiative_names WHERE incarnation='new' AND normalized='tests'").get()?.ambiguous, 1);
  assert.equal(db.prepare("SELECT count(*) n FROM workstream_initiative_members WHERE normalized='tests' AND alias=1").get()?.n, 2);
  db.close();
});

test("earlier records can be read and resolved after restart without a live grant or current registration", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "earlier-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "history.db");
  const { db: seeded, stream } = history(openDb(file));
  const receipts = seeded.prepare("SELECT * FROM initiative_intake").all();
  seeded.close();
  const db = openDb(file);
  const ws = new Workstreams(db, { sessions: () => "unknown", projects: { contactProject: () => null } });
  assert.equal(ws.snapshot().hasEarlierDecisions, true);
  const before = ws.earlier();
  assert.equal(before.items.length, 5);
  assert.equal(before.items[0].proposal, "pending");
  assert.equal(before.items.find((x) => x.receipt === "proposal")?.generation, 1);
  assert.equal(before.items.find((x) => x.receipt === "new-name")?.stream, null);
  assert.equal(before.items.find((x) => x.receipt === "receipt-only")?.outcome, "withheld");
  assert.equal(before.publications[0].spelling, "Tests");
  assert.equal(before.policies[0].mode, "suggest");
  assert.equal(before.suppressions.length, 2);
  assert(!JSON.stringify(before).includes("digest"));
  const request = (decision: string, receipt: string) => ({ action: "resolve-earlier", decision, receipt, expectedRevision: ws.snapshot().revision });
  const approve = request("approve", "proposal");
  assert.throws(() => ws.apply({ ...approve, preview: true }), { code: "invalid" });
  for (const [decision, receipt] of [
    ["close", "declined"],
    ["detach", "proposal"],
    ["reset", "link"],
    ["reset", "new-name"],
    ["close", "missing"],
  ]) {
    assert.throws(() => ws.apply({ ...request(decision, receipt), preview: true }), { code: "stale" });
  }
  const close = request("close", "proposal");
  const fingerprint = ws.apply({ ...close, preview: true }).fingerprint;
  assert.throws(() => ws.apply(close), { code: "invalid" });
  assert.throws(() => ws.apply({ ...close, receipt: "new-name", fingerprint }), { code: "preview-changed" });
  assert.deepEqual(ws.earlier(), before);
  assert.equal(ws.apply({ ...close, fingerprint }).changed, true);
  assert.throws(() => ws.apply({ ...close, fingerprint }), { code: "stale" });
  const resolve = (decision: string, receipt: string) => {
    const fields = request(decision, receipt);
    const prior = ws.earlier();
    const preview = ws.apply({ ...fields, preview: true });
    assert.deepEqual(ws.earlier(), prior);
    ws.apply({ ...fields, fingerprint: preview.fingerprint });
  };
  resolve("close", "new-name");
  resolve("detach", "link");
  assert.equal(ws.earlier().items.find((x) => x.receipt === "link")?.suppressed, 1);
  resolve("reset", "declined");
  const after = ws.earlier();
  assert.equal(after.items.filter((x) => x.proposal === "expired").length, 2);
  assert.equal(after.items.find((x) => x.receipt === "link")?.proposal, "approved");
  assert.equal(after.items.find((x) => x.receipt === "link")?.association, "detached");
  assert.equal(after.items.find((x) => x.receipt === "declined")?.proposal, "declined");
  assert.equal(after.items.find((x) => x.receipt === "declined")?.suppressed, 0);
  assert.equal(after.suppressions.find((x) => x.generation === 2)?.suppressed, 1);
  assert.equal(ws.snapshot().sessions.length, 0);
  assert.deepEqual(db.prepare("SELECT * FROM initiative_intake").all(), receipts);
  assert.equal(db.prepare("SELECT count(*) n FROM audit_log WHERE action='workstream-resolve-earlier'").get()?.n, 4);
  ws.apply({ action: "archive", workstream: stream, expectedRevision: after.revision });
  db.close();
  const again = openDb(file);
  const restarted = new Workstreams(again, { sessions: () => "unknown", projects: { contactProject: () => null } });
  assert.deepEqual(restarted.earlier().items, after.items);
  assert.deepEqual(again.prepare("PRAGMA foreign_key_check").all(), []);
  assert.equal(again.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok");
  again.close();
});

test("opening a ledger before migration 32 needs no history tables and accepts no decisions", () => {
  const db = openDb(
    ":memory:",
    MIGRATIONS.filter((m) => m.version <= 29),
  );
  const ws = new Workstreams(db, { sessions: () => "unknown", projects: { contactProject: () => null } });
  assert.equal(ws.snapshot().hasEarlierDecisions, undefined);
  assert.deepEqual(ws.earlier(), { revision: 0, items: [], policies: [], publications: [], suppressions: [] });
  assert.throws(() => ws.apply({ action: "resolve-earlier", decision: "close", receipt: "missing", preview: true, expectedRevision: 0 }), { code: "invalid" });
  db.close();
});

test("an ordinary project registration alone never shows the earlier decisions entry", () => {
  const db = openDb(":memory:");
  const ws = new Workstreams(db, { sessions: () => "unknown", projects: { contactProject: () => null } });
  assert.equal(ws.snapshot().hasEarlierDecisions, undefined);
  db.prepare("INSERT INTO agent_project_folders(root,display,created_at) VALUES(?,?,1)").run(root, root);
  assert.equal(ws.snapshot().hasEarlierDecisions, undefined);
  db.close();
});
