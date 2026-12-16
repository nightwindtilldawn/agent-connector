// Bind the model-side history independently of the native thread and turn metadata.
// Tokens are per-run generated data. Never print native messages or model inputs.
import { randomUUID } from "node:crypto";
import { CodexTaskProtocolRefusal } from "../../src/knowledge/codex-task-launcher.ts";
import { memorySearch } from "../../src/knowledge/memory-operations.ts";

function refuse(reason: string): never {
  throw new CodexTaskProtocolRefusal("probe", reason);
}

// A protocol error can follow the final successful reply in the same readline batch.
// The first settled Promise.race alone cannot decide whether the server closed cleanly.
export class ProbeFailure {
  private first?: Error;
  private readonly signal = Promise.withResolvers<never>();

  constructor() {
    this.signal.promise.catch(() => {});
  }

  fail = (error?: unknown) => {
    this.first ??= error instanceof CodexTaskProtocolRefusal ? error : Error("Attribution failed.");
    this.signal.reject(this.first);
  };

  wait<T>(value: Promise<T>) {
    return Promise.race([this.signal.promise, value]);
  }

  check() {
    if (this.first) throw this.first;
  }
}

function role() {
  const marker = randomUUID();
  return {
    prompt: "Generated attribution check " + randomUUID(),
    callId: "call_" + randomUUID().replaceAll("-", ""),
    query: "Generated query " + randomUUID(),
    marker,
    output: JSON.stringify({ matches: [{ ref: marker }] }),
    answer: "DONE " + randomUUID(),
    phase: "prompt" as "prompt" | "call" | "output" | "answer" | "complete",
  };
}

type Item = { type: string; role?: string; content?: { text?: string }[]; call_id?: string; output?: unknown };

export class ThreadAttribution {
  private readonly roles = new Map<string, ReturnType<typeof role>>();

  bind(threadId: string) {
    if (this.roles.has(threadId)) refuse("thread-binding");
    const entry = role();
    this.roles.set(threadId, entry);
    return entry.prompt;
  }

  // The generated model knows only the request history, not the app-server's thread ID.
  respond(input: Item[]) {
    const userText = input.filter((i) => i.type === "message" && i.role === "user").flatMap((i) => i.content?.map((c) => c.text) ?? []);
    const roles = [...this.roles.values()];
    const matches = roles.filter((r) => userText.includes(r.prompt));
    if (matches.length !== 1) refuse("prompt");
    const entry = matches[0];
    const text = JSON.stringify(input);
    for (const other of roles) {
      if (entry !== other && [other.prompt, other.callId, other.query, other.marker, other.answer].some((token) => text.includes(token)))
        refuse("foreign-history");
    }
    const outputs = input.filter((i) => i.type === "function_call_output");
    if (entry.phase === "prompt") {
      if (outputs.length || text.includes(entry.marker)) refuse("prior-output");
      entry.phase = "call";
      return { query: entry.query, callId: entry.callId };
    }
    if (entry.phase !== "output" || outputs.length !== 1 || outputs[0].call_id !== entry.callId || outputs[0].output !== entry.output) refuse("continuation");
    entry.phase = "answer";
    return { answer: entry.answer };
  }

  reply(threadId: string, callId: string, args: Record<string, unknown>) {
    const entry = this.roles.get(threadId);
    if (!entry || entry.phase !== "call" || callId !== entry.callId || !memorySearch.accepts(args) || args.query !== entry.query) refuse("call-binding");
    entry.phase = "output";
    return entry.output;
  }

  completed(threadId: string, answer: unknown) {
    const entry = this.roles.get(threadId);
    if (!entry || entry.phase !== "answer" || answer !== entry.answer) refuse("answer-binding");
    entry.phase = "complete";
  }
}

export function checkEphemeralResume(reply: { error?: { code?: number; message?: string }; result?: unknown }, threadId: string) {
  if ("result" in reply || reply.error?.code !== -32600 || reply.error.message !== "no rollout found for thread id " + threadId) refuse("ephemeral-resume");
}
