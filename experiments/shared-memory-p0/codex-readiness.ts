// Private, offline gap inventory. Never consume this result as permission to dispatch.
// Only the compiled recipient, authoritative registries and an independently verified
// evidence source could establish those capabilities. This module cannot create any of them.
import { codexSurfaceLabel, type CodexToolSurface } from "../../src/knowledge/codex-surface.ts";
import { CODEX_SUBSCRIPTION_MODEL, CODEX_SURFACE, QUALIFIED_CODEX_SUBSCRIPTION_BUILDS } from "../../src/knowledge/codex-task-launcher.ts";
import { studySettingsDigest } from "../codex-qualification/study-tools.ts";
import { prepareExecution } from "./codex-execution.ts";
import { actionExamples } from "./codex-action-cases.ts";
import { practiceStudy } from "./codex-practice.ts";
import type { CodexStudy } from "./codex-trial.ts";
import { trialDigest } from "./trial.ts";

export interface StudyTarget {
  recipient: "chatgpt-subscription";
  role: "full-lookup-and-push";
  surface: CodexToolSurface;
}

const requirements = [
  "held-out-cases",
  "equivalent-grants",
  "full-lookup-parity",
  "qualified-delivery",
  "qualified-metering",
  "independent-zero-spend-proof",
  "owner-run-approval",
] as const;
export interface EvidenceReference {
  kind: (typeof requirements)[number] | "owner-subscription-registration";
  scopeDigest: string;
  artifactDigest: string;
}
type Blocker =
  | { category: "proposal"; code: "invalid-input" | "retained-plan" | "retained-execution" | "public-practice" | "invalid-reference" }
  | { category: "recipient"; code: "subscription-build" | "subscription-surface" | "subscription-settings" }
  | { category: "capability"; code: "study-delivery-adapter" | "study-meter" | "pre-execution-zero-spend" }
  | { category: "evidence"; code: EvidenceReference["kind"]; status: "missing" | "unverified"; artifactDigest?: string };

const hex = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const exact = (value: object, keys: string[]) => value && Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k));

// Detect known overlap even after renaming a case. Absence of a hit does not prove a holdout.
function overlapsPractice(study: CodexStudy) {
  const known = [...practiceStudy(study.runtime, study.seed).input.cases, ...actionExamples().map((c) => c.entry)];
  const normalized = (s: string) => s.normalize("NFC").trim().replace(/\s+/gu, " ").toLowerCase();
  const objectives = new Set(known.map((c) => normalized(c.objective)));
  const bodies = new Set(known.flatMap((c) => c.sources.rows.map((r) => normalized(r.body))));
  const rubrics = new Set(known.map((c) => c.rubricDigest));
  return study.cases.some(
    (c) => objectives.has(normalized(c.objective)) || rubrics.has(c.rubricDigest) || c.sources.rows.some((r) => bodies.has(normalized(r.body))),
  );
}

/**
 * Pass separate, previously retained plan and execution digests. The scope includes the
 * complete runtime, schedule, visibility, parity challenges and proposed recipient role.
 * References are for independent follow-up only. A matching digest proves neither origin
 * nor that an artifact contains the claim, so even a fully populated inventory stays blocked.
 */
export function assessCodexReadiness(
  study: CodexStudy,
  retained: { plan: string; execution: string },
  target: StudyTarget,
  references: readonly EvidenceReference[] = [],
) {
  // No registered subscription profile serves both the P0 push and full lookup.
  // The native collector needs a scripted endpoint. Account headroom and balance
  // comparisons cannot prevent a transition to paid usage during a turn.
  const blockers: Blocker[] = [
    { category: "capability", code: "study-delivery-adapter" },
    { category: "capability", code: "study-meter" },
    { category: "capability", code: "pre-execution-zero-spend" },
  ];
  let scopeDigest: string | null = null;
  const needed = new Set<EvidenceReference["kind"]>(requirements);
  try {
    const { input, plan, digest } = prepareExecution(study);
    const { runtime } = input;
    const binding = structuredClone(target);
    const anchors = structuredClone(retained);
    if (
      !exact(binding, ["recipient", "role", "surface"]) ||
      binding.recipient !== "chatgpt-subscription" ||
      binding.role !== "full-lookup-and-push" ||
      !exact(anchors, ["plan", "execution"])
    )
      throw Error();
    const surface = codexSurfaceLabel(binding.surface);
    if (anchors.plan !== plan.digest) blockers.push({ category: "proposal", code: "retained-plan" });
    if (anchors.execution !== digest) blockers.push({ category: "proposal", code: "retained-execution" });
    if (overlapsPractice(input)) blockers.push({ category: "proposal", code: "public-practice" });
    const build = QUALIFIED_CODEX_SUBSCRIPTION_BUILDS.find(
      (b) => b.version === runtime.version && b.sha256 === runtime.executableDigest && b.profiles.includes("read"),
    );
    if (!build) {
      blockers.push({ category: "recipient", code: "subscription-build" });
      needed.add("owner-subscription-registration");
    }
    // Match the legacy-only subscription branch in createCodexTaskLauncher.
    if (surface !== CODEX_SURFACE) blockers.push({ category: "recipient", code: "subscription-surface" });
    if (runtime.model !== CODEX_SUBSCRIPTION_MODEL || runtime.reasoning !== "low" || runtime.settingsDigest === studySettingsDigest)
      blockers.push({ category: "recipient", code: "subscription-settings" });
    if (anchors.plan === plan.digest && anchors.execution === digest)
      scopeDigest = trialDigest({ protocol: "codex-study-preflight/1", target: binding, surface, runtime, plan: plan.digest, execution: digest });
  } catch {
    blockers.push({ category: "proposal", code: "invalid-input" });
  }

  const offered = new Map<EvidenceReference["kind"], string>();
  try {
    const records = structuredClone(references);
    if (!Array.isArray(records)) throw Error();
    for (const row of records) {
      if (
        !exact(row, ["kind", "scopeDigest", "artifactDigest"]) ||
        !needed.has(row.kind) ||
        offered.has(row.kind) ||
        !scopeDigest ||
        row.scopeDigest !== scopeDigest ||
        !hex(row.artifactDigest)
      )
        throw Error();
      offered.set(row.kind, row.artifactDigest);
    }
  } catch {
    offered.clear();
    blockers.push({ category: "proposal", code: "invalid-reference" });
  }
  for (const code of needed) {
    const artifactDigest = offered.get(code);
    blockers.push(artifactDigest ? { category: "evidence", code, status: "unverified", artifactDigest } : { category: "evidence", code, status: "missing" });
  }
  return Object.freeze({ scopeDigest, blockers: Object.freeze(blockers.map((row) => Object.freeze(row))) });
}
