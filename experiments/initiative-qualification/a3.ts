// A3 v1. Offline only. A numerical result never enables a mode.
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import { pairedStatistics, schedule, timing, Trace, type Sample } from "./check.ts";

export const schema = "initiative-a3/1";
const matrices = ["join", "propose"] as const;
const workloads = ["discovery", "propose", "join", "replay"] as const;
type Matrix = (typeof matrices)[number];
type Workload = (typeof workloads)[number];
const check: (ok: unknown, why: string) => asserts ok = (ok, why) => {
  if (!ok) throw new Error(why);
};
function fields(obj: object, keys: string[]) {
  check(
    obj && typeof obj === "object" && !Array.isArray(obj) && Object.keys(obj).length === keys.length && keys.every((k) => Object.hasOwn(obj, k)),
    "Unexpected evidence fields",
  );
}

export function* a3Schedule() {
  for (const matrix of matrices) for (const row of schedule()) yield { schema, matrix, ...row };
}
export type Assignment = ReturnType<typeof a3Schedule> extends Generator<infer A> ? A : never;
type Call = Sample & { caller: "a" | "b"; key: string; args: { label?: string; discovery?: string; candidate?: string } };
type Arm = { samples: Call[]; outcome: "none" | "joined" | "pending" | "withheld"; reservedConflict: boolean };
type Pair = readonly [number, number];
const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[A-Za-z0-9_-]{43}$/.test(id) && Buffer.from(id, "base64url").toString("base64url") === id;

function read(call: Call, verb: Matrix | "discovery", matrix: Matrix, trace: Trace) {
  fields(call, ["caller", "key", "args", "status", "payload", "latencyMs", "processingMs", "missedDeadline"]);
  check(call.caller === "a" || call.caller === "b", "Missing caller");
  check(typeof call.key === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(call.key), "Invalid request key");
  timing(call);
  const { args } = call;
  if (verb === "discovery") {
    fields(args, ["label"]);
    check(args.label === "Database", "Unexpected discovery input");
  } else {
    fields(args, verb === "join" ? ["discovery", "candidate"] : ["discovery"]);
    check(validId(args.discovery) && (verb === "propose" || (validId(args.candidate) && args.candidate !== args.discovery)), "Invalid mutation input");
  }
  const masked = trace.read(call.payload, verb, verb === "discovery" ? (matrix === "join" ? "exact" : "no-match") : "admitted");
  const body = JSON.parse(Buffer.from(call.payload, "base64").toString("utf8"));
  if (verb === "discovery" && matrix === "join") {
    check(body.candidates[0].name === "Database", "Unexpected published spelling");
    check(body.candidates[0].candidate !== body.discovery, "Reused discovery handle");
  }
  if (verb !== "discovery") check(body.receipt !== args.discovery && body.receipt !== args.candidate, "Receipt reused an input");
  return { masked, body };
}

function replay(original: Call, current: Call) {
  check(
    original.key === current.key && original.caller === current.caller && JSON.stringify(original.args) === JSON.stringify(current.args),
    "Replay changed request",
  );
  check(original.payload === current.payload, "Replay changed receipt");
}

function arm(row: Assignment, which: "control" | "hidden", arm: Arm) {
  const { matrix, operation, difference } = row;
  const hidden = which === "hidden";
  const reserved = hidden && difference === "reservation" && matrix === "propose" && operation !== "discovery";
  fields(arm, ["samples", "outcome", "reservedConflict"]);
  const expected = operation === "discovery" ? "none" : hidden && !reserved ? "withheld" : matrix === "join" ? "joined" : "pending";
  check(arm.outcome === expected && arm.reservedConflict === reserved, "Unexpected private effect");
  const calls = arm.samples;
  const expectedCount = { discovery: 2, submission: 3, replay: 4, second: 5 }[operation];
  check(Array.isArray(calls) && calls.length === expectedCount, "Missing or extra samples");
  const trace = new Trace();
  const handles = new Set<string>();
  const content: string[] = [];
  function fresh(id: string) {
    check(!handles.has(id), "Reused handle");
    handles.add(id);
  }
  let discovery: string | undefined;
  let candidate: string | undefined;
  for (const [index, call] of calls.entries()) {
    const second = operation === "second" && index >= 2;
    const lookup = index === 0 || index === calls.length - 1 || (second && index === 2);
    const { masked, body } = read(call, lookup ? "discovery" : matrix, matrix, trace);
    check(call.caller === (second ? "b" : "a"), "Wrong caller");
    // All non-random arguments are fixed by the fixture. Random arguments
    // must equal the handles returned by this caller's own latest discovery.
    if (lookup) {
      discovery = body.discovery;
      candidate = body.candidates[0]?.candidate;
      fresh(body.discovery);
      if (candidate !== undefined) fresh(candidate);
    } else {
      check(call.args.discovery === discovery && call.args.candidate === candidate, "Wrong discovery or candidate");
      if (operation === "replay" && index === 2) replay(calls[1], call);
      else fresh(body.receipt);
      if (second) check(call.key === calls[1].key && call.args.discovery !== calls[1].args.discovery, "Second caller needs same key and fresh digest");
    }
    content.push(call.key, JSON.stringify(Object.keys(call.args)), masked);
  }
  return { content, latencyMs: calls[calls.length - 2].latencyMs };
}
export function a3Pair(assignment: Assignment, control: Arm, hidden: Arm): Pair {
  const a = arm(assignment, "control", control),
    b = arm(assignment, "hidden", hidden);
  check(
    a.content.every((item, i) => item === b.content[i]),
    "Public traces differ",
  );
  return [a.latencyMs, b.latencyMs];
}

