// Qualification only. No general RPC method, supplied history IDs, prompts,
// tool grants or host callbacks are exposed to the caller.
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

type Method = "initialize" | "session/new" | "session/close" | "session/list" | "session/load" | "session/resume";
type Call = (method: Method, params: object) => Promise<Result>;
async function connected(
  input: Writable,
  output: Readable,
  evidence: Evidence,
  timeoutMs: number,
  exercise: (call: Call, caps: Result, sessions: Result) => Promise<void>,
) {
  const stream = frames(output, evidence);
  let stopped = false;
  async function call(method: Method, params: object) {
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
    await exercise(call, caps, caps.sessionCapabilities);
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

async function open(call: Call, cwd: string, evidence: Evidence, previous?: string) {
  const result = await call("session/new", { cwd, mcpServers: [] });
  const sessionId = result.sessionId;
  if (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 512 || sessionId === previous || !evidence.opened(result))
    throw Error("Unverified native session");
  return sessionId;
}
async function close(call: Call, sessionId: string, evidence: Evidence) {
  if (!evidence.closed(await call("session/close", { sessionId }))) throw Error("Unconfirmed native close");
}

export async function checkLifecycle(input: Writable, output: Readable, cwd: string, evidence: Evidence, timeoutMs = 30_000) {
  await connected(input, output, evidence, timeoutMs, async (call) => {
    let previous: string | undefined;
    for (let i = 0; i < 2; i++) {
      previous = await open(call, cwd, evidence, previous);
      await close(call, previous, evidence);
    }
  });
}

interface RecoveryEvidence extends Evidence {
  restored(result: Result, id: string, method: "session/load" | "session/resume"): boolean;
  completeList(result: Result): boolean;
}
type FreshProcess = (run: (input: Writable, output: Readable) => Promise<void>) => Promise<void>;

// Each invocation owns one synthetic conversation. The launcher must join the
// previous process tree and rotate the OS identity before the next invocation.
export async function checkPersistence(launch: FreshProcess, cwd: string, evidence: RecoveryEvidence) {
  const listed: boolean[] = [];
  let sessionId: string | undefined;
  for (const phase of ["create", "load", "resume", "recover"] as const) {
    let started = false,
      completed = false;
    await launch(async (input, output) => {
      if (started) throw Error("Duplicate process for phase");
      started = true;
      await connected(input, output, evidence, 30_000, async (call, caps, sessions) => {
        if (
          !record(sessions.list) ||
          ((phase === "load" || phase === "recover") && caps.loadSession !== true) ||
          (phase === "resume" && !record(sessions.resume))
        )
          throw Error("Missing discovery or recovery capability");
        if (phase === "create") sessionId = await open(call, cwd, evidence);
        if (!sessionId) throw Error("No session to restore");
        const id = sessionId;
        const page = await call("session/list", { cwd });
        if (
          !evidence.completeList(page) ||
          page.nextCursor != null ||
          !Array.isArray(page.sessions) ||
          page.sessions.length > 1 ||
          page.sessions.some((row) => !record(row) || row.sessionId !== id || row.cwd !== cwd)
        )
          throw Error("Unexpected discovery result");
        listed.push(page.sessions.length === 1);
        if (phase !== "create") {
          const method = phase === "resume" ? "session/resume" : "session/load";
          const result = await call(method, { cwd, sessionId: id, mcpServers: [] });
          if ((result.sessionId !== undefined && result.sessionId !== id) || !evidence.restored(result, id, method))
            throw Error("Unverified recovered session");
        }
        if (phase === "resume") return; // End the job with the restored, idle session still resident.
        await close(call, id, evidence);
        if (phase === "recover") await close(call, await open(call, cwd, evidence, id), evidence);
      });
      completed = true;
    });
    if (!completed) throw Error("Incomplete process phase");
  }
  if (listed.length !== 4 || !listed.slice(1).includes(true)) throw Error("Native discovery not confirmed after restart");
  return { listedAtCreation: listed[0], listedAfterClose: listed[1], listedAfterReloadAndClose: listed[2], listedAfterProcessStop: listed[3] };
}
