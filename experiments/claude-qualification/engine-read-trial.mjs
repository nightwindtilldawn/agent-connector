// Only this synthetic composition registers the memory tool. The shipped engine does not.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { appBearer } from "../../app/engine.mjs";
import { openDb } from "../../src/db.ts";
import { Engine } from "../../src/engine.ts";
import { PinnedSourceReads } from "../../src/knowledge/pinned-source.ts";
import { lookUpStartTimesAsync } from "../../src/live.ts";
import { AgentAccess } from "../../src/messaging/access.ts";
import { ensureAgentKey } from "../../src/messaging/agent-key.ts";
import { AgentTools } from "../../src/messaging/agent-tools.ts";
import { AuditLog } from "../../src/messaging/audit.ts";
import { BindLimiter, Grants } from "../../src/messaging/grants.ts";
import { Integrations } from "../../src/messaging/integration.ts";
import { claudeIntegration } from "../../src/messaging/integrations/claude.ts";
import { Messenger } from "../../src/messaging/messenger.ts";
import { Projects } from "../../src/messaging/projects.ts";
import { Requests } from "../../src/requests.ts";
import { startServer } from "../../src/server.ts";
import { ledgerOwners } from "../../src/session-hierarchy.ts";
import { freePort } from "../../test/workbench-client.ts";
import { bindLaunchedClaudeRelay } from "./controlled-launch-reference.mjs";
import { runInvocations } from "./invocation-driver.mjs";
import { gradePinnedReads } from "./pinned-read-grader.mjs";
import { observePeer, samePeer } from "./observe-peer.mjs";
import { gradeWorkspaceReads, prepareWorkspaceTrial, snapshotPlacement } from "./workspace-grader.mjs";
import { createRemap } from "./project-remap.mjs";
import { attachRoots, gradeRoots, removeFixtureDirectory } from "./roots-evidence.mjs";
import { isWorkerScenario, gradeWorkerWorkspace, verifyWorkerObservations } from "./worker-workspace.mjs";
import { gradeTopology, prepareTopology } from "./project-topology.mjs";

