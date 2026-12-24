// Words for a Codex thread, from the page: queued through Codex's own queue
// (app-server `thread/queue/add`, the queue the Codex app fills when you type
// while it works), with a short-lived app-server of the codex program on PATH
// or inside the Codex app. When no app has the thread open, the Codex app is
// asked to wake it (codex://threads/wake/<id>) so the queue runs. Rules follow
// agent-hud-open's platform/src/delivery/codex (Windows route).
import { closeSync, constants, openSync, readSync, fstatSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "../config.ts";
import { startJsonProcess } from "../quotas.ts";
import { codexExecutable } from "./codex-hook-review.ts";
import { openLink } from "../open-app.ts";
import type { ReplyStatus } from "../claude-channel.ts";

export const codexQueueBilling = {
  providerManaged: true,
  note: "Provider Managed covers native delivery, replies and queued answers. A queued turn may run later with no targeted stop or charge report.",
} as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * libuv's flag for an exclusive open on Windows (no sharing). Node no longer exposes it as
 * fs.constants.UV_FS_O_EXLOCK (undefined in Node 24), but libuv still honours its value; without it the open
 * shares access, always succeeds, and every thread looked closed.
 */
export const EXCLUSIVE_OPEN = (constants as any).UV_FS_O_EXLOCK ?? 0x10000000;

/** Whether some app holds the thread now: Codex keeps its writer lock file open while the thread is loaded. */
export function codexThreadOpen(thread: string): boolean {
  return codexThreadState(thread) === "open";
}

/**
 * The thread's lock, read three ways: "open" (held), "closed" (free, or no lock file: not loaded), or "unknown"
 * (the check itself failed: too many open files, an I/O error). Strict checks treat "unknown" as couldn't-tell.
 */
export function codexThreadState(thread: string): "open" | "closed" | "unknown" {
  if (!UUID.test(thread)) return "closed";
  let fd: number | undefined;
  try {
    // Windows: an exclusive open fails while Codex has the lock file open.
    fd = openSync(join(config.codexHome, "thread-writer-locks", `${thread}.lock`), constants.O_RDONLY | EXCLUSIVE_OPEN);
    return "closed";
  } catch (error: any) {
    if (error?.code === "EBUSY" || error?.code === "EPERM") return "open";
    return error?.code === "ENOENT" || error?.code === "ENOTDIR" ? "closed" : "unknown";
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Queues `text` as the thread's next message. `command` is overridable for tests. */
export async function codexEnqueue(
  thread: string,
  text: string,
  command?: string[],
  wake: (url: string) => void = openLink,
  /**
   * `messageId`: the id Codex records as the message's `client_id` (agent messaging passes its journal id, so
   * delivery can be confirmed from Codex's own log). `mayWake: false`: don't ask the Codex app to wake a thread
   * no app has open (agent senders never wake sessions). `lastLook`: messaging's final check, asked once Codex has
   * started, right before the message is submitted; a reason it gives means nothing was queued.
   */
  opts: {
    messageId?: string;
    mayWake?: boolean;
    beforeQueue?: () => string | undefined;
    beforeLook?: () => Promise<void>;
    lastLook?: () => string | undefined;
  } = {},
): Promise<{ messageId: string; woke: boolean } | { error: string; uncertain?: boolean }> {
  if (!UUID.test(thread)) return { error: "Not a Codex thread." };
  const discovered = command ? null : codexExecutable();
  const exe = command ?? (discovered ? [discovered] : null);
  if (!exe) return { error: "Codex isn't installed where Agent Connector can find it." };
  const messageId = opts.messageId ?? `agent-connector:${randomUUID()}`;
  let submitted = false;
  const server = startJsonProcess(exe, ["app-server"], { env: { CODEX_HOME: config.codexHome } });
  try {
    const deadline = Date.now() + 20_000;
    // thread/queue/add is one of Codex's experimental methods: the client says it takes them.
    server.send({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "agent_connector", title: "Agent Connector", version: "0.1.0" }, capabilities: { experimentalApi: true } },
    });
    const init = await server.next((m) => m?.id === 1, deadline);
    if (!init || init.error) return { error: "Codex could not initialize its queue." };
    server.send({ method: "initialized" });
    // The last wait: what the last look goes by.
    if (opts.beforeLook) await opts.beforeLook();
    // Nothing is awaited from these checks to the submission below.
    const refusal = opts.beforeQueue?.() || opts.lastLook?.();
    if (refusal) return { error: refusal };
    submitted = true;
    server.send({
      id: 2,
      method: "thread/queue/add",
      params: { threadId: thread, clientUserMessageId: messageId, input: [{ type: "text", text, text_elements: [] }] },
    });
    const reply = await server.next((m) => m?.id === 2, deadline);
    if (!reply) return { error: "Codex didn't answer.", uncertain: true };
    if (reply.error) return { error: `Codex refused it: ${reply.error.message ?? JSON.stringify(reply.error)}` };
    const queued = reply.result?.queuedSubmission;
    if (
      !queued ||
      typeof queued !== "object" ||
      Array.isArray(queued) ||
      typeof queued.id !== "string" ||
      !queued.id.trim() ||
      (queued.threadId != null && queued.threadId !== thread) ||
      (queued.clientUserMessageId != null && queued.clientUserMessageId !== messageId) ||
      (opts.beforeQueue && queued.clientUserMessageId !== messageId)
    )
      return { error: "Codex's answer was unclear; check the thread in Codex.", uncertain: true };
  } catch (error) {
    return { error: `Codex couldn't be reached: ${(error as Error).message}`, ...(submitted ? { uncertain: true } : {}) };
  } finally {
    server.close();
  }
  // Nobody has the thread open: ask the Codex app to wake it, so the queue runs.
  const woke = opts.mayWake !== false && !codexThreadOpen(thread);
  if (woke) wake(`codex://threads/wake/${thread}`);
  return { messageId, woke };
}

/** Whether the thread's log records `clientId` (Codex writes it as "client_id"). Reads the last `window` bytes. */
export function logHasClientId(file: string, clientId: string, window = 8 * 1024 * 1024, thread?: string): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, window);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    if (!thread) return buf.includes(`"client_id":"${clientId}"`);
    // Owner answers require the completed user item in this thread. A copied string in a tool result is not a receipt.
    if (!buf.includes(clientId)) return false;
    for (const line of buf.toString("utf8").split("\n")) {
      if (!line.includes(clientId)) continue;
      try {
        const { type, payload: p } = JSON.parse(line);
        if (type === "event_msg" && p?.type === "item_completed" && p.thread_id === thread && p.item?.type === "UserMessage" && p.item.client_id === clientId)
          return true;
      } catch {} // partial line
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

export const clientIdOf = (messageId: string) => `agent-connector:${messageId}`;

/** Words sent to Codex threads, and where they stand. */
export class CodexOutbox {
  private sent = new Map<string, { thread: string; text: string; at: number; file?: string; state: ReplyStatus["state"]; reason?: string }>();

  private readonly enqueue: typeof codexEnqueue;

  constructor(enqueue = codexEnqueue) {
    this.enqueue = enqueue;
  }

  async send(thread: string, text: string, file?: string, command?: string[], wake?: (url: string) => void): Promise<{ id: string } | { error: string }> {
    const words = text.trim();
    if (!words) return { error: "Nothing to send." };
    const at = Date.now();
    const result = await this.enqueue(thread, words, command, wake, { mayWake: true });
    if ("error" in result) return result;
    const id = randomUUID();
    this.sent.set(id, { thread, text: words, at, file, state: "taken", reason: result.woke ? "Woke the thread in the Codex app" : undefined });
    while (this.sent.size > 100) this.sent.delete(this.sent.keys().next().value!);
    return { id };
  }

  /** Queued until the thread's log shows it as the user's message. */
  status(thread: string, id: string): ReplyStatus | undefined {
    const s = this.sent.get(id);
    if (!s || s.thread !== thread) return undefined;
    if (s.state === "taken" && s.file && inLog(s.file, s.text, s.at)) s.state = "started";
    return { id, state: s.state, ...(s.reason && s.state !== "started" ? { reason: s.reason } : {}) };
  }
}

/** Whether the thread's session log has `text` as a user message written after `since`. */
function inLog(file: string, text: string, since: number): boolean {
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const size = fstatSync(fd).size;
    const length = Math.min(size, 512 * 1024);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    const needle = JSON.stringify(text).slice(1, -1);
    for (const line of buf.toString("utf8").split("\n").reverse()) {
      if (!line.includes(needle)) continue;
      try {
        const r = JSON.parse(line);
        if (Date.parse(r?.timestamp) < since - 1000) continue;
        const p = r?.payload ?? {};
        if ((r.type === "response_item" && p.type === "message" && p.role === "user") || (r.type === "event_msg" && p.type === "user_message")) return true;
      } catch {} // a line cut mid-write
    }
  } catch {
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return false;
}
