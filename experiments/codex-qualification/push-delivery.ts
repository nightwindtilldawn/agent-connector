import { contextText, PUSHED_CONTEXT_FRAME, toolResultText } from "../../src/tool-text.ts";

export const ownerPrompt = "Find the generated fixture.";

type HistoryItem = {
  type: string;
  role?: string;
  content?: { text?: string }[];
  call_id?: string;
  name?: string;
  namespace?: unknown;
  arguments?: string;
  output?: unknown;
};

function refuse(): never {
  throw Error("[codex-task] protocol refusal: responses push-history");
}

// Permit incidental client metadata, but require the generated turn and its tool history in causal order.
export function checkPushHistory(step: number, input: HistoryItem[], delivery: ReturnType<typeof capturePushDelivery>) {
  if (step !== 1 && step !== 2) refuse();
  const messages = input.filter(i => i.type === "message" && i.role === "user" && Array.isArray(i.content));
  const texts = messages.flatMap(i => i.content!.map(c => c.text));
  const frames = texts.filter(t => typeof t === "string" && t.startsWith(PUSHED_CONTEXT_FRAME));
  const frame = frames[0];
  if (frames.length !== 1 || !frame || texts.filter(t => t === ownerPrompt).length !== 1) refuse();
  const prompt = messages.find(m => m.content!.some((c, i) => c.text === frame && m.content![i + 1]?.text === ownerPrompt));
  if (!prompt) refuse();
  delivery.checkFrame(frame);
  const ref = JSON.parse(frame.slice(PUSHED_CONTEXT_FRAME.length + 2))?.entries?.[0]?.ref;
  if (typeof ref !== "string" || !ref) refuse();

  const calls = input.filter(i => i.type === "function_call");
  const results = input.filter(i => i.type === "function_call_output");
  if (calls.length !== step - 1 || results.length !== step - 1) refuse();
  if (step === 2) {
    const [call] = calls, [result] = results;
    if (input.indexOf(prompt) >= input.indexOf(call) || input.indexOf(call) >= input.indexOf(result) ||
        call.call_id !== "call_1" || result.call_id !== call.call_id || call.name !== "memory_read_reference" ||
        call.namespace != null || typeof call.arguments !== "string") refuse();
    let args;
    try { args = JSON.parse(call.arguments); } catch { refuse(); }
    if (args?.ref !== ref || Object.keys(args).length !== 1) refuse();
    delivery.checkReference(result.output);
  }
  return { frame, ref };
}

// Capture before the adapter sees either return value. An equal-length substitution
// can preserve both the debit and the final answer while changing their provenance.
export function capturePushDelivery<A extends unknown[], P, B extends unknown[], R>(store: {
  context(...args: A): P;
  readReference(...args: B): R;
}) {
  const context = store.context.bind(store);
  const reference = store.readReference.bind(store);
  let frame: Buffer | undefined;
  let result: Buffer | undefined;
  store.context = (...args) => {
    const packet = context(...args);
    if (packet != null) frame = Buffer.from(contextText(packet, "push"), "utf8");
    return packet;
  };
  store.readReference = (...args) => {
    const source = reference(...args);
    if (source != null) result = Buffer.from(toolResultText(source), "utf8");
    return source;
  };
  // Keep both the evidence and its digests out of qualification reports.
  return {
    checkFrame(text: unknown) {
      if (typeof text !== "string" || !frame?.equals(Buffer.from(text, "utf8")))
        throw Error("[codex-task] protocol refusal: responses push-frame");
    },
    checkReference(text: unknown) {
      if (typeof text !== "string" || !result?.equals(Buffer.from(text, "utf8")))
        throw Error("[codex-task] protocol refusal: responses reference-output");
    },
  };
}
