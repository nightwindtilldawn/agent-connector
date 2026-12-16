// Independent practice-only oracle. Derive expected operations directly from the
// frozen projection, never the peer's mutable state, its replies or the rubric.
// Use alongside the general action meter, which allows variable receiver behavior.
import { isDeepStrictEqual } from "node:util";
import type { CodexCapture, CodexReceiverInput } from "./codex-wire.ts";
import type { EvidenceManifest } from "./evidence.ts";

type Script = NonNullable<CodexReceiverInput["script"]>;
function check(condition: unknown): asserts condition {
  if (!condition) throw Error("Generated Codex script mismatch");
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const same = (a: unknown, b: unknown) => check(isDeepStrictEqual(a, b));

function expected(script: Script, { rows, ...annotations }: EvidenceManifest) {
  check(["last", "multiple", "early", "denial"].includes(script) && rows.every((r) => r.visible === true));
  const catalogue = rows.map(({ source, revision, digest }) => ({ source, revision, digest }));
  const calls: { tool: string; arguments: object; reply: object }[] = [];
  if (script !== "early") calls.push({ tool: "study_catalogue", arguments: {}, reply: { catalogue, annotations } });
  const last = catalogue.at(-1);
  if (last && script !== "early") {
    if (script === "multiple") calls.push({ tool: "study_lookup", arguments: catalogue[0], reply: { found: true, row: rows[0] } });
    if (script === "denial") {
      const digest = last.digest.replace(/^./, (first) => (first === "0" ? "1" : "0"));
      calls.push({ tool: "study_lookup", arguments: { ...last, digest }, reply: { found: false } });
    } else calls.push({ tool: "study_lookup", arguments: last, reply: { found: true, row: rows.at(-1) } });
  }
  const answer =
    last && (script === "last" || script === "multiple")
      ? { decision: "recheck", citations: (script === "multiple" ? [catalogue[0], last] : [last]).map(({ source, revision }) => ({ source, revision })) }
      : { decision: "abstain", citations: [] };
  return { calls, text: JSON.stringify(answer) };
}

export function verifyPracticeScript(script: Script, receiver: CodexCapture, sources: EvidenceManifest): void {
  const { calls, text } = expected(script, sources);
  const { events, usage, threadId, turnId, boundAtMs, requestAtMs, terminalAtMs, frame, prompt } = receiver;
  const parts = frame === null ? [prompt] : [frame, prompt];
  const steps = calls.length + 1;
  same(
    usage,
    Array.from({ length: steps }, () => ({ total_tokens: 15 })),
  );
  check(Number.isSafeInteger(boundAtMs) && boundAtMs >= 0 && Number.isSafeInteger(requestAtMs) && requestAtMs >= boundAtMs);
  check(events.at(-1)?.method === "turn/completed" && events.at(-1)?.atMs === terminalAtMs);
  let previous = boundAtMs;
  let output = 0,
    metered = 0;
  let pending = false;
  let message: unknown;
  for (const [i, { atMs, method, params: p }] of events.entries()) {
    check(Number.isSafeInteger(atMs) && atMs >= previous && object(p) && p.threadId === threadId);
    previous = atMs;
    if (method === "turn/completed") {
      check(i === events.length - 1 && output === steps && metered === steps && !pending && message);
      const turn = p.turn;
      check(object(turn) && turn.id === turnId && turn.status === "completed" && turn.error === null && turn.itemsView === "summary");
      same(turn.items, [message]);
      continue;
    }
    check(p.turnId === turnId);
    const item = p.item;
    if (i === 0) {
      check(method === "item/completed" && object(item) && item.type === "userMessage");
      same(
        item.content,
        parts.map((text) => ({ type: "text", text, text_elements: [] })),
      );
      continue;
    }
    check(atMs >= requestAtMs);
    if (method === "thread/tokenUsage/updated") {
      const u = p.tokenUsage;
      check(object(u) && object(u.total) && object(u.last));
      if (u.total.totalTokens !== 15 * metered) metered++;
      check(metered > 0 && metered <= steps && metered <= output + 1);
      for (const [snapshot, k] of [
        [u.last, 1],
        [u.total, metered],
      ] as const) {
        check(snapshot.totalTokens === 15 * k);
        for (const [name, n] of Object.entries({
          inputTokens: 10 * k,
          outputTokens: 5 * k,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          reasoningOutputTokens: 0,
        }))
          check(!(name in snapshot) || snapshot[name] === n);
      }
      continue;
    }
    if (method === "item/tool/call") {
      check(!pending && output < calls.length && p.namespace === null && p.callId === "call_" + (output + 1) && p.tool === calls[output].tool);
      same(p.arguments, calls[output].arguments);
      output++;
      pending = true;
    } else {
      check(method === "item/completed" && object(item));
      if (pending) {
        const call = calls[output - 1];
        check(
          item.type === "dynamicToolCall" &&
            item.id === "call_" + output &&
            item.namespace === null &&
            item.tool === call.tool &&
            item.success === true &&
            item.status === "completed",
        );
        same(item.arguments, call.arguments);
        same(item.contentItems, [{ type: "inputText", text: JSON.stringify(call.reply) }]);
        pending = false;
      } else {
        check(output === calls.length && item.type === "agentMessage" && item.id === "msg_" + steps && item.text === text);
        check(["questions", "memoryCitation", "delivery", "moderation", "phase"].every((k) => item[k] == null));
        message = item;
        output++;
      }
    }
    check(output <= metered + 1);
  }
}
