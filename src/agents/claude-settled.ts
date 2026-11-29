// Whether a permission request was answered in Claude Code's own terminal.
// Claude Code doesn't stop the hook when the user answers there, so the
// engine can't tell from the hook's connection. The transcript can: the
// assistant's tool_use is written just before the request is made, and its
// tool_result (the tool's output, or the user's rejection) once the request
// is settled, by either side.
import { closeSync, openSync, readSync, statSync } from "node:fs";

/** How far back in the transcript to look: the tool call is near the end. */
const TAIL_BYTES = 1024 * 1024;
/** The tool_use is written shortly before the hook runs; allow for a slow disk or clock. */
const BEFORE_MS = 60_000;
const AFTER_MS = 5_000;
/** Clocks and writes may be a little apart: a result this much before the request still counts as after. */
const SKEW_MS = 250;

function tail(path: string): string {
  const size = statSync(path).size;
  const fd = openSync(path, "r");
  try {
    const length = Math.min(size, TAIL_BYTES);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, size - length);
    const text = buf.toString("utf8");
    // A cut first line is not JSON: drop it.
    return length < size ? text.slice(text.indexOf("\n") + 1) : text;
  } catch {
    return "";
  } finally {
    closeSync(fd);
  }
}

/** JSON with keys in order, so two copies of one input compare equal. */
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as any)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v) ?? "null";
}

/**
 * True when the transcript holds a result for the tool call this request was
 * made for: a tool_use of `toolName` written around `requestedAt`, with the
 * same input when one matches exactly, whose result came after the request.
 * A call that already had its result before the request can't be the one it
 * waits on (the same call made and settled moments earlier, as when a file is
 * written, deleted, and asked to be written again).
 */
export function answeredInTranscript(path: string, toolName: string, input: unknown, requestedAt: number): boolean {
  const want = stable(input);
  const near: string[] = [];
  const exact: string[] = [];
  /** tool_use id → when its result was written. */
  const results = new Map<string, number>();
  for (const line of tail(path).split("\n")) {
    if (!line.includes('"tool_use') && !line.includes('"tool_result')) continue;
    let v: any;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    const content = Array.isArray(v?.message?.content) ? v.message.content : [];
    const at = Date.parse(v?.timestamp);
    for (const block of content) {
      if (block?.type === "tool_use" && block.name === toolName && typeof block.id === "string") {
        if (!(at >= requestedAt - BEFORE_MS && at <= requestedAt + AFTER_MS)) continue;
        near.push(block.id);
        if (stable(block.input) === want) exact.push(block.id);
      } else if (block?.type === "tool_result" && typeof block.tool_use_id === "string") {
        results.set(block.tool_use_id, Number.isFinite(at) ? at : Infinity);
      }
    }
  }
  // Settled before the request was made: another, earlier call.
  const earlier = (id: string) => (results.get(id) ?? Infinity) < requestedAt - SKEW_MS;
  const open = (ids: string[]) => ids.filter((id) => !earlier(id));
  // An exact match names the call; else the latest call of that tool near the request.
  const call = open(exact).at(-1) ?? open(near).at(-1);
  return call !== undefined && results.has(call);
}

/**
 * Checks a request again only when its transcript changed, by size as well as
 * time: Windows may not move the modified time of a file kept open for appends.
 */
export class TranscriptWatch {
  private seen = new Map<string, string>();

  answered(id: string, path: string, toolName: string, input: unknown, requestedAt: number): boolean {
    let stamp: string;
    try {
      const s = statSync(path);
      stamp = `${s.size}:${s.mtimeMs}`;
    } catch {
      return false;
    }
    if (this.seen.get(id) === stamp) return false;
    this.seen.set(id, stamp);
    return answeredInTranscript(path, toolName, input, requestedAt);
  }

  forget(id: string) {
    this.seen.delete(id);
  }
}
