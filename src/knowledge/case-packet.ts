// Read-only case packets for the frozen acceptance pilot. See docs/stage-8a-pilot-runner.md.
//
// A packet is one frozen case archive, verified against its digest and held in memory. Tasks reach it only through
// `case_list` and `case_read`, which can return nothing outside it.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { crc32, inflateRawSync } from "node:zlib";
import { HANDOFF_LIMIT } from "../context-budget.ts";

const MAX_FILES = 200;
const MAX_TOTAL = 8 * 1024 * 1024;
export const CASE_READ_LIMIT = 16000;
export const HANDOFF_FILE = "handoff.md";
export { HANDOFF_LIMIT };

export class CasePacket {
  private readonly files: ReadonlyMap<string, string>;
  /** The archive digest this packet was verified against. */
  readonly sha256: string;
  constructor(sha256: string, files: ReadonlyMap<string, string>) {
    this.sha256 = sha256;
    this.files = files;
  }

  list() {
    return [...this.files].map(([path, text]) => ({ path, characters: Array.from(text).length }));
  }

  /** At most CASE_READ_LIMIT characters, counted in Unicode code points, from `start`. */
  read(path: string, start = 0) {
    const text = this.files.get(path);
    if (text === undefined) return null;
    const points = Array.from(text);
    if (start < 0 || start > points.length) return null;
    const end = Math.min(points.length, start + CASE_READ_LIMIT);
    return { path, start, end, total: points.length, text: points.slice(start, end).join("") };
  }

  /** Condition B: the same packet with the prepared handoff added. */
  withHandoff(handoff: string) {
    if (this.files.has(HANDOFF_FILE) || Buffer.byteLength(handoff, "utf8") > HANDOFF_LIMIT) throw Error("Handoff refused.");
    return new CasePacket(this.sha256, new Map([...this.files, [HANDOFF_FILE, handoff]]));
  }

  /** Every file, for enrolling the sources of condition C. */
  entries(): ReadonlyArray<readonly [string, string]> {
    return [...this.files];
  }
}

/** Verifies the archive digest, then reads every stored or deflated entry as UTF-8 text. Anything else refuses. */
export function loadCasePacket(path: string, sha256: string) {
  const zip = readFileSync(path);
  if (!/^[0-9a-f]{64}$/.test(sha256) || createHash("sha256").update(zip).digest("hex") !== sha256) throw Error("Case archive digest mismatch.");
  return new CasePacket(sha256, readZip(zip));
}

function readZip(zip: Buffer) {
  const eocd = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0 || eocd + 22 > zip.length) throw Error("Case archive malformed.");
  const count = zip.readUInt16LE(eocd + 10);
  let offset = zip.readUInt32LE(eocd + 16);
  if (count > MAX_FILES) throw Error("Case archive too large.");
  const files = new Map<string, string>();
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(offset) !== 0x02014b50) throw Error("Case archive malformed.");
    const flags = zip.readUInt16LE(offset + 8);
    const method = zip.readUInt16LE(offset + 10);
    const crc = zip.readUInt32LE(offset + 16);
    const compressed = zip.readUInt32LE(offset + 20);
    const size = zip.readUInt32LE(offset + 24);
    const nameLength = zip.readUInt16LE(offset + 28);
    const extra = zip.readUInt16LE(offset + 30);
    const comment = zip.readUInt16LE(offset + 32);
    const local = zip.readUInt32LE(offset + 42);
    const name = zip.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    offset += 46 + nameLength + extra + comment;
    if (name.endsWith("/")) continue;
    if (flags & 1 || (method !== 0 && method !== 8)) throw Error("Case archive entry unsupported.");
    if (!/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(name) || name.split("/").includes("..") || files.has(name))
      throw Error("Case archive entry name refused.");
    total += size;
    if (total > MAX_TOTAL) throw Error("Case archive too large.");
    if (zip.readUInt32LE(local) !== 0x04034b50) throw Error("Case archive malformed.");
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const raw = zip.subarray(start, start + compressed);
    const data = size === 0 ? Buffer.alloc(0) : method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: size });
    if (data.length !== size || crc32(data) !== crc) throw Error("Case archive entry corrupt.");
    files.set(name, new TextDecoder("utf-8", { fatal: true }).decode(data));
  }
  return files;
}

/** The case-file tools, defined once for both harnesses. Each runs against the calling task's own packet only. */
export interface CaseOperation {
  name: "case_list" | "case_read";
  description: string;
  inputSchema: Record<string, unknown>;
  accepts(args: Record<string, unknown>): boolean;
  run(packet: CasePacket, args: Record<string, unknown>): unknown;
}

export const caseList: CaseOperation = Object.freeze<CaseOperation>({
  name: "case_list",
  description: "List the files in this task's case packet, with their sizes in characters.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  accepts: (args) => Object.keys(args).length === 0,
  run: (packet) => ({ files: packet.list() }),
});

export const caseRead: CaseOperation = Object.freeze<CaseOperation>({
  name: "case_read",
  description: `Read a file from this task's case packet: up to ${CASE_READ_LIMIT} characters from start (default 0). Read further with a larger start.`,
  inputSchema: {
    type: "object",
    properties: { path: { type: "string", minLength: 1, maxLength: 300 }, start: { type: "integer", minimum: 0 } },
    required: ["path"],
    additionalProperties: false,
  },
  accepts: (args) =>
    typeof args.path === "string" &&
    Object.keys(args).every((k) => k === "path" || k === "start") &&
    (args.start === undefined || (Number.isSafeInteger(args.start) && (args.start as number) >= 0)),
  run: (packet, args) => packet.read(args.path as string, (args.start as number | undefined) ?? 0) ?? { error: "No such file or range in this case packet." },
});

export const CASE_OPERATIONS: readonly CaseOperation[] = Object.freeze([caseList, caseRead]);

/**
 * True only in the genuine pilot smoke script, which produces the evidence for the "pilot" capability. Every other
 * genuine pilot launch needs a registry entry that lists it.
 */
/**
 * Whether this process is the genuine context-delivery acceptance runner (docs/retrieval-and-citations.md), the only
 * process that may send a context packet, or reads by reference, to a subscription recipient. It runs on generated
 * data in a private engine; the owner approved genuine runtime verification on synthetic data on 11 December 2026.
 */
export function genuineDeliveryRunner() {
  return process.argv[1] === fileURLToPath(new URL("../../experiments/delivery-acceptance/acceptance-check.mjs", import.meta.url));
}

export function pilotQualifying() {
  return process.argv[1] === fileURLToPath(new URL("../../experiments/handoff-pilot/pilot-smoke.mjs", import.meta.url));
}
