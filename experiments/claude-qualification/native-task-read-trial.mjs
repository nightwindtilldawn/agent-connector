// All records, grants, provider requests and outputs in this composition are disposable.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { lookUpStartTimesAsync } from "../../src/live.ts";
import { AgentTools } from "../../src/messaging/agent-tools.ts";
import { AuditLog } from "../../src/messaging/audit.ts";
import { Projects } from "../../src/messaging/projects.ts";
import { bindLaunchedClaudeRelay } from "./controlled-launch-reference.mjs";
import { runInvocations } from "./invocation-driver.mjs";
import { nativeUseForReceipt } from "./invocation-grader.mjs";
import { observePeer, samePeerLifetime } from "./observe-peer.mjs";
import { withholdFirstProposal } from "./proposal-retry.mjs";
import { startReadWorkbench } from "./read-workbench.mjs";
import { createTaskCollectionFixture } from "./task-collection-reads.ts";
import { proposalIds, query, taskIds, taskPropose, taskRead, taskSearch } from "./task-read-script.mjs";

async function seed(workbench, fixture, projects, root, scope) {
  // Enroll and withdraw a real synthetic B first. Its records remain in the same DB as A.
  const register = async name => {
    const folder = join(root, name);
    await mkdir(folder);
    const project = projects.register(folder);
    assert.ok(project.ok);
    return project.root;
  };
  const scoped = fixture.db.prepare("INSERT INTO fixture_record_scope (enrollment,item,collection,audience) VALUES (?,?,?,?)");
  const submit = async (enrollment, collection, audience, body) => {
    const id = randomUUID();
    await workbench.post("records", { action: "submit", enrollment, item: id, id, predecessor: null, body });
    if (collection) scoped.run(enrollment, id, collection, audience);
    return { revision: id, digest: createHash("sha256").update(body).digest("hex"), quote: body };
  };
  const foreign = randomUUID();
  await workbench.post("enrollment", { action: "enroll", id: foreign, root: await register("project-b") });
  await submit(foreign, scope.collection, scope.audience, query + " restrictedonly foreign");
  await workbench.post("enrollment", { action: "withdraw", id: foreign });
  await workbench.post("enrollment", { action: "enroll", id: scope.enrollment, root: await register("workspace") });
  const allowed = [];
  for (let i = 0; i < 12; i++) allowed.push(await submit(scope.enrollment, scope.collection, scope.audience, query + " " + randomUUID()));
  await submit(scope.enrollment, scope.collection, randomUUID(), query + " restrictedonly wrong audience");
  await submit(scope.enrollment, randomUUID(), scope.audience, query + " restrictedonly other collection");
  await submit(scope.enrollment, null, null, query + " restrictedonly unclassified");
  const newest = allowed.at(-1);
  const record = (await workbench.records(scope.enrollment)).find(row => row.id === newest.revision);
  assert.equal(record.body, newest.quote);
  return {
    matches: allowed.slice(-10).reverse().map(({ revision, digest }) => ({ revision, digest })),
    source: { version: 1, kind: "project-evidence", provenance: "owner-submission", source: newest.revision, revision: newest.revision,
      digest: newest.digest, observedAt: record.observedAt, quote: newest.quote },
  };
}

