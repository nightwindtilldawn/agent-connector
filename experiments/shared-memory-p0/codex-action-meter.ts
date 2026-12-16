// Controller-private replay of the generated Codex Responses adapter. One output per
// scripted response, serial calls, no retries. Never send this material to graders.
import { isDeepStrictEqual } from "node:util";
import { measureCodexAssignment, type CodexTrace } from "./codex-measure.ts";
import type { CodexReceipt } from "./codex-trial.ts";
import type { EvidenceManifest } from "./evidence.ts";
import type { CodexCapture } from "./codex-wire.ts";
import { trialDigest, type TrialPlan } from "./trial.ts";

type Event = CodexTrace["events"][number];
type Reading = Omit<CodexTrace, "events" | "blindId" | "maskedDigest">;
export interface CodexCollection extends Reading {
  unit: string;
  enrollment: string;
  dispatchAtMs: number;
  terminalAtMs: number;
  terminal: CodexReceipt["terminal"];
  receiver: CodexCapture | null; // null only before launch
  frameExpected: string | null;
  miss?: "not-requested" | "not-delivered" | "refused";
  // Independently adjudicate each repeated investigation. Checking pushed evidence
  // for the first time does not require a recheck label.
  rechecks?: readonly { callId: string; purpose: "verify" | "repeat" }[];
}

function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error("Codex collection: " + reason);
}
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && v.isWellFormed() && !!v.trim();
const digest = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const clock = (v: number) => Number.isSafeInteger(v) && v >= 0;

function investigation(p: Record<string, unknown>) {
  const { tool, arguments: args, namespace, callId } = p;
  check(text(callId) && callId.length <= 200 && namespace === null && object(args), "invalid call");
  check(
    (tool === "study_catalogue" && Object.keys(args).length === 0) ||
      (tool === "study_lookup" && Object.keys(args).length === 3 && text(args.source) && text(args.revision) && digest(args.digest)),
    "unexpected operation",
  );
  return { callId, key: trialDigest({ tool, args }) };
}

