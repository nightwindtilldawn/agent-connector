import assert from "node:assert/strict";
import test from "node:test";
import { openDb } from "../src/db.ts";
import { migrate, MIGRATIONS } from "../src/migrations.ts";
import { backfillNames } from "../src/initiative-names.ts";
import { InitiativeLedger } from "../src/initiative-ledger.ts";
import type { Board, SessionView } from "../src/api-types.ts";
import { workspace } from "../web/src/workspace.ts";
import { Workstreams } from "../src/workstreams.ts";
const root = "C:\\synthetic";
function fixture() {
  const db = openDb(":memory:");
  let proof: string | null = "current";
  let qualified = true;
  const deps = {
    projects: { contactProject: (folder: string) => (folder === root ? { id: root, kind: "git" as const } : null) },
    sessions: () => "top" as const,
  };
  const ws = new Workstreams(db, deps);
  const revision = () => ws.snapshot().revision;
  const stream = (name: string) => ws.apply({ action: "create", project: root, name, expectedRevision: revision() }).workstream!;
  const l = new InitiativeLedger(db, ws, {
    verify: (_, n) => {
      assert.equal(db.isTransaction, false);
      return proof ? proof + n : null;
    },
    eligible: (r) => r.integration === "example" && r.provider === "provider",
    qualified: () => qualified,
  });
  const self = { session: "example:self", integration: "example", provider: "provider", incarnation: "current1" };
  const mode = (mode: "off" | "suggest" | "auto-join") => l.confirm(l.preview(root, revision(), { kind: "policy", mode }).token);
  const publish = (id: string, name: string, audience = [self]) =>
    l.confirm(l.preview(root, revision(), { kind: "publish", stream: id, name, audience }).token);
  return {
    db,
    ws,
    revision,
    stream,
    l,
    self,
    mode,
    publish,
    proof: (v: string | null) => {
      proof = v;
    },
    qualify: (v: boolean) => {
      qualified = v;
    },
  };
}
test("initiative owner controls default off, need current single-use preview and cannot enable unqualified modes", () => {
  const { l, self, revision, qualify, mode } = fixture();
  assert.equal(l.policy(self), null);
  assert.equal(revision(), 0);
  qualify(false);
  assert.throws(() => mode("auto-join"));
  qualify(true);
  assert.throws(() => l.preview(root, revision(), { kind: "policy", mode: "autonomous" }));
  const preview = () => l.preview(root, revision(), { kind: "policy", mode: "suggest" });
  const a = preview(),
    b = preview();
  a.edit.kind = "policy";
  l.confirm(a.token);
  assert.throws(() => l.confirm(a.token));
  assert.throws(() => l.confirm(b.token));
  assert.equal(revision(), 1);
  assert.deepEqual(l.catalog(self), []);
  qualify(false);
  assert.equal(l.catalog(self), null);
  mode("off");
  assert.equal(l.catalog(self), null);
});
test("audience is explicit, recipient-scoped and invalidated across rename away and back, mode changes and withdrawal", () => {
  const { l, ws, stream, self, publish, mode, revision } = fixture();
  const id = stream("Search");
  mode("suggest");
  const other = { ...self, session: "example:other" };
  const first = l.policy(other);
  publish(id, "Search");
  assert.deepEqual(l.policy(other), first);
  assert.deepEqual(l.catalog(other), []);
  assert.equal(l.catalog(self)?.length, 1);
  const previous = l.policy(self);
  for (const name of ["New", "Search"]) ws.apply({ action: "rename", workstream: id, name, expectedRevision: revision() });
  assert.deepEqual(l.catalog(self), []);
  assert.notDeepEqual(l.policy(self), previous);
  publish(id, "Search");
  publish(id, "Search", []);
  assert.deepEqual(l.catalog(self), []);
  publish(id, "Search");
  mode("auto-join");
  assert.deepEqual(l.catalog(self), []);
});
test("owner policy survives temporary identity failure and cannot revive after a replacement or registration change", () => {
  const { l, db, mode, self, proof } = fixture();
  mode("suggest");
  proof(null);
  assert.equal(l.observe(root), null);
  assert.equal(l.policy(self), null);
  proof("current");
  assert(l.policy(self));
  proof("other");
  assert(l.observe(root));
  proof("current");
  assert(!l.policy(self));
  mode("suggest");
  assert.equal(l.generation(root), 2);
  db.prepare("INSERT INTO agent_project_folders(root,display,created_at) VALUES(?,?,1)").run(root, root);
  assert.equal(l.root(root).mode, "off");
  assert.equal(l.generation(root), 3);
  db.prepare("DELETE FROM agent_project_folders WHERE root=?").run(root);
  assert.equal(l.generation(root), 4);
});
test("existing normalized collisions, archived members and later aliases retain the original spellings", () => {
  const { db, stream, mode, ws, revision } = fixture();
  const id = stream("Tests");
  stream("TESTS");
  mode("suggest");
  const row = () => db.prepare("SELECT * FROM workstream_initiative_names WHERE incarnation='current1' AND normalized='tests'").get();
  assert.equal(row()?.ambiguous, 1);
  ws.apply({ action: "rename", workstream: id, name: "Renamed", expectedRevision: revision() });
  assert.equal(db.prepare("SELECT alias FROM workstream_initiative_members WHERE spelling='Tests'").get()?.alias, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM workstream_initiative_members WHERE incarnation='current1'").get()?.n, 3);
});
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

test("first owner preview refuses future revisions and registration changes before first use", () => {
  const { l, db, revision } = fixture();
  assert.throws(() => l.preview(root, 1, { kind: "policy", mode: "suggest" }));
  const { token } = l.preview(root, 0, { kind: "policy", mode: "suggest" });
  db.prepare("INSERT INTO agent_project_folders(root,display,created_at) VALUES(?,?,1)").run(root, root);
  db.prepare("DELETE FROM agent_project_folders WHERE root=?").run(root);
  assert.equal(revision(), 0);
  assert.equal(l.generation(root), 3);
  assert.throws(() => l.confirm(token));
  assert.equal(l.root(root).mode, "off");
});
test("old labels are reserved before first opt-in and publication stamps end with their policy", () => {
  const { l, ws, db, stream, publish, mode, self, revision } = fixture();
  const id = stream("Before");
  ws.apply({ action: "rename", workstream: id, name: "After", expectedRevision: revision() });
  mode("auto-join");
  assert.equal(db.prepare("SELECT alias FROM workstream_initiative_members WHERE incarnation='current1' AND spelling='Before'").get()?.alias, 1);
  publish(id, "After");
  const old = l.policy(self);
  mode("suggest");
  assert.notEqual(l.policy(self)?.publication, old?.publication);
  assert.deepEqual(l.catalog(self), []);
});

test("retired suppression stays protected for history at its own root only", () => {
  const { db, l, mode, proof, self, stream } = fixture();
  stream("Untouched");
  assert.throws(() => backfillNames(db, root));
  assert.equal(db.prepare("SELECT count(*) AS n FROM workstream_initiative_names").get()?.n, 1);
  mode("suggest");
  db.prepare("INSERT INTO initiative_suppression VALUES(?,?,1,1)").run(self.incarnation, self.session);
  proof("new");
  assert(l.observe(root));
  mode("suggest");
  assert.equal(db.prepare("SELECT root FROM initiative_protected WHERE session=?").get(self.session)?.root, root);
  assert.equal(db.prepare("SELECT 1 FROM initiative_protected WHERE session=? AND root='another'").get(self.session), undefined);
  assert.equal(l.policy(self), null);
});
test("a placeholder or missing project cannot reconcile deferred reservations", () => {
  const { db, stream } = fixture();
  stream("Old");
  db.exec("BEGIN");
  try {
    db.prepare("INSERT INTO initiative_roots(root,incarnation,mode) VALUES(?,?,'suggest')").run(root, "unverified:" + root);
    db.prepare("INSERT INTO initiative_incarnations VALUES(?,?,1)").run("unverified:" + root, root);
    assert.throws(() => backfillNames(db, root), /verified/);
    assert.throws(() => backfillNames(db, ""), /project/);
    assert.equal(db.prepare("SELECT COUNT(*) n FROM workstream_initiative_names").get()?.n, 1);
  } finally {
    db.exec("ROLLBACK");
  }
});
test("same-root registration churn retains historical suppression without activating the retired incarnation", () => {
  const { l, db, mode, self, ws } = fixture();
  mode("suggest");
  db.prepare("INSERT INTO initiative_suppression VALUES(?,?,1,1)").run(self.incarnation, self.session);
  const add = db.prepare("INSERT INTO agent_project_folders(root,display,created_at) VALUES(?,?,?)");
  add.run(root, root, 1);
  db.prepare("DELETE FROM agent_project_folders WHERE root=?").run(root);
  add.run(root, root, 2);
  mode("suggest");
  assert.equal(l.policy(self), null);
  const current = l.root(root);
  assert.equal(current.mode, "suggest");
  assert.notEqual(current.incarnation, self.incarnation);
  assert.equal(current.generation, 4);
  const subject = { key: self.session, agent: "example", sessionId: "self", state: "running", project: root, cwd: root, updatedAt: 100 } as SessionView;
  const v = workspace({ tasks: [], projects: [], designations: [] } as unknown as Board, [subject], [], ws.snapshot());
  assert.deepEqual(
    v.general(root).map((s) => s.key),
    [self.session],
  );
  assert.equal(db.prepare("SELECT incarnation FROM initiative_protected WHERE session=? AND root=?").get(self.session, root)?.incarnation, self.incarnation);
});
