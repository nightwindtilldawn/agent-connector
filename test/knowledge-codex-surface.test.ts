import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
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
  QUALIFIED_CODEX_SUBSCRIPTION_BUILDS,
} from "../src/knowledge/codex-task-launcher.ts";
import { parseQualifiedBuilds } from "../src/knowledge/qualified-builds.ts";
import type { ClaudeTaskReads } from "../src/knowledge/task-reads.ts";

const old = QUALIFIED_CODEX_BUILDS[0];
const candidate = { ...old, version: "1.0.0", sha256: "1".repeat(64), toolSurface: "message_user" as const };

test("0.177.4 is bound to the reviewed generated report and has no subscription or genuine pilot authority", () => {
  const build = QUALIFIED_CODEX_BUILDS.find((b) => b.version === "0.177.4");
  assert.ok(build);
  assert.equal(build.sha256, "1b282960b16ec4295ca060ea1dd3f7db6825f6d4c5f030c8e63fb78ab717c418");
  assert.equal(build.toolSurface, "message_user");
  assert.deepEqual(build.profiles, ["read", "observe"]);
  assert.equal(build.pilotEvidence, undefined);
  assert.ok(!QUALIFIED_CODEX_SUBSCRIPTION_BUILDS.some((b) => b.version === build.version || b.sha256 === build.sha256));

  assert.equal(build.evidence, "experiments/codex-qualification/compatibility/0.177.4.json");
  const raw = readFileSync(new URL(`../${build.evidence}`, import.meta.url));
  assert.equal(createHash("sha256").update(raw).digest("hex"), "727c95064bccca4a4b195939320e457789b8c2724ae0b8e3fda8a7989350081d");
  const report = JSON.parse(raw.toString("utf8"));
  assert.equal(report.revision, "ff01e62aea4fbf07014794ee3f9d168114abb8e0");
  assert.equal(report.checked, build.qualified);
  assert.equal(report.version, build.version);
  assert.equal(report.sha256, build.sha256);
  assert.equal(report.surface, build.toolSurface);
  assert.equal(report.recipient, "generated loopback");
  assert.equal(report.dirty, false);
  assert.equal(report.genuine, false);
  assert.equal(report.verdict, "compatible");
  assert.equal(report.checks.length, 1);
  assert.equal(report.checks[0].ok, true);
  assert.ok(completeCodexEvidence(report.checks[0].summary, build));
  assert.ok(!completeCodexEvidence(report.checks[0].summary, { ...build, toolSurface: "legacy" }));
});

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
