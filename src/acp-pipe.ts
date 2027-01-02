// Newline-delimited JSON-RPC over the private pipes of one child, for clients that speak the
// Agent Client Protocol. It knows no provider: sessions decide what each frame means.
import type { Readable, Writable } from "node:stream";

const FRAME_LIMIT = 256 * 1024;

/** First observed pipe event. EOF alone cannot establish that the process crashed. */
export type AcpPipeEnd =
  | "local-close"
  | "transport-end"
  | "transport-close"
  | "transport-error"
  | "write-failed"
  | "frame-limit"
  | "invalid-json"
  | "invalid-rpc"
  | "handler-error"
  | "response-timeout";

export function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** The peer answered with an error. Its message is provider text and is not kept. */
export class AcpRefusal extends Error {
  readonly code: number | undefined;
  constructor(error: unknown) {
    super("The ACP agent refused the request.");
    const code = object(error)?.code;
    this.code = typeof code === "number" ? code : undefined;
  }
}

interface Pending {
  id: number;
  timer: ReturnType<typeof setTimeout>;
  deadline: number;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

/** One ACP client on the private pipes of one child. The caller owns the process and its teardown. */
export class AcpPipe {
  private nextId = 0;
  private pending?: Pending;
  private frame = Buffer.alloc(0);
  private closed = false;
  onNotice?: (method: string, params: unknown) => void;
  onPermission?: (params: unknown, answer: (result: object) => void) => boolean;
  onTimeout?: () => void;
  onClosed?: (cause: AcpPipeEnd) => void;
  private readonly input: Writable;

  constructor(input: Writable, output: Readable, frameLimit = FRAME_LIMIT) {
    this.input = input;
    output.on("data", (chunk: Buffer) => {
      if (this.closed) return;
      for (let start = 0; start < chunk.length && !this.closed; ) {
        const newline = chunk.indexOf(10, start);
        const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
        if (this.frame.length + part.length > frameLimit) {
          this.close("frame-limit");
          return;
        }
        this.frame = Buffer.concat([this.frame, part]);
        if (newline < 0) break;
        const frame = this.frame;
        this.frame = Buffer.alloc(0);
        let message: unknown;
        try {
          message = JSON.parse(frame.toString("utf8"));
        } catch {
          return this.close("invalid-json");
        }
        try {
          this.receive(message);
        } catch {
          this.close("handler-error");
        }
        start = newline + 1;
      }
    });
    output.once("end", () => this.close("transport-end"));
    output.once("close", () => this.close("transport-close"));
    output.on("error", () => this.close("transport-error"));
    input.once("close", () => this.close("transport-close"));
    input.on("error", () => this.close("transport-error"));
  }

  get open() {
    return !this.closed;
  }

  get waiting() {
    return this.pending !== undefined;
  }

  private expire = () => {
    this.onTimeout?.();
    this.close("response-timeout");
  };

  call(method: string, params: object, timeoutMs: number): Promise<unknown> {
    if (this.closed || this.pending) return Promise.reject(new Error("The ACP pipe is unavailable."));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(this.expire, timeoutMs);
      this.pending = { id, timer, deadline: Date.now() + timeoutMs, resolve, reject };
      this.write({ id, method, params });
    });
  }

  /** Give a supervised owner decision its own bounded wait, preserving the remaining execution budget. */
  waitForOwner(until: number) {
    const pending = this.pending;
    if (!pending) return;
    const now = Date.now();
    const remaining = pending.deadline - now;
    if (remaining <= 0 || until <= now) return;
    clearTimeout(pending.timer);
    pending.deadline = until;
    pending.timer = setTimeout(this.expire, until - now);
    return () => {
      if (this.pending !== pending) return;
      clearTimeout(pending.timer);
      pending.deadline = Date.now() + remaining;
      pending.timer = setTimeout(this.expire, remaining);
    };
  }

  cancel(sessionId: string) {
    if (this.open && this.waiting) this.write({ method: "session/cancel", params: { sessionId } });
  }

  close(cause: AcpPipeEnd = "local-close") {
    if (this.closed) return;
    this.closed = true;
    this.onClosed?.(cause);
    const pending = this.takePending();
    pending?.reject(new Error("The ACP pipe closed before a valid response."));
  }

  private takePending() {
    const pending = this.pending;
    if (pending) clearTimeout(pending.timer);
    this.pending = undefined;
    return pending;
  }

  private write(fields: object) {
    try {
      this.input.write(JSON.stringify({ jsonrpc: "2.0", ...fields }) + "\n", (error) => {
        if (error) this.close("write-failed");
      });
    } catch {
      this.close("write-failed");
    }
  }

  private receive(value: unknown) {
    if (this.pending && Date.now() >= this.pending.deadline) return this.expire();
    const message = object(value);
    if (message?.jsonrpc !== "2.0") return this.close("invalid-rpc");
    const { id, method, params, result } = message;
    if (typeof method === "string") {
      if (id === undefined) {
        this.onNotice?.(method, params);
      } else if (typeof id === "string" || (typeof id === "number" && Number.isSafeInteger(id))) {
        if (method === "session/request_permission") {
          const answer = (result: object) => {
            if (this.open) this.write({ id, result });
          };
          if (!this.onPermission?.(params, answer)) answer({ outcome: { outcome: "cancelled" } });
        } else this.write({ id, error: { code: -32601, message: "Host method unavailable" } });
      } else {
        this.close("invalid-rpc");
      }
      return;
    }
    if (id !== this.pending?.id || !this.pending || "result" in message === "error" in message) return this.close("invalid-rpc");
    const pending = this.takePending()!;
    if ("error" in message) pending.reject(new AcpRefusal(message.error));
    else pending.resolve(result);
  }
}