// A streamed item may complete just before its app-server usage notification. The
// corresponding response's total is known at the endpoint. Join by response ordinal
// and require the independent cumulative updates to confirm every contribution.
function collectEvents(c: CodexCapture, record: CodexCollection, events: Event[]) {
  const actions: string[] = [];
  let input = false;
  let lastAction: unknown;
  const ids = new Set<string>();
  const keys = new Set<string>();
  const rechecks = [...(record.rechecks ?? [])];
  const { threadId, turnId, requestAtMs, terminalAtMs, usage } = c;
  check(text(threadId) && text(turnId) && text(c.prompt) && digest(c.toolsDigest) && digest(c.workspaceSnapshotDigest), "missing runtime observation");
  check(
    clock(c.boundAtMs) && clock(requestAtMs) && c.boundAtMs <= requestAtMs && requestAtMs <= terminalAtMs && terminalAtMs === record.terminalAtMs,
    "invalid capture times",
  );
  const totals = [0];
  for (const { total_tokens: delta } of usage) {
    const next = totals.at(-1)! + delta;
    check(clock(delta) && delta > 0 && clock(next), "invalid response usage");
    totals.push(next);
  }

  let previous = c.boundAtMs;
  let observed = 0;
  let outputs = 0;
  let completed = false;
  let pending: Record<string, unknown> | null = null;
  for (const { atMs, method, params: p } of c.events) {
    check(clock(atMs) && atMs >= previous && atMs <= terminalAtMs && !completed, "invalid event order");
    previous = atMs;
    check(object(p) && p.threadId === threadId, "foreign thread");
    if (method === "turn/completed") {
      check(atMs === terminalAtMs, "terminal clock drift");
      const turn = p.turn;
      check(object(turn) && turn.id === turnId && turn.status === "completed" && turn.error === null && !pending, "invalid completion");
      check(turn.itemsView === "summary" && actions.length && isDeepStrictEqual(turn.items, [lastAction]), "unconfirmed transcript");
      completed = true;
      continue;
    }
    check(p.turnId === turnId, "foreign turn");
    if (method === "item/completed" && object(p.item) && p.item.type === "userMessage") {
      const expected = c.frame === null ? [c.prompt] : [c.frame, c.prompt];
      const content = p.item.content;
      check(
        !input &&
          !outputs &&
          Array.isArray(content) &&
          content.length === expected.length &&
          content.every((part, i) => part?.type === "text" && part.text === expected[i]),
        "unexpected input",
      );
      input = true;
      continue;
    }
    check(atMs >= requestAtMs && input, "effect before initial request");
    if (method === "thread/tokenUsage/updated") {
      const u = p.tokenUsage;
      check(object(u) && object(u.total) && object(u.last), "missing token reading");
      const n = u.total.totalTokens;
      if (n !== totals[observed]) observed++;
      check(observed > 0 && observed <= usage.length && n === totals[observed] && u.last.totalTokens === usage[observed - 1].total_tokens, "usage drift");
      check(observed <= outputs + 1, "usage ahead of output");
      events.push({ type: "usage", atMs, totalTokens: totals[observed] });
    } else if (method === "item/tool/call") {
      const { callId, key } = investigation(p);
      check(!pending && !ids.has(callId), "duplicate or concurrent call");
      pending = p;
      lastAction = undefined;
      ids.add(callId);
      outputs++;
      let purpose: "new" | "verify" | "repeat" = "new";
      if (keys.has(key)) {
        const recheck = rechecks.shift();
        check(recheck?.callId === callId && (recheck.purpose === "verify" || recheck.purpose === "repeat"), "unverified recheck");
        purpose = recheck.purpose;
      }
      keys.add(key);
      events.push({ type: "call", atMs, callId, investigationDigest: key, purpose });
    } else {
      check(method === "item/completed" && object(p.item), "unexpected event");
      const item = p.item;
      if (item.type === "dynamicToolCall") {
        check(
          pending &&
            item.id === pending.callId &&
            item.namespace === null &&
            item.tool === pending.tool &&
            isDeepStrictEqual(item.arguments, pending.arguments),
          "unmatched tool completion",
        );
        const reply = Array.isArray(item.contentItems) && item.contentItems.length === 1 ? item.contentItems[0] : null;
        check(item.success === true && item.status === "completed" && reply?.type === "inputText" && text(reply.text), "unconfirmed tool result");
        pending = null;
      } else {
        check(item.type === "agentMessage" && !pending && text(item.text) && text(item.id) && !ids.has(item.id), "unexpected action");
        lastAction = item;
        ids.add(item.id);
        actions.push(item.text);
        outputs++;
        events.push({ type: "action", atMs, totalTokens: totals[outputs] });
      }
    }
    check(outputs <= usage.length, "output without response");
  }
  // Usage establishes consumption, never closure. Leave incomplete raw observations
  // in the interruption journal and do not issue a scorable trace for an open call.
  check(!pending, "unclosed tool call");
  check(input || (c.frame === null && !completed), "unconfirmed delivery");
  check(completed === (record.terminal === "finished"), "terminal mismatch");
  check(observed === usage.length && (outputs === observed || (!completed && outputs + 1 === observed)), "incomplete metering");
  check(rechecks.length === 0, "unused recheck");
  return { actions, totalTokens: totals[observed] };
}

/** Controller supplies independently checked configuration, lookup, selection, costs
 * and coverage. Keep the evidence digest outside the capture before making masks. */