export function workloadSample(
  verb: Workload,
  index: number,
  row: { schema: string; workload: string; verb: Workload; index: number; sample: Call; original?: Call },
) {
  fields(row, ["schema", "workload", "verb", "index", "sample", ...(verb === "replay" ? ["original"] : [])]);
  check(row.schema === schema && row.verb === verb && row.index === index && row.workload === "maximum", "Unexpected workload");
  const trace = new Trace();
  if (verb === "replay") {
    const matrix = index <= 1250 ? "propose" : "join";
    check(row.original, "Missing replay prerequisite");
    read(row.original, matrix, matrix, trace);
    read(row.sample, matrix, matrix, trace);
    replay(row.original, row.sample);
  } else read(row.sample, verb, verb === "discovery" ? "join" : verb, trace);
  return row.sample.processingMs;
}

// Independent structural guard in addition to the fixed assignment schedule.
// It cannot accept calls, inject a schedule or produce a qualification verdict.
export class CellGuard {
  private readonly completed = new Set<string>();
  private current?: string;
  private count = 0;
  accept({ index, matrix, difference, operation }: Assignment) {
    const key = JSON.stringify([matrix, difference, operation]);
    check(index === this.count + 1 && index <= 1000, "Noncontiguous A3 trial index");
    if (index === 1) {
      check(this.completed.size < 24, "Extra A3 cell");
      check(!this.completed.has(key), "Duplicate A3 cell");
      this.current = key;
    }
    check(key === this.current, "Mixed A3 trial cells");
    this.count++;
    if (this.count === 1000) {
      this.completed.add(key);
      this.count = 0;
      this.current = undefined;
    }
  }
  finish() {
    check(this.current === undefined && this.count === 0 && this.completed.size === 24, "Incomplete A3 cell family");
  }
}
export async function a3Evidence(lines: AsyncIterable<string>) {
  const iterator = lines[Symbol.asyncIterator]();
  let line = 0;
  async function next() {
    const record = await iterator.next();
    line++;
    check(!record.done, "Missing A3 record at line " + line);
    try {
      const row = JSON.parse(record.value);
      check(JSON.stringify(row) === record.value, "Non-canonical record");
      return row;
    } catch {
      throw new Error("Expected a JSON.stringify record at line " + line);
    }
  }
  const cases = [];
  const cells = new CellGuard();
  let pairs: Pair[] = [];
  for (const assignment of a3Schedule()) {
    const row = await next();
    fields(row, [...Object.keys(assignment), "control", "hidden"]);
    for (const [key, value] of Object.entries(assignment)) check(row[key] === value, "Unexpected A3 schedule at line " + line);
    cells.accept(row);
    pairs.push(a3Pair(assignment, row.control, row.hidden));
    if (assignment.index === 1000) {
      const { matrix, difference, operation } = assignment;
      cases.push({ matrix, difference, operation, ...pairedStatistics(pairs, 24) });
      pairs = [];
    }
  }
  cells.finish();
  check(pairs.length === 0 && cases.length === 24, "Incomplete A3 statistics");
  let maxProcessingMs = 0;
  for (const verb of workloads)
    for (let index = 1; index <= 2500; index++) maxProcessingMs = Math.max(maxProcessingMs, workloadSample(verb, index, await next()));
  check((await iterator.next()).done, "Extra A3 evidence");
  const withinBounds = cases.every((row) => row.withinBounds);
  return { schema, cases, maxProcessingMs, withinBounds, qualification: withinBounds ? "inconclusive" : "failed" };
}

const direct = import.meta.main ?? (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url);
if (direct) {
  try {
    check(Number(process.versions.node.split(".")[0]) >= 24, "Requires Node 24 or later");
    if (process.argv[2] === "schedule") {
      for (const row of a3Schedule()) console.log(JSON.stringify(row));
    } else {
      check(process.argv.length === 2, "Expected schedule or a stream on stdin");
      const result = await a3Evidence(createInterface({ input: process.stdin, crlfDelay: Infinity }));
      console.log(JSON.stringify(result, null, 2));
      process.exitCode = result.withinBounds ? 2 : 1;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid A3 evidence");
    process.exitCode = 1;
  }
}
