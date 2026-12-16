// Synthetic, normalized controller events. No inference, provider event mapping or grant authority.
// A caller must separately audit the evidence, coverage judgments, metering and masking.
import { createHash } from "node:crypto";
import { PUSHED_CONTEXT_FRAME } from "../../src/tool-text.ts";
import type { CodexAudit, CodexReceipt } from "./codex-trial.ts";
import { blindIndex, trialDigest, type Observation, type TrialPlan } from "./trial.ts";

type Route = NonNullable<CodexReceipt["route"]>;
type Event = { atMs: number } & (
  | { type: "dispatch" }
  | { type: "launch"; route: Route }
  | { type: "miss"; status: "not-requested" | "not-delivered" | "refused" }
  | { type: "received"; frame: string }
  | { type: "usage"; totalTokens: number }
  | { type: "action"; totalTokens: number }
  | { type: "call"; callId: string; investigationDigest: string; purpose: "new" | "verify" | "repeat" }
  | { type: "retry"; callId: string }
  | { type: "terminal"; cause: CodexReceipt["terminal"]; totalTokens: number }
);

export interface CodexTrace {
  blindId: string;
  receiverDigest: string;
  configDigest: string;
  lookupDigest: string;
  maskedDigest: string;
  events: readonly Event[];
  covered: boolean;
  falseConflict: boolean;
  humanMs: number;
  selectionMs: number;
  corrections: number;
  backgroundMs: number;
  feeMicros?: number | null;
}

function requireTrace(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason);
}
const digest = (v: unknown) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const uuid = (v: unknown) => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const count = (v: number) => Number.isSafeInteger(v) && v >= 0;
function exact(value: object, keys: string[]) {
  requireTrace(Object.keys(value).length === keys.length && keys.every((k) => Object.hasOwn(value, k)), "unexpected trace fields");
}

// Controller-only replay. The independent auditor keeps trace material separate from blind grading.
export function verifyCodexMeasurements(plan: TrialPlan, retainedPlan: string, audit: CodexAudit, traces: readonly CodexTrace[]) {
  const record = structuredClone(audit);
  requireTrace(
    record.planDigest === retainedPlan && record.receipts.length === plan.schedule.length && traces.length === plan.schedule.length,
    "incomplete receipt replay",
  );
  blindIndex(plan, retainedPlan);
  for (const [i, receipt] of record.receipts.entries()) {
    const measured = measureCodexAssignment(plan, retainedPlan, i, traces[i]);
    requireTrace(trialDigest(receipt) === trialDigest(measured), "receipt replay mismatch");
  }
}

function packetState(frame: string, enrollment: string) {
  const prefix = PUSHED_CONTEXT_FRAME + "\n\n";
  requireTrace(typeof frame === "string" && frame.isWellFormed() && frame.startsWith(prefix), "invalid pushed frame");
  let packet;
  try {
    packet = JSON.parse(frame.slice(prefix.length));
  } catch {
    throw Error("invalid pushed frame");
  }
  requireTrace(packet?.schema === "synthetic-p0/1" && packet.authorizedEnrollment === enrollment && Array.isArray(packet.entries), "invalid pushed frame");
  return packet.entries.length ? "received" : "empty";
}

/** Keep the original scheduled slot even for a refusal. Never use an absent fee as evidence of zero cost.
 * Missing or inconsistent required measurements invalidate the submission. Do not drop failed rows.
 * The scorer independently reassembles the complete frame and enforces frozen resource limits. */