function grade(run, calls, expected, sessionId, enrollment, candidate = null, withdrawn = false) {
  const sequence = candidate ? proposalIds : taskIds;
  assert.deepEqual(run.modelSteps, [...sequence, "parent-done"]);
  assert.equal(run.modelRequests.rejected + run.modelRequests.unexpectedPath, 0);
  for (const [label, location] of [["pwdA", "A"], ["pwdB", "B"]]) {
    const result = run.stream.filter(e => e.kind === "result" && e.id === run.expected[label]);
    assert.equal(result.length, 1);
    assert.ok(!result[0].isError && result[0].pwdLocation === location);
  }
  const move = run.stream.filter(e => e.id === run.expected.moveB);
  assert.ok(move.length === 2 && move[0].command === "cd ../project-b" && move[1].isError === false);
  const checks = new Map(candidate ? [
    ["searchA", ["matches", expected.matches]], ["readB", ["source", expected.source]],
    ["proposeB", ["candidate", withdrawn ? null : { id: candidate.id, status: "candidate" }]], ["proposeInvalid", ["candidate", null]], ["proposeRevoked", ["candidate", null]],
  ] : [
    ["searchA", ["matches", expected.matches]], ["readA", ["source", expected.source]],
    ["searchB", ["matches", expected.matches]], ["readB", ["source", expected.source]],
    ["searchRestricted", ["matches", []]], ["searchAbsent", ["matches", []]],
    ["missingMember", ["matches", null]], ["missingAudience", ["source", null]], ["revoked", ["source", null]],
  ]);
  assert.equal(calls.length, checks.size);
  for (const { receipt, member, recipient, revoked, request } of calls) {
    const use = nativeUseForReceipt(receipt, run.stream, sessionId, [taskSearch, taskRead, ...(candidate ? [taskPropose] : [])]);
    assert.equal(use.parentToolUseId, null);
    const label = sequence.find(name => run.expected[name] === use.id);
    const check = checks.get(label);
    assert.ok(check, "Unexpected native task use.");
    checks.delete(label);
    const [key, value] = check;
    assert.equal(use.name, key === "candidate" ? taskPropose : key === "matches" ? taskSearch : taskRead);
    if (key === "candidate") {
      const { revision, digest } = expected.source;
      const supplied = use.finding?.digest;
      assert.match(supplied, /^[0-9a-f]{64}$/);
      assert.equal(supplied === digest, label !== "proposeInvalid");
      assert.deepEqual(use.finding, { kind: "observation", revision, digest: supplied, start: 0, end: 7 });
      if (label === "proposeB") assert.equal(candidate.request, request);
    }
    const result = run.stream.find(e => e.kind === "result" && e.receipt === receipt);
    assert.deepEqual(result.taskPayload, { receipt, ...(value !== null && { authorizedEnrollment: enrollment }), [key]: value });
    assert.equal(member, label !== "missingMember");
    assert.equal(recipient, label !== "missingAudience");
    assert.equal(revoked, !withdrawn && (label === "revoked" || label === "proposeRevoked"));
  }
  assert.equal(checks.size, 0);
}

// Compare the disposable owner's source history, project enrollment and governance before and after the actual calls.
function ownerState(db) {
  return ["knowledge_revisions", "knowledge_enrollments", "fixture_record_scope", "agent_access_revocations", "agent_project_directions", "agent_pair_approvals"]
    .map(table => db.prepare("SELECT * FROM " + table + " ORDER BY rowid").all().map(row => ({ ...row })));
}

