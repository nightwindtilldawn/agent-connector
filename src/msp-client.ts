// MSP wire client: newline-delimited JSON-RPC 2.0 over one pair of streams.
// The caller owns the streams, the peer process and every protocol decision.
// Anything outside the envelope rules closes the connection. Nothing is retried.
import type { Readable, Writable } from "node:stream";

/** The documented default frame size. A longer line closes the connection. */
export const MSP_LINE_LIMIT = 10 * 1024 * 1024;
const MAX_PENDING = 64;
const CLOSED = "The MSP connection closed before a valid response.";

export type MspObject = Record<string, unknown>;

/** A typed refusal from the host. Its message and data stay private. */
export class MspRefusal extends Error {
  readonly code: number;
  constructor(code: number) {
    super("The MSP host refused the request.");
    this.code = code;
  }
}

export interface MspOptions {
  maxLineBytes?: number;
  /** Aborting closes the connection and rejects every outstanding request. */
  signal?: AbortSignal;
}

interface Pending {
  timer: ReturnType<typeof setTimeout>;
  settled?: (result?: MspObject) => void;
  resolve: (result: MspObject) => void;
  reject: (error: Error) => void;
}

function object(value: unknown): MspObject | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as MspObject) : undefined;
}

export class MspClient {
  /** Host notifications in arrival order. A throwing handler closes the connection. */
  onNotification?: (method: string, params: MspObject) => void;
  /** A host request. Return its result object, or nothing to answer that the method is unavailable. */
  onRequest?: (method: string, params: MspObject) => object | undefined;
  /** Called once, before outstanding requests are rejected. */
  onClosed?: (reason: string) => void;

  private readonly input: Writable;
  private readonly limit: number;
  private readonly signal?: AbortSignal;
  private readonly decoder = new TextDecoder("utf-8", { fatal: true });
  private readonly pending = new Map<number, Pending>();
  private parts: Buffer[] = [];
  private length = 0;
  private nextId = 0;
  private closed = false;
  private readonly abort = () => this.close("aborted");

  constructor(input: Writable, output: Readable, options: MspOptions = {}) {
    const limit = options.maxLineBytes ?? MSP_LINE_LIMIT;
    if (!Number.isSafeInteger(limit) || limit < 64 || limit > MSP_LINE_LIMIT) throw Error("Invalid MSP line limit.");
    this.input = input;
    this.limit = limit;
    this.signal = options.signal;
    output.on("data", (chunk: Buffer | string) => this.read(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk));
    output.once("end", () => this.close("ended"));
    output.once("close", () => this.close("ended"));
    output.on("error", () => this.close("stream error"));
    input.once("close", () => this.close("ended"));
    input.on("error", () => this.close("stream error"));
    if (this.signal?.aborted) this.close("aborted");
    else this.signal?.addEventListener("abort", this.abort, { once: true });
  }

  get open() {
    return !this.closed;
  }

  get waiting() {
    return this.pending.size;
  }

  /**
   * One request and exactly one response. A missing response closes the connection at the deadline.
   * `settled` runs as the response frame is read, before any later frame of the same read and before
   * the promise resumes: with the result, or with nothing for a typed refusal. It is not called when
   * the connection closes instead.
   */
  request(method: string, params: object, timeoutMs: number, settled?: (result?: MspObject) => void): Promise<MspObject> {
    if (this.closed) return Promise.reject(Error(CLOSED));
    if (this.pending.size >= MAX_PENDING || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(Error("The MSP connection is unavailable."));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => this.close("timeout"), timeoutMs);
      this.pending.set(id, { timer, settled, resolve, reject });
      if (!this.write({ id, method, params }) && this.pending.delete(id)) {
        clearTimeout(timer);
        reject(Error("The MSP frame is too large."));
      }
    });
  }

  /** A notification. It has no id and receives no response. */
  notify(method: string, params?: object) {
    if (!this.closed) this.write(params === undefined ? { method } : { method, params });
  }

  close(reason = "closed") {
    if (this.closed) return;
    this.closed = true;
    this.signal?.removeEventListener("abort", this.abort);
    this.parts = [];
    this.length = 0;
    try {
      this.onClosed?.(reason);
    } finally {
      const waiting = [...this.pending.values()];
      this.pending.clear();
      for (const { timer, reject } of waiting) {
        clearTimeout(timer);
        reject(Error(CLOSED));
      }
    }
  }

  /** False only for a frame over the limit, which is not sent. */
  private write(fields: object) {
    const line = JSON.stringify({ jsonrpc: "2.0", ...fields }) + "\n";
    if (Buffer.byteLength(line, "utf8") > this.limit) return false;
    try {
      this.input.write(line, (error) => {
        if (error) this.close("stream error");
      });
    } catch {
      this.close("stream error");
    }
    return true;
  }

  private read(chunk: Buffer) {
    for (let start = 0; start < chunk.length && !this.closed; ) {
      const newline = chunk.indexOf(10, start);
      const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
      if (this.length + part.length > this.limit) return this.close("oversize");
      if (part.length) {
        this.parts.push(part);
        this.length += part.length;
      }
      if (newline < 0) return;
      let line = this.parts.length === 1 ? this.parts[0] : Buffer.concat(this.parts, this.length);
      this.parts = [];
      this.length = 0;
      start = newline + 1;
      // A carriage return before the line feed is tolerated. Empty lines are ignored.
      if (line.at(-1) === 13) line = line.subarray(0, -1);
      if (!line.length) continue;
      let value: unknown;
      try {
        value = JSON.parse(this.decoder.decode(line));
      } catch {
        return this.close("malformed");
      }
      try {
        this.receive(value);
      } catch {
        this.close("handler error");
      }
    }
  }

  private receive(value: unknown) {
    const message = object(value);
    if (message?.jsonrpc !== "2.0") return this.close("malformed");
    const { id, method } = message;
    if (method !== undefined) {
      const params = message.params === undefined ? {} : object(message.params);
      if (typeof method !== "string" || !method || method.length > 128 || !params || "result" in message || "error" in message) return this.close("malformed");
      if (id === undefined) {
        this.onNotification?.(method, params);
        return;
      }
      // Host requests always carry a positive integer.
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return this.close("malformed");
      const result = object(this.onRequest?.(method, params));
      if (!this.closed) this.write(result ? { id, result } : { id, error: { code: -32601, message: "Host method unavailable" } });
      return;
    }
    // A string and an integer never compare equal. This client mints integers only.
    const pending = typeof id === "number" ? this.pending.get(id) : undefined;
    if (!pending || "result" in message === "error" in message) return this.close("malformed");
    const result = object(message.result);
    const error = object(message.error);
    if ("result" in message ? !result : !error || typeof error.code !== "number" || !Number.isSafeInteger(error.code)) return this.close("malformed");
    this.pending.delete(id as number);
    clearTimeout(pending.timer);
    try {
      pending.settled?.(result);
    } finally {
      if (result) pending.resolve(result);
      else pending.reject(new MspRefusal(error!.code as number));
    }
  }
}