export function collectCodexAssignment(plan: TrialPlan, retainedPlan: string, index: number, submitted: CodexCollection) {
  const record = structuredClone(submitted);
  const evidenceDigest = trialDigest({ retainedPlan, index, record });
  const { receiver: c, dispatchAtMs, terminalAtMs, terminal, unit, enrollment, frameExpected, miss } = record;
  const { receiverDigest, configDigest, lookupDigest, covered, falseConflict, humanMs, corrections, selectionMs, backgroundMs } = record;
  check(clock(index) && index < plan.schedule.length, "bad assignment");
  const { arm, blindId } = plan.schedule[index];
  const events: Event[] = [{ type: "dispatch", atMs: dispatchAtMs }];
  check(c === null || object(c), "missing launch state");
  if (c) {
    const route = { unit, enrollment, sessionDigest: trialDigest(c.threadId), workspaceDigest: c.workspaceDigest };
    events.push({ type: "launch", atMs: c.boundAtMs, route });
  } else check(!record.rechecks?.length, "rechecks without launch");

  const frame = c ? c.frame : null;
  if (arm === "A") {
    check(frame === null && frameExpected === null && miss === undefined, "delivery on baseline");
  } else if (frame !== null) {
    check(text(frame) && frame === frameExpected && miss === undefined, "unconfirmed frame");
    events.push({ type: "received", atMs: c!.requestAtMs, frame });
  } else {
    const status = miss ?? (frameExpected === null ? "not-requested" : "not-delivered");
    events.push({ type: "miss", atMs: c?.requestAtMs ?? terminalAtMs, status });
  }
  const { actions, totalTokens } = c ? collectEvents(c, record, events) : { actions: [], totalTokens: 0 };
  events.push({ type: "terminal", atMs: terminalAtMs, cause: terminal, totalTokens });
  const trace: Omit<CodexTrace, "maskedDigest"> = {
    blindId,
    receiverDigest,
    configDigest,
    lookupDigest,
    covered,
    falseConflict,
    humanMs,
    corrections,
    selectionMs,
    backgroundMs,
    feeMicros: record.feeMicros ?? null,
    events,
  };
  // Preflight the ledger and bounds before releasing even a candidate for masking.
  // No receipt with a provisional mask goes outside this function.
  const { observation: o } = measureCodexAssignment(plan, retainedPlan, index, { ...trace, maskedDigest: evidenceDigest });
  const opt = plan.options;
  check(
    o.elapsedMs <= plan.capMs &&
      o.packetBytes <= plan.packetBytes &&
      o.tools <= opt.toolLimit &&
      o.tokens <= opt.tokenLimit &&
      o.humanMs <= opt.humanMsLimit &&
      opt.feeMicrosLimit === 0 &&
      (o.feeMicros === null || o.feeMicros === 0),
    "budget exceeded",
  );
  return { trace, actions, evidenceDigest };
}

/** Recompute all trace fields except the separately checked mask from retained
 * original evidence. Any discrepancy invalidates the batch, never just one row. */
export function replayCodexAssignment(
  plan: TrialPlan,
  retainedPlan: string,
  index: number,
  record: CodexCollection,
  retainedEvidence: string,
  submitted: CodexTrace,
): CodexReceipt {
  const snapshot = structuredClone(submitted);
  const { trace, evidenceDigest } = collectCodexAssignment(plan, retainedPlan, index, record);
  check(evidenceDigest === retainedEvidence, "evidence commitment mismatch");
  check(trialDigest(snapshot) === trialDigest({ ...trace, maskedDigest: snapshot.maskedDigest }), "trace drift");
  return measureCodexAssignment(plan, retainedPlan, index, snapshot);
}

/** Additional audit against the frozen pre-cut projection, independent of the tool
 * adapter. Compare the whole serialized reply including denials, not only the key.
 * Run alongside replayCodexAssignment for attribution and completion checks. */
export function verifyCollectedLookup(submitted: CodexCollection, projection: EvidenceManifest) {
  const { receiver, lookupDigest } = structuredClone(submitted);
  const sources = structuredClone(projection);
  check(lookupDigest === trialDigest(sources), "lookup commitment mismatch");
  const { rows, ...annotations } = sources;
  const catalogue = rows.map(({ source, revision, digest }) => ({ source, revision, digest }));
  const index = new Map(rows.map((row) => [row.revision, row]));
  check(index.size === rows.length && rows.every((row) => row.visible === true), "invalid lookup projection");
  for (const { method, params } of receiver?.events ?? []) {
    if (method !== "item/completed" || !object(params) || !object(params.item) || params.item.type !== "dynamicToolCall") continue;
    const item = params.item;
    investigation({ ...item, callId: item.id });
    const args = item.arguments as Record<string, string>;
    const row = index.get(args.revision);
    const expected =
      item.tool === "study_catalogue"
        ? { catalogue, annotations }
        : row && row.source === args.source && row.digest === args.digest
          ? { found: true, row }
          : { found: false };
    check(Array.isArray(item.contentItems) && item.contentItems.length === 1 && item.contentItems[0]?.text === JSON.stringify(expected), "lookup reply drift");
  }
}
