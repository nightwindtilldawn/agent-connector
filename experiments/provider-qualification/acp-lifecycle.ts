// Qualification only. No general RPC method, provider configuration, history
// loading, prompts, tool grants or host callbacks are exposed to the caller.
import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";

type Result = Record<string, unknown>;
interface Evidence {
  refusal?(error: Result): string | undefined;
  notice?(method: string, params: Result): boolean;
  opened(result: Result): boolean;
  closed(result: Result): boolean;
}
function record(value: unknown): value is Result {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function* frames(output: Readable, evidence: Evidence) {
  let pending = Buffer.alloc(0);
  let count = 0;
  for await (const chunk of output) {
    for (let offset = 0; offset < chunk.length; ) {
      const end = chunk.indexOf(10, offset);
      const part = chunk.subarray(offset, end < 0 ? chunk.length : end);
      if (pending.length + part.length > 256 * 1024) throw Error("Oversized ACP frame");
      pending = Buffer.concat([pending, part]);
      if (end < 0) break;
      let msg: unknown;
      try {
        msg = JSON.parse(pending.toString("utf8"));
      } catch {
        throw Error("Invalid ACP frame");
      }
      pending = Buffer.alloc(0);
      offset = end + 1;
      if (!record(msg) || msg.jsonrpc !== "2.0") throw Error("Invalid ACP envelope");
      if (++count > 256) throw Error("Too many ACP frames");
      if (
        !("id" in msg) &&
        typeof msg.method === "string" &&
        !("result" in msg) &&
        !("error" in msg) &&
        record(msg.params) &&
        evidence.notice?.(msg.method, msg.params)
      )
        continue;
      yield msg;
    }
  }
}

export async function checkLifecycle(input: Writable, output: Readable, cwd: string, evidence: Evidence, timeoutMs = 30_000) {
  const stream = frames(output, evidence);
  let stopped = false;
  async function call(method: "initialize" | "session/new" | "session/close", params: object) {
    if (stopped) throw Error("ACP check stopped");
    // Buffered frames received before this request cannot predict its ID.
    const id = randomUUID();
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    const { value: msg, done } = await stream.next();
    if (done || msg.id !== id || "method" in msg || Object.hasOwn(msg, "error") === Object.hasOwn(msg, "result")) throw Error("Unexpected ACP response");
    if ("error" in msg) {
      // Report only the failure class. Never echo provider-controlled messages.
      if (method === "session/new" && record(msg.error)) {
        throw Error(evidence.refusal?.(msg.error) ?? "Session creation refused");
      }
      throw Error("ACP request refused");
    }
    if (!record(msg.result)) throw Error("Invalid ACP result");
    return msg.result;
  }
  async function run() {
    const init = await call("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "offline-qualification", version: "1" } });
    const caps = init.agentCapabilities;
    if (init.protocolVersion !== 1 || !record(caps) || !record(caps.sessionCapabilities) || !record(caps.sessionCapabilities.close))
      throw Error("ACP 1 with close required");
    let previous: string | undefined;
    for (let i = 0; i < 2; i++) {
      const result = await call("session/new", { cwd, mcpServers: [] });
      const sessionId = result.sessionId;
      if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 512 || sessionId === previous || !evidence.opened(result))
        throw Error("Unverified native session");
      if (!evidence.closed(await call("session/close", { sessionId }))) throw Error("Unconfirmed native close");
      previous = sessionId;
    }
  }
  const failure = Promise.withResolvers<never>();
  const failed = () => failure.reject(Error("ACP transport failed"));
  input.on("error", failed);
  const timer = setTimeout(() => failure.reject(Error("ACP lifecycle timed out")), timeoutMs);
  try {
    await Promise.race([run(), failure.promise]);
  } finally {
    stopped = true;
    clearTimeout(timer);
    input.off("error", failed);
    output.destroy();
  }
}
