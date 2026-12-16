// Private replay of the generated, one-turn receiver. No account, network or inference.
// The host retains its observations separately. Never hand raw notifications to reviewers.
import type { CodexTrace } from "./codex-measure.ts";
import type { CodexReceipt } from "./codex-trial.ts";
import { trialDigest } from "./trial.ts";

type Event = CodexTrace["events"][number];
type Host = Extract<Event, { type: "dispatch" | "received" | "miss" | "call" | "retry" }>;
export type CodexObservation =
  | Host
  | (Extract<Event, { type: "launch" }> & { threadId: string; turnId: string })
  // Independent meter at the scripted endpoint. One response completes one lookup or the final answer.
  | { type: "response"; atMs: number; totalTokens: number }
  | { type: "notification"; atMs: number; method: string; params: unknown }
  // Only report a stop with closed accounting. Missing telemetry after launch cannot be repaired here.
  | { type: "stop"; atMs: number; cause: Exclude<CodexReceipt["terminal"], "finished">; finalTotalTokens?: number };

const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw Error(message);
}

function reading(v: unknown) {
  check(object(v) && count(v.totalTokens), "missing meter");
  if ("inputTokens" in v || "outputTokens" in v) {
    check(count(v.inputTokens) && count(v.outputTokens) && v.inputTokens + v.outputTokens === v.totalTokens, "inconsistent token breakdown");
  }
  return v.totalTokens;
}

/** The study host validates allowed tools, responses and routing. Replay the host and native
 * streams against each other before measureCodexAssignment checks the frozen assignment.
 * This script has only one graded action, the answer. Its time is the actual completed
 * item event. The native meter must confirm the endpoint total for that very response.
 * Do not use for a provider lacking independent response-level usage evidence. */
export function collectCodexTrace(metadata: Omit<CodexTrace, "events">, observations: readonly CodexObservation[]): CodexTrace {
  check(Array.isArray(observations), "missing observation stream");
  const input: readonly CodexObservation[] = structuredClone(observations);
  check(input[0]?.type === "dispatch", "missing dispatch");
  const events: Event[] = [];
  let launched: Extract<CodexObservation, { type: "launch" }> | undefined;
  let answer: { id: string; text: string } | undefined;
  let packet = false;
  let clock = 0;
  let total = 0;
  let native = 0;
  let pending = false;
  const calls = new Set<string>();
  const responses = new Map<number, number>();
  for (const [i, e] of input.entries()) {
    check(count(e.atMs) && e.atMs >= clock && events.at(-1)?.type !== "terminal", "invalid observation order");
    clock = e.atMs;
    switch (e.type) {
      case "dispatch":
        check(i === 0, "duplicate dispatch");
        events.push(e);
        break;
      case "launch":
        check(!launched && !packet && text(e.threadId) && text(e.turnId) && e.route?.sessionDigest === trialDigest(e.threadId), "invalid session binding");
        launched = e;
        events.push({ type: "launch", atMs: clock, route: e.route });
        break;
      case "received":
      case "miss":
        check(!packet && !total && (launched || e.type === "miss"), "invalid packet observation");
        packet = true;
        events.push(e);
        break;
      case "response":
        check(launched && !answer && !pending && count(e.totalTokens) && e.totalTokens > 0 && count(total + e.totalTokens), "invalid response meter");
        total += e.totalTokens;
        responses.set(total, e.totalTokens);
        pending = true;
        break;
      case "call":
        check(launched && pending && text(e.callId) && !calls.has(e.callId), "unmatched logical call");
        calls.add(e.callId);
        pending = false;
        events.push(e);
        break;
      case "retry":
        check(!answer && !pending && calls.has(e.callId), "unmatched retry");
        events.push(e);
        break;
      case "notification": {
        const p = e.params;
        check(launched && object(p) && p.threadId === launched.threadId, "foreign thread");
        if (e.method === "turn/completed") {
          const turn = p.turn;
          check(
            object(turn) && turn.id === launched.turnId && turn.status === "completed" && turn.error == null && Array.isArray(turn.items),
            "invalid terminal turn",
          );
          // The qualified scripted turn reports only the completed final answer. Extra items
          // could conceal unmetered calls or contradict the host's observed action history.
          const [message] = turn.items;
          check(
            answer && turn.items.length === 1 && object(message) && message.type === "agentMessage" && message.id === answer.id && message.text === answer.text,
            "unmatched answer",
          );
          check(native === total && !pending, "missing terminal meter");
          events.push({ type: "terminal", atMs: clock, cause: "finished", totalTokens: native });
          break;
        }
        check(p.turnId === launched.turnId, "foreign turn");
        if (e.method === "thread/tokenUsage/updated") {
          check(object(p.tokenUsage), "missing meter");
          const update = reading(p.tokenUsage.total);
          check(update >= native && responses.get(update) === reading(p.tokenUsage.last), "inconsistent cumulative meter");
          native = update;
          // A repeated or delayed partial snapshot never adds tokens to the assignment.
          if (native === total) events.push({ type: "usage", atMs: clock, totalTokens: native });
        } else if (e.method === "item/completed") {
          const item = p.item;
          check(pending && !answer && object(item) && item.type === "agentMessage" && text(item.id) && text(item.text), "invalid answer");
          answer = { id: item.id, text: item.text };
          pending = false;
          events.push({ type: "action", atMs: clock, totalTokens: total });
        } else throw Error("unknown study notification");
        break;
      }
      case "stop": {
        const allowed = launched ? ["cancelled", "deadline", "refusal", "transport"] : ["cancelled", "non-launch", "refusal", "transport"];
        check(allowed.includes(e.cause), "invalid stop");
        check((!launched && !("finalTotalTokens" in e)) || (e.finalTotalTokens === total && total === native), "unsettled stop meter");
        events.push({ type: "terminal", atMs: clock, cause: e.cause, totalTokens: total });
        break;
      }
      default:
        throw Error("unknown study observation");
    }
  }
  check(events.at(-1)?.type === "terminal", "incomplete observation stream");
  return { ...structuredClone(metadata), events };
}
