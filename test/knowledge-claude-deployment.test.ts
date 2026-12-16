import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Billing } from "../src/billing.ts";
import { ClaudeChannel } from "../src/claude-channel.ts";
import { openDb } from "../src/db.ts";
import { CLAUDE_READ_MARKER, workbenchReadDeployment } from "../src/knowledge/claude-read-deployment.ts";
import { PILOT_AUDIENCE } from "../src/knowledge/claude-read-pilot.ts";
import {
  APPROVED_PROJECT_PROFILE,
  LOOPBACK_WORKBENCH_OBSERVE_PROFILE,
  LOOPBACK_WORKBENCH_READ_PROFILE,
  WORKBENCH_CLAUDE_OBSERVE_PROFILE,
  WORKBENCH_CLAUDE_READ_PROFILE,
} from "../src/knowledge/claude-task-launcher.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { ClaudeTaskReads } from "../src/knowledge/task-reads.ts";
import { createWorkbenchClaudeReads } from "../src/knowledge/workbench-claude-reads.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { claudeIntegration } from "../src/messaging/integrations/claude.ts";
import { Projects } from "../src/messaging/projects.ts";

test("profiles name the qualified surface, so a registered compatible build keeps existing trust and markers", () => {
  // Changing any of these values invalidates owner trust and installed markers. Change them only with a new surface label.
  assert.deepEqual(
    [WORKBENCH_CLAUDE_READ_PROFILE, LOOPBACK_WORKBENCH_READ_PROFILE, LOOPBACK_WORKBENCH_OBSERVE_PROFILE, APPROVED_PROJECT_PROFILE].map((p) => p.slice(0, 12)),
    ["6add769c7f41", "7b5ba7d86d28", "9632d040bf69", "5ec60da1001c"],
  );
  assert.equal(new Set([WORKBENCH_CLAUDE_OBSERVE_PROFILE, WORKBENCH_CLAUDE_READ_PROFILE, LOOPBACK_WORKBENCH_OBSERVE_PROFILE]).size, 3);
});

test("only a marker naming the observe profile enables per-task observations", { skip: process.platform !== "win32" }, async (t) => {
  const temp = realpathSync.native(tmpdir());
  const dataDir = mkdtempSync(join(temp, "ac-deployment-observe-"));
  const projectRoot = join(dataDir, "project");
  mkdirSync(projectRoot);
  const file = join(dataDir, CLAUDE_READ_MARKER);
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    unlinkSync(file);
    rmdirSync(projectRoot);
    rmdirSync(dataDir);
  });
  const project = new Projects(db).register(projectRoot);
  assert.ok(project.ok);
  const enrollment = randomUUID();
  new KnowledgeEnrollment(db).change({ action: "enroll", id: enrollment, root: project.root });
  const collection = new ClaudeTaskReads(db).configure(enrollment, { name: "Task evidence", audience: PILOT_AUDIENCE, includeNew: false }, null).collection!.id;
  const marker = { version: 1, profile: WORKBENCH_CLAUDE_OBSERVE_PROFILE, enrollment, collection, projectRoot: project.root, collectionName: "Task evidence" };
  const surface = async (deployment: ReturnType<typeof workbenchReadDeployment>) => {
    assert.ok(deployment);
    const tools = new AgentTools();
    const reads = createWorkbenchClaudeReads({ db, dataDir, access: new AgentAccess(db), tools, deployment });
    const view = reads.claudeReadPilot.view(enrollment);
    const result = [
      deployment.observations === true,
      view.available && view.observations,
      view.available && view.launchProfile,
      !!tools.get("memory_propose"),
      reads.memoryIntegration.tools,
    ];
    await reads.shutdown();
    return result;
  };
  writeFileSync(file, JSON.stringify(marker));
  assert.deepEqual(await surface(workbenchReadDeployment(dataDir, [])), [
    true,
    true,
    WORKBENCH_CLAUDE_OBSERVE_PROFILE,
    true,
    ["memory_search", "memory_get_source", "memory_propose"],
  ]);
  writeFileSync(file, JSON.stringify({ ...marker, profile: WORKBENCH_CLAUDE_READ_PROFILE }));
  assert.deepEqual(await surface(workbenchReadDeployment(dataDir, [])), [
    false,
    false,
    WORKBENCH_CLAUDE_READ_PROFILE,
    false,
    ["memory_search", "memory_get_source"],
  ]);
  // The maintenance flag without a marker stays read-only.
  unlinkSync(file);
  assert.deepEqual(await surface(workbenchReadDeployment(dataDir, ["--claude-memory-reads"])), [
    false,
    false,
    WORKBENCH_CLAUDE_READ_PROFILE,
    false,
    ["memory_search", "memory_get_source"],
  ]);
  writeFileSync(file, JSON.stringify(marker));
});

