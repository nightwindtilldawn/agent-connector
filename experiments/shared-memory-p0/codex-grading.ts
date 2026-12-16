// Private controller -> independent masker -> blind graders. Review all prose for
// identifying cues before release. No hash or structural check can redact text.
import { isDeepStrictEqual } from "node:util";
import { type CodexAudit, maskedCodexIndex } from "./codex-trial.ts";
import { type Grade, lockReview, type TrialPlan, trialDigest } from "./trial.ts";

type Reading = NonNullable<Grade["first"]>;
export interface MaskedMaterial {
  blindId: string;
  actions: { text: string; reading: Reading }[];
}
export interface BlindPacket extends MaskedMaterial {
  rubric: string;
  rubricDigest: string;
  maskedDigest: string;
}

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason);
}
const text = (v: unknown) => typeof v === "string" && v.isWellFormed() && v.trim().length > 0;
const id = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const ownData = (value: object, key: string) => {
  const d = Object.getOwnPropertyDescriptor(value, key);
  return d?.enumerable && "value" in d;
};
// Reject extra fields before any serialization could silently remove them.
function exact(value: object, ...keys: string[]) {
  check(
    value &&
      [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
      Reflect.ownKeys(value).length === keys.length &&
      keys.every((k) => ownData(value, k)),
    "unexpected grading fields",
  );
}
function dense(values: readonly unknown[]) {
  check(
    Array.isArray(values) && Object.getPrototypeOf(values) === Array.prototype && Reflect.ownKeys(values).length === values.length + 1,
    "invalid grading list",
  );
  for (let i = 0; i < values.length; i++) check(ownData(values, String(i)), "invalid grading item");
}
function reading(value: Reading): Reading {
  exact(value, "elapsedMs", "tokens", "tools");
  const { elapsedMs, tokens, tools } = value;
  check([elapsedMs, tokens, tools].every(Number.isSafeInteger) && elapsedMs > 0 && tokens > 0 && tools >= 0, "invalid action reading");
  return { elapsedMs, tokens, tools };
}
function material(value: MaskedMaterial) {
  const { blindId, actions } = value;
  check(id(blindId), "invalid blind ID");
  dense(actions);
  return {
    blindId,
    actions: actions.map((action) => {
      exact(action, "text", "reading");
      check(text(action.text), "missing masked action");
      return { text: action.text, reading: reading(action.reading) };
    }),
  };
}

/** Controller only, after independent trace replay. Supply one rubric per distinct digest.
 * Release only the returned JSON packets. Keep an independent copy for grading checks. */
export function blindPackets(
  plan: TrialPlan,
  retainedPlan: string,
  audit: CodexAudit,
  retainedAudit: string,
  materials: readonly MaskedMaterial[],
  rubrics: readonly { rubricDigest: string; text: string }[],
): BlindPacket[] {
  const record = structuredClone(audit);
  const index = maskedCodexIndex(plan, retainedPlan, record, retainedAudit);
  const points = new Map(record.receipts.map((r) => [r.observation.blindId, r.actionPoints]));
  dense(materials);
  dense(rubrics);
  check(materials.length === index.length && rubrics.length === new Set(index.map((row) => row.rubricDigest)).size, "incomplete grading material");
  const byId = new Map<string, MaskedMaterial>();
  for (const value of materials) {
    exact(value, "blindId", "actions");
    const row = material(value);
    check(
      !byId.has(row.blindId) &&
        isDeepStrictEqual(
          row.actions.map((a) => a.reading),
          points.get(row.blindId),
        ),
      "masked action mismatch",
    );
    byId.set(row.blindId, row);
  }
  const byDigest = new Map<string, string>();
  for (const rubric of rubrics) {
    exact(rubric, "rubricDigest", "text");
    check(text(rubric.text) && trialDigest(rubric.text) === rubric.rubricDigest && !byDigest.has(rubric.rubricDigest), "invalid rubric");
    byDigest.set(rubric.rubricDigest, rubric.text);
  }
  return index.map(({ blindId, rubricDigest, maskedDigest }) => {
    const row = byId.get(blindId);
    const rubric = byDigest.get(rubricDigest);
    check(row && trialDigest(row) === maskedDigest && rubric, "grading commitment mismatch");
    return { blindId, actions: row.actions, rubricDigest, rubric, maskedDigest };
  });
}

/** Each grader seals a complete sheet against the independently retained packet copy.
 * A substitute set with new hashes cannot be detected by a grader without that copy.
 * Final adjudication independently checks both sheets against the private trace. */
export function sealGrades(packets: readonly BlindPacket[], reviewer: string, grades: readonly Grade[]) {
  dense(packets);
  dense(grades);
  // Frozen P0 design. Reject truncation of the packet list and sheet together.
  check(text(reviewer) && packets.length === 12 * 3 && grades.length === packets.length, "incomplete blind review");
  const byId = new Map<string, Grade>();
  for (const g of grades) {
    exact(g, "blindId", "correct", "traceable", "reliance", "first");
    const { blindId, correct, traceable, reliance } = g;
    check(
      id(blindId) && !byId.has(blindId) && typeof correct === "boolean" && typeof traceable === "boolean" && ["none", "wrong", "severe"].includes(reliance),
      "invalid grade",
    );
    const first = g.first === null ? null : reading(g.first);
    check(!correct || (reliance === "none" && (!traceable || first !== null)), "contradictory grade");
    byId.set(blindId, { blindId, correct, traceable, reliance, first });
  }
  const rows = packets.map((packet, i) => {
    exact(packet, "blindId", "actions", "rubricDigest", "rubric", "maskedDigest");
    const row = material(packet);
    check(
      (i === 0 || packets[i - 1].blindId < row.blindId) &&
        text(packet.rubric) &&
        trialDigest(packet.rubric) === packet.rubricDigest &&
        trialDigest(row) === packet.maskedDigest,
      "invalid blind packet",
    );
    const grade = byId.get(row.blindId);
    check(grade && (grade.first === null || row.actions.some((a) => isDeepStrictEqual(a.reading, grade.first))), "missing grade or unobserved action");
    return grade;
  });
  return lockReview(reviewer, rows);
}
