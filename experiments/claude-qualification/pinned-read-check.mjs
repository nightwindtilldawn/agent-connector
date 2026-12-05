// Exercise one disposable project, one pinned owner submission, and a real Claude MCP read.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDb } from "../../src/db.ts";
import { OwnerCuration } from "../../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../../src/knowledge/enrollment.ts";
import { PinnedSourceReads } from "../../src/knowledge/pinned-source.ts";
import { AuditLog } from "../../src/messaging/audit.ts";
import { Projects } from "../../src/messaging/projects.ts";
import { runInvocations } from "./invocation-driver.mjs";
import { startSampleEndpoint } from "./invocation-engine.mjs";
import { nativeUseForReceipt } from "./invocation-grader.mjs";
import { launchReference } from "./launch-reference.mjs";
import { observePeer, samePeer } from "./observe-peer.mjs";

assert.equal(process.platform, "win32");
const temp = await realpath(tmpdir());
const root = await mkdtemp(join(temp, "ac-pinned-read-"));
const workspace = join(root, "workspace");
const db = openDb(":memory:");
let endpoint;
let stopped = true;
try {
  await mkdir(workspace);
  const registered = new Projects(db).register(workspace);
  assert.ok(registered.ok);
  const enrollments = new KnowledgeEnrollment(db);
  const store = new OwnerCuration(db, enrollments);
  const pins = new PinnedSourceReads(db);
  const audit = new AuditLog(db);
  const enrollment = randomUUID();
  const revision = randomUUID();
  const quote = "The synthetic calibration batch is violet. " + randomUUID();
  const digest = createHash("sha256").update(quote).digest("hex");
  enrollments.change({ action: "enroll", root: registered.root, id: enrollment });
  store.change({ action: "submit", enrollment, item: revision, id: revision, predecessor: null, body: quote });
  const observedAt = store.read(enrollment, revision).rows[0].observedAt;
  const expected = { version: 1, kind: "project-evidence", provenance: "owner-submission", source: revision, revision, digest, observedAt, quote };

  const sessionId = randomUUID();
  const unit = randomUUID();
  const audience = randomUUID(); // Fixed loopback model, foreground sessions, private disposable transcripts, no hooks.
  let grant = { unit, audience, enrollment, revision, digest, expiresAt: Date.now() + 120000 };
  let reference, harness;
  let ordinal = 0;
  endpoint = await startSampleEndpoint(root, async socket => {
    const n = ++ordinal;
    if (n === 2) {
      // Simulate an incomplete inventory for one concurrent call. The third call still has its own observation.
      await assert.rejects(observePeer(socket, []), /Expected one fixture harness/);
      return { n, unit: null };
    }
    const peer = await observePeer(socket, [harness]);
    assert.ok(peer.depth === 1 && samePeer(reference, peer));
    return { n, peer, unit };
  }, {
    readPinnedSource(call, requested) {
      // The final read was dispatched before this fixture withdrawal and has already passed its OS observation.
      if (call.n === 7) grant = null;
      const context = call.unit ? { unit: call.unit, audience, workspace: call.peer.workspace } : null;
      const source = pins.read(grant, context, requested);
      audit.record({ kind: "system", component: "fixture-memory-read" }, "fixture-read", call.unit, source ? "disclosed" : "unavailable");
      return source;
    },
  });
  const marker = join(root, "relay.pid");
  const run = await runInvocations({
    root, workspace, sessionId, pinnedRevision: revision, observeHook: false,
    peers: [{ name: "observation", file: fileURLToPath(new URL("./invocation-relay.mjs", import.meta.url)), args: [endpoint.dataDir, marker] }],
    async onStart(value) {
      stopped = false;
      harness = value;
      reference = await launchReference(harness, marker, workspace, sessionId);
    },
    onStopped() { stopped = true; },
  });
  const { calls } = endpoint.report();
  assert.equal(calls.length, 7);
  assert.equal(new Set(calls.map(c => c.receipt)).size, 7);
  const ids = run.expected;
  const placement = new Map([[ids.first, null], [ids.batchA, null], [ids.batchB, null], [ids.mixed, null],
    [ids.child, ids.delegate], [ids.child2, ids.delegate2], [ids.last, null]]);
  for (const call of calls) {
    const use = nativeUseForReceipt(call.receipt, run.stream, sessionId, ["mcp__observation__memory_get_source"]);
    assert.ok(placement.has(use.id));
    assert.equal(use.parentToolUseId, placement.get(use.id));
    placement.delete(use.id);
    const denied = call.n === 2 || call.n === 7;
    if (call.n === 2) assert.ok([ids.batchA, ids.batchB].includes(use.id));
    if (call.n === 7) assert.equal(use.id, ids.last);
    const result = run.stream.find(event => event.kind === "result" && event.receipt === call.receipt);
    assert.deepEqual(result.source, denied ? null : expected);
  }
  assert.equal(placement.size, 0);
  assert.equal(run.modelRequests.unexpectedPath + run.modelRequests.rejected, 0);
  const rows = audit.recent(20).filter(row => row.action === "fixture-read");
  assert.equal(rows.length, 7);
  assert.equal(rows.filter(row => row.subject === unit && row.outcome === "disclosed").length, 5);
  assert.ok(!JSON.stringify(rows).includes(quote) && !JSON.stringify(rows).includes(revision));
  console.log("7 native memory_get_source calls: 3 parent and 2 worker disclosures, 1 unavailable peer, 1 revoked before disclosure.");
} finally {
  db.close();
  await endpoint?.close();
  if (stopped) {
    const target = await realpath(root);
    assert.ok(target === root && dirname(target) === temp && basename(target).startsWith("ac-pinned-read-"));
    await rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 200 });
  } else console.error("Retained disposable CLI fixture:", root);
}
