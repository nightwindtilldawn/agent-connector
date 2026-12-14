// A5 offline paired-trial verifier. This file imports no engine, ledger or agent.
import { createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { WORKSTREAM_NAME_LIMIT } from "../../src/api-types.ts";

export const differences = ["reservation", "suppression", "revision"] as const;
export const operations = ["discovery", "submission", "replay", "second"] as const;
export const verbs = ["discovery", "propose", "join", "start"] as const;
type Verb = (typeof verbs)[number];
type Operation = (typeof operations)[number];
type Condition = "unreliable" | "denied" | "catalog-unavailable" | "exact" | "ambiguous" | "no-match" | "changed-own-key" | "admitted";
const trials = 1000;
const deadline = 1000;
const check: (ok: unknown, why: string) => asserts ok = (ok, why) => {
  if (!ok) throw new Error(why);
};

// Determine from the public fixture before examining either response.
export function expected(verb: Verb, condition: Condition) {
  check(verbs.includes(verb), "Unknown tool");
  if (condition === "unreliable") return "RETRY___";
  if (condition === "denied") return "REFUSED_";
  if (verb === "discovery") {
    if (condition === "catalog-unavailable") return "UNAVAIL_";
    if (condition === "exact") return "MATCHED_";
    if (condition === "ambiguous") return "AMBIG___";
    if (condition === "no-match") return "NO_MATCH";
  } else {
    if (condition === "changed-own-key") return "CONFLICT";
    if (condition === "admitted") return "RECEIVED";
  }
  throw new Error("Condition impossible for this operation");
}

export function* schedule() {
  for (const difference of differences) {
    for (const operation of operations) {
      for (let index = 1; index <= trials; index++) {
        const digest = createHash("sha256").update(`${difference}/${operation}/${index}`, "utf8").digest();
        yield {
          difference,
          operation,
          index,
          first: (digest[31] & 1) === 0 ? "control" : "hidden",
          controlFixture: index % 2 === 1 ? "A" : "B",
        };
      }
    }
  }
}

export interface Sample {
  status: number;
  // Original UTF-8 response bytes before transport wrapping, encoded as standard Base64.
  payload: string;
  latencyMs: number;
  processingMs: number;
  missedDeadline: boolean;
}

const finite = (x: number) => Number.isFinite(x) && x >= 0;
export function timing(row: Sample) {
  check(row.status === 200, "Transport failure");
  check(finite(row.processingMs) && row.processingMs < deadline && row.missedDeadline === false, "Missed deadline");
  check(finite(row.latencyMs) && row.latencyMs >= deadline, "Invalid or early client response");
}

// Maintain one ordinal namespace per arm across prerequisites, target and follow-up.
// Reconstruct only the exact current wire grammar. Reject noncanonical encodings
// (including duplicate JSON keys) before changing a single handle.
export class Trace {
  private readonly handles = new Map<string, string>();
  private ordinal(id: string) {
    check(typeof id === "string" && /^[A-Za-z0-9_-]{43}$/.test(id) && Buffer.from(id, "base64url").toString("base64url") === id, "Invalid handle");
    if (!this.handles.has(id)) this.handles.set(id, String(this.handles.size + 1).padStart(43, "0"));
    return this.handles.get(id)!;
  }
  read(payload: string, verb: Verb, condition: Condition) {
    const code = expected(verb, condition);
    const size = verb === "discovery" ? 8192 : 256;
    check(typeof payload === "string" && payload.length === Math.ceil(size / 3) * 4, "Invalid byte count");
    const bytes = Buffer.from(payload, "base64");
    check(bytes.length === size && bytes.toString("base64") === payload, "Invalid byte count or encoding");
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    let row;
    try {
      row = JSON.parse(text);
    } catch {
      throw new Error("Invalid JSON");
    }
    check(row?.code === code, "Unexpected public outcome");
    const encode = (mask: boolean) => {
      const id = (v: string) => (mask ? this.ordinal(v) : v);
      let body;
      if (verb === "discovery") {
        // A1 emits at most one unique exact candidate. Even ambiguity reveals no target.
        check(Array.isArray(row.candidates) && row.candidates.length === (code === "MATCHED_" ? 1 : 0), "Unexpected candidates");
        const discovery = id(row.discovery);
        const candidates = row.candidates.map(({ candidate, name, reason }: { candidate: string; name: string; reason: string }) => {
          check(
            typeof name === "string" &&
              name.length <= WORKSTREAM_NAME_LIMIT &&
              name.trim() &&
              name.isWellFormed() &&
              !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(name) &&
              reason === "exact",
            "Invalid published match",
          );
          return { candidate: id(candidate), name, reason };
        });
        body = { code, discovery, candidates };
      } else body = { code, receipt: id(row.receipt) };
      const json = JSON.stringify(body);
      return json + " ".repeat(size - Buffer.byteLength(json));
    };
    check(encode(false) === text, "Unexpected schema, field order or padding");
    return encode(true);
  }
}

function sequence(op: Operation) {
  const sequence: Verb[] = ["discovery"];
  if (op !== "discovery") sequence.push("start");
  if (op === "replay") sequence.push("start");
  if (op === "second") sequence.push("discovery", "start");
  sequence.push("discovery");
  return sequence;
}

export function compare(op: Operation, control: Sample[], hidden: Sample[]) {
  check(operations.includes(op), "Unknown operation");
  const required = sequence(op);
  check(
    [control, hidden].every((rows) => Array.isArray(rows) && rows.length === required.length),
    "Missing arm or call",
  );
  const traces = [new Trace(), new Trace()];
  let previous = "";
  const seen = new Set<string>();
  for (const [index, verb] of required.entries()) {
    const [a, b] = [control, hidden].map((rows, i) => {
      const row = rows[index];
      timing(row);
      return traces[i].read(row.payload, verb, verb === "discovery" ? "no-match" : "admitted");
    });
    check(a === b, "Public traces differ");
    const masked = JSON.parse(a);
    const id = masked.receipt ?? masked.discovery;
    if (op === "replay" && index === 2) check(previous === a, "Exact replay changed receipt");
    else check(!seen.has(id), "Reused handle");
    seen.add(id);
    previous = a;
  }
  const target = required.length - 2;
  return [control[target].latencyMs, hidden[target].latencyMs] as const;
}

// t_(1 - 0.05/12)(999), obtained by inverting the Student CDF.
// For x >= 0, 2*CDF(x)-1 is the integral of cos(theta)^998 from 0 to
// atan(x/sqrt(999)) divided by the same integral from 0 to pi/2.
const critical = { 12: 2.643522759642, 24: 2.871878019984 } as const;
type Pair = readonly [number, number];
export function statistics(pairs: Pair[]) {
  return pairedStatistics(pairs, 12);
}

// A3 uses all 24 cells as one family. A5 continues using its original 12.
export function pairedStatistics(pairs: Pair[], family: 12 | 24) {
  check(pairs.length === trials && pairs.every(([c, h]) => finite(c) && finite(h)), "Missing or invalid pairs");
  const delta = pairs.map(([c, h]) => h - c);
  const mean = delta.every((d) => d === delta[0]) ? delta[0] : delta.reduce((sum, d) => sum + d, 0) / trials;
  const variance = delta.reduce((ss, d) => ss + (d - mean) ** 2, 0) / (trials - 1);
  const radius = critical[family] * Math.sqrt(variance / trials);
  const lower = mean - radius,
    upper = mean + radius;
  const [control, hidden] = [0, 1].map((i) => pairs.map((pair) => pair[i]).sort((a, b) => a - b));
  const median = Math.abs(hidden[499] - control[499]),
    p95 = Math.abs(hidden[949] - control[949]);
  check([median, p95, lower, upper].every(Number.isFinite), "Unbounded statistics");
  return { median, p95, mean, lower, upper, withinBounds: median <= 5 && p95 <= 10 && lower > -5 && upper < 5 };
}

export async function evaluate(lines: AsyncIterable<string>) {
  const iterator = lines[Symbol.asyncIterator]();
  let line = 0;
  async function next() {
    const record = await iterator.next();
    check(!record.done, "Missing trial at line " + (line + 1));
    line++;
    try {
      return JSON.parse(record.value);
    } catch {
      throw new Error("Invalid record at line " + line);
    }
  }
  const cases = [];
  let pairs: Pair[] = [];
  for (const assignment of schedule()) {
    const row = await next();
    for (const [key, value] of Object.entries(assignment)) check(row?.[key] === value, "Unexpected schedule at line " + line);
    pairs.push(compare(assignment.operation, row.control, row.hidden));
    if (assignment.index === trials) {
      const stats = statistics(pairs);
      cases.push({ difference: assignment.difference, operation: assignment.operation, ...stats });
      pairs = [];
    }
  }
  let maxProcessingMs = 0;
  for (const verb of verbs) {
    for (let index = 1; index <= 2500; index++) {
      const row = await next();
      check(row?.verb === verb && row.index === index && row.workload === "maximum", "Unexpected workload at line " + line);
      timing(row.sample);
      new Trace().read(row.sample.payload, verb, verb === "discovery" ? "no-match" : "admitted");
      maxProcessingMs = Math.max(maxProcessingMs, row.sample.processingMs);
    }
  }
  check((await iterator.next()).done, "Unexpected extra records");
  const withinBounds = cases.every((row) => row.withinBounds);
  return { cases, maxProcessingMs, withinBounds, qualification: withinBounds ? "inconclusive" : "failed" };
}

// Node 24.0 and 24.1 predate import.meta.main. A direct invocation must
// never return success by merely loading the exported functions.
const direct = import.meta.main ?? (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url);
if (direct) {
  try {
    check(Number(process.versions.node.split(".")[0]) >= 24, "This checker requires Node 24 or later");
    if (process.argv[2] === "schedule") {
      for (const row of schedule()) console.log(JSON.stringify(row));
    } else {
      const result = await evaluate(createInterface({ input: process.stdin, crlfDelay: Infinity }));
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.withinBounds ? 2 : 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid evidence");
    process.exitCode = 1;
  }
}