test("desktop and unflagged engine require a matching marker and independent scoped owner trust", { skip: process.platform !== "win32" }, async (t) => {
  const temp = realpathSync.native(tmpdir());
  const dataDir = mkdtempSync(join(temp, "ac-deployment-test-"));
  const projectRoot = join(dataDir, "project");
  mkdirSync(projectRoot);
  const file = join(dataDir, CLAUDE_READ_MARKER);
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    unlinkSync(file);
    rmdirSync(projectRoot);
    rmdirSync(dataDir);
  });
  assert.equal(workbenchReadDeployment(dataDir, []), null);
  const flags = ["--claude-memory-reads"];
  const explicit = workbenchReadDeployment(dataDir, flags);
  assert.ok(explicit);
  assert.ok(explicit.current());
  assert.equal(explicit.pin, undefined);
  const project = new Projects(db).register(projectRoot);
  assert.ok(project.ok);
  const enrollment = randomUUID();
  new KnowledgeEnrollment(db).change({ action: "enroll", id: enrollment, root: project.root });
  const options = { name: "Task evidence", audience: PILOT_AUDIENCE, includeNew: false };
  const store = new ClaudeTaskReads(db);
  const collection = store.configure(enrollment, options, null).collection!.id;
  const marker = { version: 1, profile: WORKBENCH_CLAUDE_READ_PROFILE, enrollment, collection, projectRoot: project.root, collectionName: "Task evidence" };
  for (const contents of [
    "{}",
    "{",
    JSON.stringify({ ...marker, profile: "other" }),
    JSON.stringify({ ...marker, extra: true }),
    JSON.stringify({ ...marker, collectionName: "Other" }),
  ]) {
    writeFileSync(file, contents);
    assert.equal(workbenchReadDeployment(dataDir, []), null);
    assert.equal(workbenchReadDeployment(dataDir, flags), null);
    assert.equal(explicit.current(), false);
  }
  const deps = { db, dataDir, access: new AgentAccess(db), tools: new AgentTools() };
  const trust = { action: "trust", launchProfile: marker.profile, epoch: null };
  for (const wrong of [{ enrollment: randomUUID() }, { collection: randomUUID() }, { projectRoot: dataDir }]) {
    writeFileSync(file, JSON.stringify({ ...marker, ...wrong }));
    const deployment = workbenchReadDeployment(dataDir, flags);
    assert.ok(deployment?.pin);
    const reads = createWorkbenchClaudeReads({ ...deps, tools: new AgentTools(), deployment });
    assert.throws(() => reads.claudeReadPilot.change(trust), /unavailable/);
    await reads.shutdown();
  }
  writeFileSync(file, JSON.stringify(marker));
  const deployment = workbenchReadDeployment(dataDir, []);
  assert.ok(deployment?.pin);
  const reads = createWorkbenchClaudeReads({ ...deps, deployment });
  const pilot = reads.claudeReadPilot;
  assert.equal(pilot.view(enrollment).profile, null);
  assert.deepEqual(pilot.view(enrollment).units, []);
  pilot.change(trust);
  const epoch = pilot.view(enrollment).epoch;
  assert.ok(epoch);
  assert.equal(reads.billingBlocked, true);
  // An authorized native queue and a funded budget cannot release a memory turn.
  const billing = new Billing(db);
  const integrations = [claudeIntegration(new ClaudeChannel(dataDir))];
  for (const mode of ["subscription", "strict", "monitored", "provider"]) {
    if (mode !== "subscription") {
      const rule =
        mode === "provider"
          ? { mode, monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] }
          : { mode, monthlyCents: 100, taskCents: 50, stopPercent: 80, sources: ["credits"] };
      const acceptance = mode === "provider" ? { acceptProviderBilling: true } : mode === "monitored" ? { acceptOvershoot: true } : {};
      const revision = billing.view(integrations).revision;
      assert.equal(billing.change({ kind: "user" }, { revision, provider: "claude", rule, ...acceptance }, integrations), undefined);
    }
    assert.equal(billing.providerReady("claude", integrations[0].billing), mode === "provider");
    await assert.rejects(
      pilot.run({ enrollment, collection, epoch, prompt: "Generated test." }, new AbortController().signal, () => {}),
      /Billing cannot be verified/,
    );
    assert.deepEqual(pilot.view(enrollment).units, []);
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM audit_log WHERE action='billing-task' AND outcome='denied'").get()!.n, 4);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM knowledge_read_debits").get()!.n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM billing_tasks").get()!.n, 0);
  unlinkSync(file);
  assert.equal(deployment.current(), false);
  await assert.rejects(
    pilot.run({ enrollment, collection, epoch, prompt: "Generated test." }, new AbortController().signal, () => {}),
    /unavailable/,
  );
  pilot.change({ action: "withdraw-trust", launchProfile: marker.profile, epoch });
  assert.equal(pilot.view(enrollment).profile, null);
  writeFileSync(file, JSON.stringify(marker));
  assert.equal(deployment.current(), false, "An observed withdrawal must not revive this engine's deployment.");
  await reads.shutdown();

  // Pin a real but ineligible collection generation after intake was broadened.
  const updated = new ClaudeTaskReads(db).configure(enrollment, { ...options, includeNew: true }, collection).collection!;
  writeFileSync(file, JSON.stringify({ ...marker, collection: updated.id }));
  const broadened = workbenchReadDeployment(dataDir, []);
  assert.ok(broadened?.pin);
  const ineligible = createWorkbenchClaudeReads({ ...deps, tools: new AgentTools(), deployment: broadened });
  assert.throws(() => ineligible.claudeReadPilot.change({ ...trust, epoch: ineligible.claudeReadPilot.view(enrollment).epoch }), /unavailable/);
  await ineligible.shutdown();
});
