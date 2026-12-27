// Antigravity Desktop's token usage, for the ledger (and so for Statistics).
//
// Antigravity 2.x keeps each conversation in its own SQLite file,
// ~/.gemini/antigravity/conversations/<id>.db. Its `gen_metadata` table has
// one protobuf record per model response, and its `steps` table one per step.
// There's no published schema; what's read here was checked against real
// files, where every record agreed with itself:
//
//   gen_metadata.data  field 1 (the response):
//     4   usage: 2 uncached input, 3 output (thinking included), 4 cache
//         writes, 5 cache reads, 9 thinking, 10 response text, 11 response id
//         (output = thinking + response text in every record; a record with
//         no cache read has input equal to another's input plus its cache read)
//     19  model id, e.g. "gemini-4-hydrogen"
//     20  key/value pairs (1 key, 2 value), among them "last_step_index"
//   steps.metadata     field 1: when the step was created (seconds, nanos)
//
// A response is the step after its `last_step_index`, and takes that step's
// time. Conversations from before this format (encrypted .pb files) have no
// readable usage and are left out; a file that's busy, partial or of another
// version is skipped until it reads. Files are only re-read when they change.
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Db } from "../db.ts";
import type { UsageEvent } from "./types.ts";
import { antigravityDb } from "./antigravity.ts";

type Field = { field: number; varint?: bigint; bytes?: Uint8Array };

/** A protobuf message's top-level fields, in order; throws on a malformed one. */
export function protoFields(buf: Uint8Array): Field[] {
  const out: Field[] = [];
  let i = 0;
  const varint = () => {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
      if (i >= buf.length || shift > 63n) throw new Error("bad varint");
      const b = buf[i++];
      value |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return value;
    }
  };
  while (i < buf.length) {
    const key = Number(varint());
    const field = key >> 3;
    const wire = key & 7;
    if (wire === 0) out.push({ field, varint: varint() });
    else if (wire === 1) i += 8;
    else if (wire === 5) i += 4;
    else if (wire === 2) {
      const n = Number(varint());
      if (i + n > buf.length) throw new Error("bad length");
      out.push({ field, bytes: buf.subarray(i, i + n) });
      i += n;
    } else throw new Error("bad wire type");
    if (i > buf.length) throw new Error("truncated");
  }
  return out;
}

const num = (fields: Field[], n: number) => Number(fields.find((f) => f.field === n)?.varint ?? 0n);
const text = (fields: Field[], n: number) => {
  const b = fields.find((f) => f.field === n)?.bytes;
  return b ? Buffer.from(b).toString("utf8") : null;
};

export interface AntigravityResponse {
  responseId: string | null;
  model: string | null;
  lastStep: number | null;
  input: number;
  output: number;
  thinking: number;
  cacheRead: number;
  cacheWrite: number;
}

/** One gen_metadata record, or null when it isn't the shape described above. */
export function readResponse(data: Uint8Array): AntigravityResponse | null {
  try {
    const top = protoFields(data);
    const body = top.find((f) => f.field === 1)?.bytes;
    if (!body) return null;
    const response = protoFields(body);
    const usageBytes = response.find((f) => f.field === 4)?.bytes;
    if (!usageBytes) return null;
    const usage = protoFields(usageBytes);
    let lastStep: number | null = null;
    for (const pair of response.filter((f) => f.field === 20 && f.bytes)) {
      const kv = protoFields(pair.bytes!);
      if (text(kv, 1) === "last_step_index") {
        const v = Number(text(kv, 2));
        if (Number.isSafeInteger(v)) lastStep = v;
      }
    }
    const output = num(usage, 3);
    return {
      responseId: text(usage, 11),
      model: text(response, 19),
      lastStep,
      input: num(usage, 2),
      output,
      thinking: Math.min(num(usage, 9), output),
      cacheRead: num(usage, 5),
      cacheWrite: num(usage, 4),
    };
  } catch {
    return null;
  }
}

/** When a step was created (ms), from its metadata; null when it has none. */
export function stepTime(metadata: Uint8Array | null): number | null {
  if (!metadata) return null;
  try {
    const created = protoFields(metadata).find((f) => f.field === 1)?.bytes;
    if (!created) return null;
    const ts = protoFields(created);
    const seconds = num(ts, 1);
    return seconds > 0 ? seconds * 1000 + Math.floor(num(ts, 2) / 1e6) : null;
  } catch {
    return null;
  }
}

/** The usage events of one conversation file; null when it couldn't be read now. */
export function conversationUsage(path: string, conversationId: string): UsageEvent[] | null {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const times = new Map<number, number>();
    for (const s of db.prepare("SELECT idx, metadata FROM steps").all() as any[]) {
      const at = stepTime(s.metadata ? new Uint8Array(s.metadata) : null);
      if (at !== null) times.set(Number(s.idx), at);
    }
    const events: UsageEvent[] = [];
    for (const g of db.prepare("SELECT idx, data FROM gen_metadata ORDER BY idx").all() as any[]) {
      const r = g.data ? readResponse(new Uint8Array(g.data)) : null;
      if (!r) continue;
      // The response is the step after the last one it read; else the last one it read.
      const at = r.lastStep === null ? null : (times.get(r.lastStep + 1) ?? times.get(r.lastStep) ?? null);
      if (at === null) continue;
      events.push({
        key: `antigravity:${conversationId}:${r.responseId ?? `gen${g.idx}`}`,
        sessionId: conversationId,
        model: r.model || "Unknown",
        at,
        input: r.input,
        output: r.output,
        reasoning: r.thinking,
        cacheRead: r.cacheRead,
        cacheWrite: r.cacheWrite,
      });
    }
    return events;
  } catch {
    return null; // busy, partial, or another version: tried again next time
  } finally {
    db?.close();
  }
}

const ID = /^[\w-]{1,128}$/;

// Older imports and missing response IDs use gen<index>. Even a real ID
// with that shape is indistinguishable and must stay uncounted.
export function identifiedAntigravityResponse(key: string) {
  return /^antigravity:[\w-]{1,128}:(?!gen-?\d+$).+$/.test(key);
}

/**
 * Copies new or changed Antigravity usage into the ledger. `seen` remembers
 * each file's size and time, so an unchanged file isn't opened again.
 * Returns how many events were written.
 */
export function importAntigravityUsage(ledger: Db, seen: Map<string, string>, folder = join(antigravityDb(), "..", "conversations")): number {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return 0;
  }
  const write = ledger.prepare(`
    INSERT OR REPLACE INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write)
    VALUES (?, ?, 'antigravity', ?, ?, ?, ?, ?, ?, ?)`);
  let written = 0;
  for (const name of names) {
    if (!name.endsWith(".db")) continue;
    const id = name.slice(0, -3);
    if (!ID.test(id)) continue;
    const path = join(folder, name);
    let stamp: string;
    try {
      const st = statSync(path);
      // The WAL file changes before the database does.
      const wal = statSync(`${path}-wal`, { throwIfNoEntry: false });
      stamp = `${st.size}:${st.mtimeMs}:${wal?.size ?? 0}:${wal?.mtimeMs ?? 0}`;
    } catch {
      continue;
    }
    if (seen.get(path) === stamp) continue;
    const events = conversationUsage(path, id);
    if (!events) continue;
    for (const e of events) {
      write.run(e.key, `antigravity:${id}`, e.model, e.at, e.input, e.output, e.reasoning, e.cacheRead, e.cacheWrite);
      written++;
    }
    seen.set(path, stamp);
  }
  return written;
}