export async function trial(root, setStopped, mode = "task-collection") {
  const retry = mode === "task-proposal-retry";
  const durable = mode === "task-proposal-durable";
  const proposals = mode === "task-proposals" || retry || durable;
  const sessionId = randomUUID();
  const scope = { enrollment: randomUUID(), unit: randomUUID(), audience: randomUUID(), collection: randomUUID(),
    operations: proposals ? ["search", "read", "propose"] : ["search", "read"], expiresAt: Date.now() + 120000 };
  const fixture = createTaskCollectionFixture(scope, undefined, durable ? root : undefined);
  const projects = new Projects(fixture.db);
  const audit = new AuditLog(fixture.db);
  const tools = new AgentTools();
  const calls = [];
  let committedRows, committedInput, afterWithdrawal;
  let persistedCandidate;
  let harness, reference, approvedRecipient;
  const descriptors = [
    ["memory_search", "matches", { query: { type: "string" } }],
    ["memory_get_source", "source", { revision: { type: "string" }, digest: { type: "string" } }],
  ];
  if (proposals) descriptors.push(["memory_propose", "candidate", { kind: { type: "string", enum: ["observation"] },
    revision: { type: "string" }, digest: { type: "string" }, start: { type: "integer" }, end: { type: "integer" } }]);
  for (const [name, field, properties] of descriptors) {
    const fields = Object.keys(properties);
    tools.register({
      name, description: field === "candidate" ? "Submit a structured observation about the fixture source." : "Inspect the fixture task's synthetic evidence.",
      requiredTrust: "corroborated",
      inputSchema: { type: "object", properties, required: fields, additionalProperties: false },
      async run(call) {
        assert.deepEqual(Object.keys(call.args).sort(), [...fields].sort());
        assert.ok(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(call.idempotencyKey), "Expected a relay-generated v4 request key.");
        const n = calls.length + 1;
        const peer = await observePeer(call.peer, !proposals && n === 7 ? [] : [harness]).catch(() => null);
        const member = !!peer && !!reference && peer.depth === 1 && samePeerLifetime(reference, peer) &&
          call.principal.agent === "claude" && call.principal.sessionId === sessionId;
        const recipient = approvedRecipient === scope.audience && (proposals || n !== 8);
        const revoked = !retry && n === (proposals ? 5 : 9);
        if (revoked) fixture.revoke();
        // The task grant selects the enrolled project even after a real move to B. No cwd is needed for this lookup.
        const context = member && recipient ? { unit: scope.unit, audience: approvedRecipient } : null;
        const value = field === "candidate" ? fixture.propose(context, call.args, call.idempotencyKey) :
          field === "matches" ? fixture.search(context, call.args.query, call.idempotencyKey)
          : fixture.read(context, call.args.revision, call.args.digest, call.idempotencyKey);
        if (retry) assert.ok(Date.now() < scope.expiresAt, "Withdrawal control must run with an unexpired task grant.");
        if (retry && field === "candidate" && !committedRows) {
          assert.ok(value?.id);
          committedInput = structuredClone(call.args);
          committedRows = fixture.db.prepare("SELECT * FROM fixture_candidates").all();
          assert.equal(committedRows.length, 1);
          assert.equal(committedRows[0].id, value.id);
          await workbench.post("enrollment", { action: "withdraw", id: scope.enrollment });
          afterWithdrawal = ownerState(fixture.db);
        } else if (retry && committedRows && call.idempotencyKey === committedRows[0].request) {
          assert.deepEqual(call.args, committedInput, "Relay changed the proposal during its same-key retry.");
        }
        const receipt = "fixture-result:" + randomUUID();
        calls.push({ receipt, member, recipient, revoked, request: call.idempotencyKey });
        audit.record({ kind: "system", component: "fixture-task" }, name, member ? scope.unit : null, value === null ? "unavailable" : "returned");
        return { receipt, ...(value !== null && { authorizedEnrollment: scope.enrollment }), [field]: value };
      },
    });
  }
  const workbench = await startReadWorkbench(root, fixture.db, projects, tools);
  try {
    await workbench.ready;
    const withheld = retry ? withholdFirstProposal(workbench.server) : null;
    const expected = await seed(workbench, fixture, projects, root, scope);
    const before = proposals ? ownerState(fixture.db) : null;
    const workspace = join(root, "workspace");
    const file = fileURLToPath(new URL("../../src/relay/relay.ts", import.meta.url));
    const args = ["--client", "claude", "--session-env", "CLAUDE_CODE_SESSION_ID"];
    const peers = [{ name: "observation", file, args, dataDir: join(root, "fixture-engine") }];
    const run = await runInvocations({
      root, workspace, sessionId, peers, scenario: proposals ? "task-proposals" : mode,
      async onStart(value) {
        setStopped(false);
        harness = value;
        const harnessStart = (await lookUpStartTimesAsync([value.pid]))?.get(value.pid)?.start;
        reference = await bindLaunchedClaudeRelay(harness, { sessionId, workspace, harnessStart, relayFile: file, relayArgs: args, peers });
        // Only this coordinator-launched loopback model and disposable profile are approved for the experiment.
        assert.match(value.recipientProfile.modelUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
        assert.equal(value.configDir, join(root, "claude"));
        assert.deepEqual(JSON.parse(await readFile(value.recipientProfile.settings, "utf8")), {});
        approvedRecipient = scope.audience;
      },
      onStopped() { setStopped(true); },
    });
    if (proposals) {
      const candidates = fixture.db.prepare("SELECT * FROM fixture_candidates").all();
      assert.equal(candidates.length, 1);
      const candidate = candidates[0];
      assert.match(candidate.project, /^[a-f0-9]{64}$/);
      const registeredRoot = projects.placeUncached(workspace).project.id;
      assert.equal(before[1].find(row => row.id === candidate.enrollment).root, registeredRoot);
      assert.deepEqual([candidate.unit, candidate.enrollment, candidate.collection, candidate.audience, candidate.item, candidate.revision,
        candidate.digest, candidate.start, candidate.end, candidate.kind, candidate.status], [scope.unit, scope.enrollment, scope.collection, scope.audience,
        expected.source.source, expected.source.revision, expected.source.digest, 0, 7, "observation", "candidate"]);
      if (retry) {
        const first = calls[2];
        assert.ok(first.member && first.recipient && !first.revoked);
        assert.deepEqual(withheld(), { receipt: first.receipt, authorizedEnrollment: scope.enrollment, candidate: { id: candidate.id, status: "candidate" } });
        assert.ok(!run.stream.some(e => e.receipt === first.receipt), "The withheld acknowledgement reached Claude.");
        assert.equal(calls[3].request, first.request, "The native relay must retry the original request.");
        assert.equal(new Set(calls.map(c => c.request)).size, calls.length - 1);
        grade(run, calls.filter(c => c !== first), expected, sessionId, scope.enrollment, candidate, true);
        assert.deepEqual(candidates, committedRows);
        assert.deepEqual(ownerState(fixture.db), afterWithdrawal);
        // Only the owner's explicit withdrawal may change the original governance snapshot.
        const withdrawn = afterWithdrawal[1].find(row => row.id === scope.enrollment);
        assert.ok(Number.isSafeInteger(withdrawn.withdrawn_at));
        const expectedEnrollments = before[1].map(row => row.id === scope.enrollment
          ? { ...row, root: null, directory_identity: null, withdrawn_at: withdrawn.withdrawn_at }
          : row);
        assert.deepEqual(afterWithdrawal, [before[0], expectedEnrollments, ...before.slice(2)]);
        const operations = fixture.db.prepare("SELECT action, count(*) AS n FROM audit_log WHERE action IN ('propose', 'proposal-denied', 'proposal-replay') GROUP BY action ORDER BY action").all();
        assert.deepEqual(operations.map(r => [r.action, r.n]), [["proposal-denied", 3], ["propose", 1]]);
        console.log("Committed 1 synthetic candidate, withheld its acknowledgement, withdrew enrollment and observed the relay retry the original key. The retry and two new requests returned no candidate or scope; the ledger retained exactly the original candidate.");
        return;
      }
      grade(run, calls, expected, sessionId, scope.enrollment, candidate);
      assert.deepEqual(ownerState(fixture.db), before, "A proposal changed owner-controlled state.");
      const writes = audit.recent(30).filter(row => row.actor.component === "fixture-task" && row.action === "memory_propose");
      assert.equal(writes.length, 3);
      assert.equal(writes.filter(row => row.outcome === "returned" && row.subject === scope.unit).length, 1);
      assert.equal(writes.filter(row => row.outcome === "unavailable" && row.subject === scope.unit).length, 2);
      if (durable) persistedCandidate = candidate;
      console.log("5 native memory calls: A search, A source read from B, 1 A candidate from B, 1 rejected digest, 1 rejected after revocation. Owner source and governance rows unchanged.");
      return;
    }
    grade(run, calls, expected, sessionId, scope.enrollment);
    const rows = audit.recent(20).filter(row => row.actor.component === "fixture-task");
    assert.equal(rows.length, 9);
    assert.equal(rows.filter(row => row.outcome === "unavailable").length, 3);
    assert.ok(rows.every(row => row.subject === null || row.subject === scope.unit));
    const usage = fixture.db.prepare("SELECT count(*) AS calls, sum(items) AS items, sum(bytes) AS bytes FROM fixture_task_debits WHERE unit=?").get(scope.unit);
    const encodedSize = value => Buffer.byteLength(JSON.stringify(value), "utf8");
    assert.equal(usage.calls, 6);
    assert.equal(usage.items, 22);
    assert.equal(usage.bytes, 2 * (encodedSize(expected.matches) + encodedSize(expected.source) + encodedSize([])));
    console.log("9 native memory calls. A and B each returned the same 10 of 12 permitted A revisions and the exact selected A excerpt. Restricted and absent searches each returned zero. Unknown member, unavailable recipient and revoked grant each returned null.");
  } finally {
    workbench.server.closeAllConnections();
    await new Promise(resolve => workbench.server.close(resolve));
    fixture.db.close();
    if (persistedCandidate) {
      const saved = new DatabaseSync(join(root, "proposal-fixture.sqlite"), { readOnly: true });
      try {
        assert.deepEqual(saved.prepare("SELECT * FROM fixture_candidates").all(), [persistedCandidate]);
        assert.deepEqual(saved.prepare("SELECT subject, reason FROM audit_log WHERE action='propose'").all().map(r => [r.subject, r.reason]),
          [[persistedCandidate.id, scope.unit]]);
        const usage = saved.prepare("SELECT project, count(*) AS calls FROM knowledge_read_debits WHERE unit=? GROUP BY project").all(scope.unit);
        assert.deepEqual(usage.map(r => [r.project, r.calls]), [[persistedCandidate.project, 2]]);
        console.log("Reopened generated ledger: 1 unverified candidate, original unit and source provenance, 1 proposal audit event and 2 read debits.");
      } finally { saved.close(); }
    }
  }
}
