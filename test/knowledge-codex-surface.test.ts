import assert from "node:assert/strict";
import { test } from "node:test";
import { completeCodexEvidence, requestedSurface } from "../experiments/codex-qualification/generated-evidence.ts";
import { type CodexToolSurface, codexSurfaceLabel, parseCodexLoopbackBuilds } from "../src/knowledge/codex-surface.ts";
import {
  CODEX_LOOPBACK_OBSERVE_PROFILE,
  CODEX_LOOPBACK_READ_PROFILE,
  CODEX_SUBSCRIPTION_READ_PROFILE,
  codexLoopbackProfile,
  codexPilotProfile,
  createCodexTaskLauncher,
  QUALIFIED_CODEX_BUILDS,
} from "../src/knowledge/codex-task-launcher.ts";
import { parseQualifiedBuilds } from "../src/knowledge/qualified-builds.ts";
import type { ClaudeTaskReads } from "../src/knowledge/task-reads.ts";

const old = QUALIFIED_CODEX_BUILDS[0];
const candidate = { ...old, version: "1.0.0", sha256: "1".repeat(64), toolSurface: "message_user" as const };

test("generated registry is strict across both contracts and never extends ordinary subscription parsing", () => {
  const table = parseCodexLoopbackBuilds([old, candidate]);
  assert.equal(table.length, 2);
  assert.equal(table[0].toolSurface, undefined);
  assert.equal(table[1].toolSurface, "message_user");
  assert.ok(Object.isFrozen(table) && Object.isFrozen(table[1]) && Object.isFrozen(table[1].profiles));
  assert.deepEqual(parseQualifiedBuilds([candidate]), []);
  for (const invalid of [
    { version: old.version },
    { sha256: old.sha256 },
    { profiles: ["observe"] },
    { extra: false },
    ...[null, undefined, "", "unknown", "constructor", ["legacy"], "__proto__"].map((toolSurface) => ({ toolSurface })),
  ])
    assert.deepEqual(parseCodexLoopbackBuilds([old, { ...candidate, ...invalid }]), []);
  assert.throws(() => codexSurfaceLabel("unknown" as CodexToolSurface));
});

test("legacy trust and pilot profiles do not carry over to the reviewed question namespace", () => {
  assert.equal(CODEX_LOOPBACK_READ_PROFILE, "ec3ee15eea9c37354136480dc30074aab18552b804f78e20f6cbaca78327bc45");
  assert.equal(CODEX_LOOPBACK_OBSERVE_PROFILE, "1ea03c48b0751e772c4e0742a0aa983eb00d4260c5ca02363afbedbe05c9e243");
  assert.equal(CODEX_SUBSCRIPTION_READ_PROFILE, "a03a2aa1016be1b7d20c1843af711b58d39919ab5da0d3ee3ef79d1b10749ec1");
  assert.equal(codexPilotProfile("reference", false), "a0a52a65c4bad41528e6a164b9ff3dea5a472d092385448d5262de597858670f");
  const host = { store: {} as ClaudeTaskReads, modelUrl: "http://127.0.0.1:4545/v1", toolSurface: candidate.toolSurface };
  for (const observations of [false, true]) {
    const profile = codexLoopbackProfile(observations, "message_user");
    assert.equal(typeof createCodexTaskLauncher({ ...host, profile, observations }), "function");
    assert.throws(() => createCodexTaskLauncher({ ...host, profile, observations, toolSurface: "legacy" }));
    assert.throws(() => createCodexTaskLauncher({ ...host, observations, profile: codexLoopbackProfile(observations) }));
  }
  assert.throws(() => createCodexTaskLauncher({ ...host, profile: CODEX_SUBSCRIPTION_READ_PROFILE, subscription: true, modelUrl: undefined }));
  assert.throws(() => codexPilotProfile("reference", true, "message_user"));
  assert.throws(() => codexPilotProfile("read", false, "message_user"));
  assert.notEqual(codexPilotProfile("reference", false, "message_user"), codexPilotProfile("reference", false));
});

