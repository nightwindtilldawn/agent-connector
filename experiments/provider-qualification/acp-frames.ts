// Shared bounded reader for disposable ACP qualification fixtures.
import type { Readable } from "node:stream";

type Result = Record<string, unknown>;
export function record(value: unknown): value is Result {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export async function* frames(output: Readable, evidence: { notice?(method: string, params: Result): boolean }) {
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
