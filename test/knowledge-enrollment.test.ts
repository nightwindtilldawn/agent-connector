import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { Projects } from "../src/messaging/projects.ts";
import { audienceOf } from "../src/workbench-auth.ts";

test("project knowledge enrollment requires a workbench audience for reads and writes", () => {
  for (const method of ["GET", "POST"]) assert.equal(audienceOf(method, "/api/v1/knowledge/enrollment"), "workbench");
});

test("owner enrollment is explicit, project-bound and withdrawn across retry and restart", { skip: process.platform !== "win32" }, () => {
  const tmp = mkdtempSync(join(tmpdir(), "knowledge-project-"));
  const project = join(tmp, "example");
  const ledger = join(tmp, "fixture.sqlite");
  mkdirSync(project);
  let db = openDb(ledger);
  try {
    const projects = new Projects(db);
    const store = new KnowledgeEnrollment(db);
    const enroll = { action: "enroll", id: randomUUID(), root: project };
    assert.throws(() => store.change(enroll));
    const result = projects.register(project);
    assert.ok(result.ok);
    enroll.root = result.root;
    assert.equal(store.view().active, null);
    assert.ok(store.change(enroll).active?.available);
    assert.ok(store.change(enroll).active?.available);
    assert.throws(() => store.change({ ...enroll, id: randomUUID() }));
    renameSync(project, join(tmp, "original"));
    mkdirSync(project);
    assert.equal(store.view().active?.available, false);
    assert.throws(() => store.change(enroll));
    rmSync(project, { recursive: true });
    const withdraw = { action: "withdraw", id: enroll.id };
    assert.equal(store.change(withdraw).active, null);
    assert.equal(store.change(withdraw).active, null);
    renameSync(join(tmp, "original"), project);
    db.close();
    db = openDb(ledger);
    const restarted = new KnowledgeEnrollment(db);
    assert.throws(() => restarted.change(enroll));
    const fresh = { ...enroll, id: randomUUID() };
    assert.ok(restarted.change(fresh).active?.available);
    const registry = new Projects(db);
    assert.ok(registry.unregister(project));
    assert.ok(registry.register(project).ok);
    assert.equal(restarted.view().active, null);
    assert.throws(() => restarted.change(fresh));
    assert.equal(db.prepare("SELECT count(*) AS n FROM agent_pair_approvals").get()?.n, 0);
    const audit = db.prepare("SELECT actor, subject, reason FROM audit_log").all();
    assert.ok(audit.length);
    assert.ok(!JSON.stringify(audit).includes("example"));
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});