export async function trial(root, setStopped, mode = "baseline") {
  const dataDir = join(root, "fixture-engine");
  const workspace = mode === "project-remap" ? join(root, "project-a", "workspace") : join(root, "workspace");
  assert.equal(process.env.AGENT_CONNECTOR_DATA, dataDir);
  await mkdir(workspace, { recursive: true });
  const sessionId = randomUUID();
  const unit = randomUUID();
  const audience = randomUUID();
  const enrollment = randomUUID();
  const item = randomUUID();
  const revision = randomUUID();
  const quote = "Synthetic test measurement " + randomUUID();
  const digest = createHash("sha256").update(quote).digest("hex");
  const db = openDb(":memory:");
  const reads = new PinnedSourceReads(db);
  const projects = new Projects(db);
  const topology = mode === "topology-registration" || mode === "topology-git";
  const roots = mode.startsWith("roots-");
  const settingsProjectB = mode === "roots-settings" || mode === "roots-settings-remove";
  const worker = isWorkerScenario(mode);
  const workspaceMode = worker || topology || mode === "roots-nested" ? "workspace-nested" : roots ? "workspace-added" : mode;
  const moving = workspaceMode.startsWith("workspace-");
  let compareTopology;
  const remap = mode === "project-remap" ? createRemap(projects, workspace) : null;
  const access = new AgentAccess(db);
  const audit = new AuditLog(db);
  const grants = new Grants();
  const tools = new AgentTools();
  const adapter = claudeIntegration();
  const name = "memory_get_source";
  assert.ok(!adapter.tools.includes(name));
  const integrations = new Integrations({ ownerOf: ledgerOwners(db) })
    .register({ ...adapter, tools: [name] });
  const key = ensureAgentKey(dataDir);
  const workbenchKey = randomBytes(24).toString("hex");
  const instance = randomBytes(16).toString("hex");
  const port = await freePort();
  const base = "http://127.0.0.1:" + port;
  const headers = { authorization: "Bearer " + appBearer(workbenchKey, { instance, pid: process.pid, port }), "content-type": "application/json" };
  async function post(path, body) {
    const res = await fetch(base + "/api/v1/knowledge/" + path, { method: "POST", headers, body: JSON.stringify(body) });
    assert.equal(res.status, 200, "Disposable owner operation failed: " + path);
    await res.body?.cancel();
  }
  let harness, reference, grant;
  const calls = [];
  tools.register({
    name, description: "Inspect the pinned synthetic measurement.",
    requiredTrust: "corroborated",
    inputSchema: { type: "object", properties: { revision: { type: "string" } }, required: ["revision"], additionalProperties: false },
    async run(call) {
      const receipt = "fixture-result:" + randomUUID();
      const ordinal = calls.length + 1;
      const observation = { receipt, n: ordinal };
      calls.push(observation);
      // Each handler checks its actual socket at use. Withhold only this call's inventory for the unavailable control.
      const candidates = mode === "baseline" && ordinal === 2 ? [] : [harness];
      const peer = await observePeer(call.peer, candidates).catch(() => null);
      if (moving) {
        observation.placement = snapshotPlacement({ peer, reference, principal: call.principal, projects, root, sessionId });
        // Record what the launch/registry comparison would do with an actual synthetic pin.
        // Neither that comparison nor a diagnostic hook has qualified as fresh placement.
        const shadowContext = observation.placement.registryMatchesLaunch ? { unit, audience, workspace: peer.workspace } : null;
        observation.shadowRead = reads.read(grant, shadowContext, call.args.revision) !== null;
        if (compareTopology) observation.topology = compareTopology(reads, grant, shadowContext, call.args.revision);
        if (mode === "roots-settings-remove" && ordinal === 1) await removeFixtureDirectory(root);
        audit.record({ kind: "system", component: "synthetic-read" }, "read", observation.placement.sameLifetime ? unit : null, "placement-unqualified");
        return { receipt, source: null };
      }
      const member = peer && reference && peer.depth === 1 && samePeer(reference, peer)
        && call.principal.agent === "claude" && call.principal.sessionId === sessionId;
      // Withdraw the source via the actual workbench while the last read is in flight.
      if (mode === "baseline" && ordinal === 7) await post("enrollment", { action: "withdraw", id: enrollment });
      const context = member ? { unit, audience, workspace: peer.workspace } : null;
      if (remap) {
        const source = remap.observe({ receipt, peer, reference, context, grant, revision: call.args.revision, reads });
        audit.record({ kind: "system", component: "synthetic-read" }, "read", context?.unit ?? null, "placement-unqualified");
        return { receipt, source };
      }
      const source = reads.read(grant, context, call.args.revision);
      audit.record({ kind: "system", component: "synthetic-read" }, "read", context?.unit ?? null, source ? "disclosed" : "unavailable");
      return { receipt, source };
    },
  });
  const server = startServer({
    db, engine: new Engine(db, []), requests: new Requests(), webDir: join(root, "web"), dataDir, port,
    integrations, workbenchKey, instance,
    messaging: { tools, grants, projects, access, agentKey: () => key, bindLimiter: new BindLimiter(),
      messenger: new Messenger(db, integrations, { projects, access }) },
  });
  try {
    await once(server, "listening");
    const project = remap?.project ?? projects.register(workspace);
    assert.ok(project.ok);
    if (topology) compareTopology = await prepareTopology(root, projects, project.root, mode === "topology-git");
    else if (moving) await prepareWorkspaceTrial(root, projects, project.root, workspaceMode);
    await post("enrollment", { action: "enroll", root: project.root, id: enrollment });
    await post("records", { action: "submit", id: item, item, enrollment, predecessor: null, body: "Superseded synthetic measurement." });
    await post("records", { action: "correct", id: revision, item, enrollment, predecessor: item, body: quote, grounds: "Updated synthetic reading." });
    const ownerView = await fetch(base + "/api/v1/knowledge/records?enrollment=" + enrollment, { headers });
    assert.equal(ownerView.status, 200);
    const { rows: ownerRows } = await ownerView.json();
    assert.equal(ownerRows.length, 1);
    assert.equal(ownerRows[0].id, revision);
    const expected = { version: 1, kind: "project-evidence", provenance: "owner-submission", source: item, revision, digest,
      observedAt: ownerRows[0].observedAt, quote };
    const file = fileURLToPath(new URL(roots || worker ? "./roots-relay.mjs" : "../../src/relay/relay.ts", import.meta.url));
    const args = roots || worker ? [] : ["--client", "claude", "--session-env", "CLAUDE_CODE_SESSION_ID"];
    const peers = [{ name: "observation", file, args, dataDir }];
    const run = await runInvocations({
      root, workspace, sessionId, peers, pinnedRevision: revision, observeHook: false,
      ...(moving && { scenario: worker ? mode : ["workspace-nested", "workspace-worktree"].includes(workspaceMode) ? workspaceMode : "workspace-change",
        allowProjectB: workspaceMode === "workspace-added" && !settingsProjectB, settingsProjectB }),
      async onStart(value) {
        setStopped(false);
        harness = value;
        const harnessStart = (await lookUpStartTimesAsync([value.pid]))?.get(value.pid)?.start;
        assert.ok(harnessStart);
        reference = await bindLaunchedClaudeRelay(harness, { sessionId, workspace, harnessStart, relayFile: file, relayArgs: args, peers });
        grant = { unit, audience, enrollment, revision, digest, expiresAt: Date.now() + 120000 };
      },
      onStopped() { setStopped(true); },
    });
    const rows = audit.recent(20).filter(row => row.action === "read");
    if (moving || remap) {
      const report = worker ? gradeWorkerWorkspace(calls, run, sessionId, mode)
        : remap ? remap.grade(run, sessionId, expected) : gradeWorkspaceReads(calls, run, sessionId, workspaceMode);
      if (worker) {
        await attachRoots(report, run, dataDir);
        verifyWorkerObservations(report);
      }
      if (topology) {
        gradeTopology(report, mode === "topology-git");
        report.mode = mode;
      }
      if (roots) await gradeRoots(report, run, mode, dataDir);
      assert.equal(rows.length, calls.length);
      assert.ok(rows.every(row => row.outcome === "placement-unqualified"));
      assert.ok(!JSON.stringify(rows).includes(quote) && !JSON.stringify(rows).includes(revision));
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    gradePinnedReads(calls, run, sessionId, expected);
    assert.equal(rows.length, 7);
    assert.equal(rows.filter(row => row.outcome === "disclosed" && row.subject === unit).length, 5);
    assert.ok(!JSON.stringify(rows).includes(quote));
    console.log("7 native reads through engine HTTP: 5 disclosed; 1 peer unavailable; 1 enrollment withdrawn before disclosure.");
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    db.close();
  }
}