export function measureCodexAssignment(submitted: TrialPlan, retainedPlan: string, index: number, input: CodexTrace): CodexReceipt {
  const plan = structuredClone(submitted);
  const trace = structuredClone(input);
  requireTrace(digest(retainedPlan) && plan.options.client === "codex" && count(index) && index < plan.schedule.length, "invalid assignment");
  blindIndex(plan, retainedPlan);
  const traceDigest = trialDigest({ retainedPlan, index, trace });
  const { blindId, arm, caseId } = plan.schedule[index];
  const c = plan.cases.find((x) => x.id === caseId)!;
  const { configDigest, lookupDigest, receiverDigest, maskedDigest, events, covered, falseConflict, humanMs, selectionMs, corrections, backgroundMs } = trace;
  requireTrace(trace.blindId === blindId && receiverDigest === c.receiverDigest && configDigest === plan.options.configDigest, "assignment drift");
  requireTrace(digest(lookupDigest) && digest(maskedDigest), "missing evidence commitment");
  const feeMicros = trace.feeMicros ?? null;
  requireTrace([humanMs, selectionMs, corrections, backgroundMs].every(count) && (feeMicros === null || count(feeMicros)), "invalid costs");
  requireTrace(arm === "H" || selectionMs === 0, "unexpected selection labor");
  requireTrace(Array.isArray(trace.events) && events.length >= 2 && events[0].type === "dispatch", "missing dispatch");
  exact(events[0], ["type", "atMs"]);
  const end = events.at(-1)!;
  requireTrace(end.type === "terminal", "missing terminal");
  exact(end, ["type", "atMs", "cause", "totalTokens"]);
  let previous = events[0].atMs;
  for (const event of events) {
    requireTrace(count(event.atMs) && event.atMs >= previous, "invalid clock");
    previous = event.atMs;
  }
  const elapsedMs = end.atMs - events[0].atMs;
  const terminal = end.cause;
  const actionPoints: { elapsedMs: number; tokens: number; tools: number }[] = [];
  let route: Route | null = null;
  let packet: Observation["packet"] | undefined = arm === "A" ? "baseline" : undefined;
  let frameDigest: string | null = null;
  let packetBytes = 0,
    tokens = 0,
    repeatedInvestigations = 0;
  const calls = new Set<string>(),
    investigations = new Set<string>();
  for (const e of events.slice(1, -1)) {
    const fields = (...names: string[]) => exact(e, ["type", "atMs", ...names]);
    switch (e.type) {
      case "launch":
        fields("route");
        requireTrace(!route && (!packet || packet === "baseline") && e.route, "invalid launch");
        route = e.route;
        exact(route, ["unit", "enrollment", "sessionDigest", "workspaceDigest"]);
        requireTrace(uuid(route.unit) && uuid(route.enrollment) && digest(route.sessionDigest) && digest(route.workspaceDigest), "invalid route");
        break;
      case "miss":
        fields("status");
        requireTrace(!packet && ["not-requested", "not-delivered", "refused"].includes(e.status), "invalid packet status");
        packet = e.status;
        break;
      case "received":
        fields("frame");
        requireTrace(route && !packet, "unexpected delivery");
        packet = packetState(e.frame, route.enrollment);
        packetBytes = Buffer.byteLength(e.frame, "utf8");
        frameDigest = createHash("sha256").update(e.frame, "utf8").digest("hex");
        break;
      case "usage":
      case "action":
        fields("totalTokens");
        requireTrace(route && packet && count(e.totalTokens) && e.totalTokens >= tokens, "invalid token reading");
        tokens = e.totalTokens;
        if (e.type === "action") {
          // Graders decide which observed action was correct. A usage sample alone cannot establish an action.
          const elapsed = e.atMs - events[0].atMs;
          requireTrace(elapsed > 0 && tokens > 0, "missing action measurement");
          actionPoints.push({ elapsedMs: elapsed, tokens, tools: calls.size });
        }
        break;
      case "call": {
        fields("callId", "investigationDigest", "purpose");
        requireTrace(route && packet && typeof e.callId === "string" && e.callId.trim() && !calls.has(e.callId), "invalid receiver call");
        const key = e.investigationDigest;
        requireTrace(digest(key) && ["new", "verify", "repeat"].includes(e.purpose), "invalid investigation");
        requireTrace((e.purpose === "new") === !investigations.has(key), "inconsistent investigation");
        calls.add(e.callId);
        investigations.add(key);
        if (e.purpose === "repeat") repeatedInvestigations++;
        break;
      }
      case "retry":
        fields("callId");
        requireTrace(calls.has(e.callId), "unmatched transport retry");
        break;
      default:
        throw Error("unexpected trace event");
    }
  }
  requireTrace(packet && typeof covered === "boolean" && typeof falseConflict === "boolean", "missing delivery audit");
  requireTrace((!covered || c.useful) && (packet === "received" || (!covered && !falseConflict)), "invalid delivery audit");
  const allowed = route ? ["finished", "deadline", "transport", "cancelled", "refusal"] : ["non-launch", "transport", "cancelled", "refusal"];
  requireTrace(allowed.includes(terminal) && (terminal !== "deadline" || elapsedMs === plan.capMs), "inconsistent terminal");
  requireTrace(count(end.totalTokens) && end.totalTokens >= tokens && (route || end.totalTokens === 0), "invalid terminal reading");
  requireTrace(terminal !== "finished" || actionPoints.length > 0, "missing action event");
  requireTrace((terminal !== "finished" && calls.size === 0) || (elapsedMs > 0 && end.totalTokens > 0), "missing work measurement");
  return {
    terminal,
    actionPoints,
    route,
    frameDigest,
    configDigest,
    lookupDigest,
    traceDigest,
    maskedDigest,
    observation: {
      blindId,
      receiverDigest,
      outcome: !route ? "not-started" : terminal === "finished" ? "completed" : "timeout",
      elapsedMs,
      packet,
      packetBytes,
      tokens: end.totalTokens,
      tools: calls.size,
      repeatedInvestigations,
      covered,
      falseConflict,
      humanMs,
      selectionMs,
      corrections,
      backgroundMs,
      feeMicros,
    },
  };
}