test("the new contract requires an explicit generated-only check and cannot be recorded", () => {
  const opt = "--surface=message_user";
  assert.equal(requestedSurface(true, new Set()), "legacy");
  assert.equal(requestedSurface(true, new Set([opt])), "message_user");
  assert.throws(() => requestedSurface(false, new Set([opt])));
  for (const flag of ["--genuine", "--record"]) assert.throws(() => requestedSurface(true, new Set([opt, flag])));
});

test("a successful exit cannot compensate for incomplete or mismatched generated evidence", () => {
  const surface = candidate.toolSurface;
  const profiles = {
    read: codexLoopbackProfile(false, surface),
    observe: codexLoopbackProfile(true, surface),
    push: codexPilotProfile("reference", false, surface),
  };
  const base = ["spawned", "bound"];
  const context = [...base, "call:context", "released"];
  const audit = (...ops: string[]) => ["knowledge-grant:recorded", ...ops, "knowledge-revoke:recorded"];
  const answer = {
    outcome: "answer",
    modelRequests: 4,
    debits: 2,
    stages: [...base, "call:search", "call:read", "result"],
    audit: audit("search:admitted", "read:admitted"),
  };
  const refused = { outcome: "refused", modelRequests: 2, debits: 1, stages: [...base, "call:search"], audit: audit("search:admitted") };
  const question = { ...answer, userInput: "refused by Codex", spelling: "namespaced" };
  const summary = {
    provider: "generated loopback",
    surface,
    profiles,
    version: candidate.version,
    sha256: candidate.sha256,
    results: [
      { ...answer, arm: "read", modelRequests: 3 },
      {
        ...answer,
        arm: "observe",
        observation: { ownerVisible: true, contentFreeAudit: true, receipt: "candidate" },
        stages: [...base, "call:search", "call:read", "call:propose", "result"],
        audit: audit("search:admitted", "read:admitted", "propose:candidate"),
      },
      {
        ...answer,
        arm: "bad-args",
        stages: [...base, "call:search", "call:search", "call:read", "result"],
        audit: audit("search:unavailable", "search:admitted", "read:admitted"),
      },
      { ...refused, arm: "stop" },
      { ...refused, arm: "deadline" },
      { ...question, arm: "user-input" },
      { ...question, arm: "user-input-legacy", spelling: "legacy" },
      { ...question, ...refused, arm: "user-input-stop", debits: 0, stages: base, audit: audit() },
      { arm: "push", outcome: "answer", modelRequests: 2, pushedBytes: 1024, stages: [...context, "call:reference", "result"] },
      ...["push-lapsed", "push-revoked", "push-checkpoint-failure"].map((arm) => ({ arm, outcome: "refused", modelRequests: 0, stages: context })),
      {
        arm: "two-thread attribution",
        build: candidate.version,
        threads: 2,
        callsAttributed: 2,
        sameHomeRestart: true,
        ephemeralResumeRefused: true,
        modelRequests: 4,
      },
    ],
  };
  assert.ok(completeCodexEvidence(summary, candidate));
  assert.ok(!completeCodexEvidence(summary, old));
  for (const change of [
    { sha256: old.sha256 },
    { surface: "legacy" },
    { profiles: { ...profiles, observe: profiles.read } },
    { results: summary.results.slice(1) },
  ])
    assert.ok(!completeCodexEvidence({ ...summary, ...change }, candidate));
  for (const [i, row] of summary.results.entries()) {
    const copy = structuredClone(summary);
    copy.results[i] = { ...row, modelRequests: 99 };
    assert.ok(!completeCodexEvidence(copy, candidate));
    copy.results[i] = { ...row };
    Object.assign(copy.results[i], { stages: [], audit: ["read:admitted"], sameHomeRestart: false });
    assert.ok(!completeCodexEvidence(copy, candidate));
  }
});
