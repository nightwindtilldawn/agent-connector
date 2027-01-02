// Cursor's desktop usage from its host's log. Every log here is made up; the real ~/.grok is never touched.
import "./empty-homes.ts";
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cursorLogParser, cursorLogUsage, type LoggedCall } from "../src/agents/grok-token-ring.ts";
import { importNativeBuildUsage } from "../src/agents/grok-native-usage.ts";
import { recordCloudAgent } from "../src/cloud-usage.ts";
import { cursorCloudUsage } from "../src/agents/cursor-cloud-usage.ts";
import { agentUsage } from "../src/agent-usage.ts";
import { openDb, type Db } from "../src/db.ts";
import { tempDir } from "./temp-dir.ts";

const root = tempDir({ after }, "ac-cursor-log-");

const id = (n: number) => n.toString(16).padStart(8, "0") + "-0000-4000-8000-000000000000";
const A = id(0xa);
const B = id(0xb);
const C = id(0xc);
const START = Date.parse("2027-01-01T09:00:00.000Z");
const time = (at: number) => new Date(START + at).toISOString();

// The two ways the host writes the same facts.
const json = (o: object) => JSON.stringify(o);
const meta = (o: object) =>
  "{" +
  Object.entries(o)
    .map(([k, v]) => k + ": " + JSON.stringify(v))
    .join(", ") +
  "}";

const boot = 'agent-host-daemon: process title "grok-agents", started with ["--listen"]';
const turn = (session: string, generationUUID: string, runtime = "managed-local") =>
  "@anysphere/agent-host:turn-routing: Selected Agent Host turn runtime " + json({ runtime, reason: "eligible", conversationId: session, generationUUID });
const newTurn = (session: string, generationUUID: string) =>
  time(0) +
  ` INFO  Selected Agent Host turn runtime ctx=agent_host.${session}.${generationUUID}/agent_host.turn meta=` +
  meta({ runtime: "managed-local", conversationId: session, generationUUID, modelId: "grok-4.7" });
const call = (generation: string, step = 0) => `[agent-harness] gen 1a2b3c (4d5e6f from 7a8b9c): RunInference invocation=${generation}-${step}-ab1c`;
const retries = (what: string, requestId: string, originalRequestId: string) =>
  `@anysphere/agent-client:turn-runner: [managed_local_agent_retries] ${what} ` + json({ attempt: 1, requestId, originalRequestId });
const done = (generation: string, original = generation) =>
  time(0) +
  " INFO  [managed_local_agent_retries] Request successful ctx=agent_host meta=" +
  meta({ attempt: 0, requestId: generation, originalRequestId: original });
const ring = (at: number, input: number, output = 10, { read = 0, write = 0, model = "grok-4.7", loop = "local_loop" } = {}) =>
  `${time(at)} DEBUG Setting token details for client token ring meta={module_version: "1a2b", loop: "${loop}", action: "resumeAction", modelName: "${model}", ` +
  `usedTokens: ${input + output}, maxTokens: 256000, inputTokens: ${input}, outputTokens: ${output}, cacheReadTokens: ${read}, cacheWriteTokens: ${write}}`;

function parse(lines: string[]) {
  const parser = cursorLogParser(() => START + 1e9);
  const found = new Map<string, LoggedCall>();
  for (const text of lines) {
    parser.line(text);
    for (const logged of parser.take()) found.set(logged.key, logged);
  }
  const calls = [...found.values()];
  return { parser, calls, placed: calls.map((c) => [c.session, c.input + c.cacheRead + c.cacheWrite + c.output]) };
}

let homes = 0;
function setup() {
  const home = join(root, "home" + homes++);
  const dir = join(home, "agent-host-daemon");
  mkdirSync(dir, { recursive: true });
  const db = openDb(":memory:");
  const stateFile = join(home, "state.json");
  /** A reader as the engine starts it. */
  const start = () => cursorLogUsage(db, { home, stateFile });
  const folder = (session: string) => {
    const path = join(dir, "sessions", session);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "meta.json"), "{}");
    return path;
  };
  /** A session's own usage file, with one turn of this many tokens. */
  const usageFile = (session: string, input: number, more: object[] = []) => {
    const counts = {
      inputTokens: input,
      outputTokens: 10,
      cachedReadTokens: 0,
      cacheCreationTokens: 0,
      reasoningTokens: 0,
      totalTokens: input + 10,
      modelCalls: 1,
    };
    const good = { turnNumber: 1, endedAt: time(5), turnId: id(1), ...counts, primaryModelId: "grok-4.7", modelUsage: { "grok-4.7": counts } };
    writeFileSync(join(folder(session), "usage.json"), json({ sessionId: session, updatedAt: time(5), turns: [good, ...more] }));
  };
  return { home, log: join(dir, "daemon.log"), db, stateFile, start, folder, usageFile };
}
const text = (...lines: string[]) => lines.map((l) => l + "\n").join("");
const tokens = (db: Db) => Number(db.prepare("SELECT coalesce(sum(input+output+cache_read+cache_write),0) n FROM events").get()!.n);
const bySession = (db: Db) =>
  Object.fromEntries(
    db
      .prepare("SELECT session, sum(input+output+cache_read+cache_write) n FROM events GROUP BY session ORDER BY session")
      .all()
      .map((r) => [r.session, r.n]),
  );

test("each model call is one reading, with the cache split out of its input", () => {
  const { calls, parser } = parse([boot, turn(A, id(1)), call(id(1)), ring(1000, 120, 18, { read: 90, write: 10 })]);
  const at = START + 1000;
  const key = `cursor-log:${at}:120:18:90:10:grok-4.7:0`;
  assert.deepEqual(calls, [{ key, session: A, model: "grok-4.7", at, input: 20, output: 18, cacheRead: 90, cacheWrite: 10 }]);
  assert.equal(parser.unread(), false);
});

test("a reading with no tokens isn't usage, and one no call was waiting for isn't counted", () => {
  const { calls, parser } = parse([ring(1, 5000), turn(A, id(1)), call(id(1)), ring(2, 0, 0), ring(3, 6000), ring(4, 6000)]);
  assert.deepEqual(
    calls.map((c) => [c.at - START, !!c.stray]),
    [
      [1, true],
      [3, false],
      [4, true],
    ],
  );
  assert.equal(parser.unread(), false);
});

test("a reading that isn't counted is known to be missing, unless it was counted from an earlier log", () => {
  const { log, db, start } = setup();
  const whole = [turn(A, id(1)), call(id(1)), ring(1, 60_000)];
  writeFileSync(log, text(...whole));
  const reader = start();
  reader.tick();
  // The log's beginning is cut off: its first reading has lost its call, and was counted.
  writeFileSync(log, text(...whole.slice(2), call(id(1), 1), ring(2, 61_000)));
  assert.equal(reader.tick(), 1);
  assert.deepEqual([tokens(db), reader.sessions().get(A)], [121_020, true]);
  appendFileSync(log, text(ring(3, 62_000)));
  assert.equal(reader.tick(), 0);
  assert.deepEqual([tokens(db), reader.sessions().get(A)], [121_020, false]);
  db.close();
});

test("a retry belongs to the session of the turn it retries, in either way of writing", () => {
  const { placed } = parse([
    newTurn(A, id(1)),
    newTurn(B, id(2)),
    call(id(1)),
    // The first try failed without a reading; the retry has an id of its own, and so has the next one.
    retries("Retrying attempt 1", id(11), id(1)),
    call(id(11)),
    ring(1, 30_000),
    retries("Retrying attempt 2", id(12), id(11)),
    call(id(12)),
    ring(2, 30_500),
    done(id(12), id(1)),
    call(id(2)),
    ring(3, 21_000),
  ]);
  assert.deepEqual(placed, [
    [A, 30_010],
    [A, 30_510],
    [B, 21_010],
  ]);
});

test("a call the log ties to no turn goes to the only session at work, and to none when there are two", () => {
  assert.deepEqual(parse([turn(A, id(1)), call(id(9)), ring(1, 20_000)]).placed, [[A, 20_010]]);
  assert.deepEqual(parse([turn(A, id(1)), turn(B, id(2)), call(id(9)), ring(1, 20_000)]).placed, [[undefined, 20_010]]);
  // A finished turn, and everything before a restart, is no longer at work.
  assert.deepEqual(parse([turn(A, id(1)), done(id(1)), turn(B, id(2)), call(id(9)), ring(1, 20_000)]).placed, [[B, 20_010]]);
  assert.deepEqual(parse([turn(A, id(1)), boot, turn(B, id(2)), call(id(9)), ring(1, 20_000)]).placed, [[B, 20_010]]);
});

test("with calls of two sessions open, a reading continues the nearer context, and both are counted", () => {
  const { placed } = parse([
    turn(A, id(1)),
    turn(B, id(2)),
    call(id(1)),
    ring(1, 100_000),
    call(id(2)),
    ring(2, 20_000),
    call(id(1), 1),
    call(id(2), 1),
    // B's answer comes first, though A asked first.
    ring(3, 21_000),
    ring(4, 101_000),
  ]);
  assert.deepEqual(placed, [
    [A, 100_010],
    [B, 20_010],
    [B, 21_010],
    [A, 101_010],
  ]);
});

test("a guess never leaves another session's call uncounted", () => {
  const both = [turn(A, id(1)), turn(B, id(2)), call(id(1)), call(id(2))];
  // Nothing tells two fresh sessions apart until B's call is known to be answered: that reading was B's then.
  const { placed, calls } = parse([...both, ring(1, 20_000), done(id(2)), ring(2, 60_000), done(id(1))]);
  assert.deepEqual(placed, [
    [B, 20_010],
    [A, 60_010],
  ]);
  assert.deepEqual(
    calls.map((c) => c.shared),
    [[A, B], undefined],
  );
  // So does B's next call, and a try of A's that failed has no claim on what came before.
  for (const end of [[call(id(2), 1)], [retries("Error not retryable", id(1), id(1)), done(id(2))]])
    assert.deepEqual(parse([...both, ring(1, 20_000), ...end]).placed, [[B, 20_010]]);
  // The same when A's call failed and is tried again.
  const retried = [retries("Retrying attempt 1", id(11), id(1)), call(id(11)), done(id(2)), ring(2, 60_000)];
  assert.deepEqual(parse([...both, ring(1, 20_000), ...retried]).placed, [
    [B, 20_010],
    [A, 60_010],
  ]);
  // B had its reading and failed after it, so the next one is A's.
  const failed = [retries("Error not retryable", id(2), id(2)), ring(2, 60_000)];
  assert.deepEqual(parse([...both, ring(1, 20_000), ...failed]).placed, [
    [B, 20_010],
    [A, 60_010],
  ]);
  // The same over two: C failed after the second reading, which was guessed to be B's, and B had the first.
  const passed = [turn(C, id(3)), call(id(3)), ring(2, 20_001), retries("Error not retryable", id(3), id(3)), done(id(2)), ring(3, 90_000)];
  assert.deepEqual(parse([...both, ring(1, 20_000), ...passed]).placed, [
    [B, 20_010],
    [C, 20_011],
    [A, 90_010],
  ]);
  // C's call came after the first reading, so what C had was the second, and B, answered as well, had the first.
  const chain = [turn(C, id(3)), call(id(3)), ring(2, 20_001), done(id(2)), done(id(3))];
  const had = [
    [B, 20_010],
    [C, 20_011],
  ];
  assert.deepEqual(parse([...both, ring(1, 20_000), ...chain]).placed, had);
  assert.deepEqual(parse([...both, ring(1, 20_000), ...chain, ring(3, 90_000)]).placed, [...had, [A, 90_010]]);
});

test("a session's context is as it was before a reading that turned out to be another's", () => {
  const { placed } = parse([
    turn(A, id(1)),
    turn(B, id(2)),
    call(id(2)),
    ring(1, 20_000),
    call(id(1)),
    ring(2, 100_000),
    call(id(2), 1),
    call(id(1), 1),
    // B's context grew to almost A's.
    ring(3, 95_000),
    done(id(2)),
    turn(B, id(3)),
    call(id(3)),
    ring(4, 99_000),
  ]);
  assert.deepEqual(placed.slice(2), [
    [B, 95_010],
    [A, 99_010],
  ]);
});

test("a turn Cursor ran on its own servers leaves that session's count incomplete", () => {
  const { parser, calls } = parse([turn(A, id(1)), call(id(1)), ring(1, 20_000), turn(B, id(2), "connect")]);
  assert.equal(calls.length, 1);
  assert.deepEqual([...parser.elsewhere], [B]);
  // Text that only quotes the host's lines changes nothing.
  const quoted = parse([
    turn(A, id(1)),
    "output: " + done(id(1)),
    "output: " + turn(B, id(2), "connect"),
    "output: " + turn(B, id(3)),
    call(id(9)),
    ring(1, 20_000),
  ]);
  assert.deepEqual([quoted.placed, [...quoted.parser.elsewhere]], [[[A, 20_010]], []]);
});

test("a reading that can't be trusted is never counted and is known to be missing", () => {
  const good = ring(1, 120, 18, { read: 90, write: 10 });
  assert.equal(parse([turn(A, id(1)), call(id(1)), good]).calls.length, 1);
  for (const bad of [
    good.replace("usedTokens: 138", "usedTokens: 139"),
    good.replace("cacheReadTokens: 90", "cacheReadTokens: 121"),
    good.replace("inputTokens: 120", "inputTokens: -1"),
    good.replace("inputTokens: 120", "inputTokens: 99999999999999999999"),
    good.replace("maxTokens: 256000", "maxTokens: 137"),
    good.replace("2027", "2999"),
    good.replace("local_loop", "remote_loop"),
    good.replace("outputTokens", "completionTokens"),
    good + " trailing",
  ]) {
    const { calls, parser } = parse([turn(A, id(1)), call(id(1)), bad]);
    assert.deepEqual([calls.length, parser.unread()], [0, true], bad);
  }
  // Text that only quotes such a line is neither.
  const { calls, parser } = parse([turn(A, id(1)), call(id(1)), "tool output: " + good]);
  assert.deepEqual([calls.length, parser.unread()], [0, false]);
});

test("third-party models keep their own names; a name that isn't one is not kept", () => {
  const { calls } = parse([
    turn(A, id(1)),
    call(id(1)),
    ring(1, 20_000, 10, { model: "claude-opus-5.6" }),
    call(id(1), 1),
    ring(2, 21_000, 10, { model: "some words" }),
  ]);
  assert.deepEqual(
    calls.map((c) => c.model),
    ["claude-opus-5.6", "Unknown"],
  );
});

test("the past is read once, then only what is new, and a new start adds nothing", () => {
  const { log, db, start } = setup();
  const reader = start();
  assert.equal(reader.tick(), 0);
  writeFileSync(log, text(boot, turn(A, id(1)), call(id(1)), ring(1, 60_000), call(id(1), 1), ring(2, 61_000)));
  assert.equal(reader.tick(), 2);
  assert.equal(reader.tick(), 0);
  assert.equal(tokens(db), 121_020);
  // A line still being written waits for its end.
  const line = ring(3, 62_000);
  appendFileSync(log, call(id(1), 2) + "\r\n" + line.slice(0, 80));
  assert.equal(reader.tick(), 0);
  appendFileSync(log, line.slice(80));
  assert.equal(reader.tick(), 0);
  appendFileSync(log, "\r\n");
  assert.equal(reader.tick(), 1);
  assert.equal(tokens(db), 183_030);
  assert.equal(start().tick(), 0);
  assert.equal(tokens(db), 183_030);
  assert.deepEqual(bySession(db), { ["grok-build:" + A]: 183_030 });
  db.close();
});

test("recorded usage outlives its log, and a new log adds to it", () => {
  const { log, db, start } = setup();
  const reader = start();
  const old = [turn(A, id(1)), call(id(1)), ring(1, 60_000)];
  writeFileSync(log, text(...old));
  assert.equal(reader.tick(), 1);
  // Written anew in place: shorter, then longer than before.
  writeFileSync(log, text(boot));
  assert.equal(reader.tick(), 0);
  writeFileSync(log, text(turn(B, id(2)), call(id(2)), ring(2, 30_000), "x".repeat(4000)));
  assert.equal(reader.tick(), 1);
  // Another file, which repeats part of the first.
  renameSync(log, log + ".1");
  writeFileSync(log, text(...old, call(id(1), 1), ring(3, 61_000)));
  assert.equal(reader.tick(), 1);
  rmSync(log);
  assert.equal(reader.tick(), 0);
  assert.deepEqual(bySession(db), { ["grok-build:" + A]: 121_020, ["grok-build:" + B]: 30_010 });
  // Started again with the log gone, it still knows which sessions it has counted.
  assert.deepEqual([...start().sessions()].sort(), [
    [A, true],
    [B, true],
  ]);
  db.close();
});

test("a call already recorded moves when the log shows it was another session's", () => {
  const { log, db, start } = setup();
  const reader = start();
  writeFileSync(log, text(turn(A, id(1)), turn(B, id(2)), call(id(1)), call(id(2)), ring(1, 20_000)));
  assert.equal(reader.tick(), 1);
  assert.deepEqual(bySession(db), { ["grok-build:" + A]: 20_010 });
  appendFileSync(log, text(done(id(2)), ring(2, 60_000)));
  for (const added of [reader.tick() === 2, start().tick() === 0]) {
    assert.ok(added);
    assert.deepEqual(bySession(db), { ["grok-build:" + A]: 60_010, ["grok-build:" + B]: 20_010 });
  }
  db.close();
});

test("two calls that ended in the same millisecond with the same counts are two, each time the log is read", () => {
  const { log, db, start } = setup();
  const calls = [turn(A, id(1)), turn(B, id(2)), call(id(1)), call(id(2)), ring(1, 20_000), ring(1, 20_000)];
  writeFileSync(log, text(...calls));
  assert.equal(start().tick(), 2);
  assert.equal(start().tick(), 0);
  assert.deepEqual(bySession(db), { ["grok-build:" + A]: 20_010, ["grok-build:" + B]: 20_010 });
  appendFileSync(log, text(call(id(1), 1), call(id(2), 1), ring(2, 21_000), ring(2, 21_000, 10, { model: "claude-opus-5.6" })));
  assert.equal(start().tick(), 2);
  assert.equal(tokens(db), 82_040);
  db.close();
});

test("a log written anew in place, with lines of the same length, is read again", () => {
  const { log, db, start } = setup();
  const reader = start();
  const lines = (at: number, input: number) => text(turn(A, id(1)), call(id(1)), ring(at, input));
  writeFileSync(log, lines(1, 60_000));
  assert.equal(reader.tick(), 1);
  writeFileSync(log, lines(2, 70_000));
  assert.equal(reader.tick(), 1);
  assert.equal(tokens(db), 130_020);
  // Only its beginning differs, and it has grown meanwhile.
  writeFileSync(log, text(turn(B, id(1)), call(id(1)), ring(2, 70_000), "x".repeat(300), call(id(1), 1), ring(3, 71_000)));
  assert.equal(reader.tick(), 1);
  assert.equal(bySession(db)["grok-build:" + B], 71_010);
  db.close();
});

test("a long log is read over several looks, whole", () => {
  const { log, db, start } = setup();
  const filler = "x".repeat(1_000_000) + "\n";
  writeFileSync(log, text(turn(A, id(1)), call(id(1)), ring(1, 50_000)) + filler.repeat(9) + text(call(id(1), 1), ring(2, 51_000)));
  // A line longer than one chunk is passed over, and the one after it is read.
  appendFileSync(log, "y".repeat(18_000_000) + "\n" + text(call(id(1), 2), ring(3, 52_000)) + filler.repeat(9) + text(call(id(1), 3), ring(4, 53_000)));
  const reader = start();
  const first = reader.tick();
  assert.ok(first > 0 && first < 4, "one look doesn't read it all: " + first);
  let added = first;
  for (let n = 0; n < 5; n++) added += reader.tick();
  assert.equal(added, 4);
  assert.equal(tokens(db), 206_040);
  db.close();
});

test("a session has one source: its own complete usage file replaces what the log gave", () => {
  const { home, log, db, start, folder, usageFile } = setup();
  folder(A);
  const reader = start();
  const seen = new Map();
  const poll = () => [reader.tick(), importNativeBuildUsage(db, seen, home, reader)];
  assert.deepEqual(poll(), [0, { written: 0, availability: "unavailable" }]);
  writeFileSync(log, text(turn(A, id(1)), call(id(1)), ring(1, 60_000)));
  assert.deepEqual(poll(), [1, { written: 0, availability: "measured" }]);
  // An incomplete file would lose calls the log has.
  usageFile(A, 60_000, [{ turnNumber: 2 }]);
  assert.deepEqual(poll(), [0, { written: 0, availability: "partial" }]);
  assert.equal(tokens(db), 60_010);
  usageFile(A, 60_000);
  assert.deepEqual(poll(), [0, { written: 1, availability: "measured" }]);
  assert.equal(tokens(db), 60_010);
  assert.equal(db.prepare("SELECT key FROM events").all().length, 1);
  // The log goes on, and a new start reads it from its beginning. The file stays the only source.
  appendFileSync(log, text(call(id(1), 1), ring(2, 61_000)));
  assert.equal(reader.tick(), 0);
  assert.equal(start().tick(), 0);
  assert.equal(tokens(db), 60_010);
  db.close();
});

test("a file of one of two sessions whose calls were mixed never counts a call again", () => {
  const mixed = text(turn(A, id(1)), turn(B, id(2)), call(id(1)), call(id(2)), ring(1, 20_000), ring(2, 60_000));
  const after = setup();
  after.folder(B);
  writeFileSync(after.log, mixed);
  const reader = after.start();
  assert.equal(reader.tick(), 2);
  // B's answer came first, and nothing in the log said so: A's file has what was given to B.
  after.usageFile(A, 60_000);
  const withoutLog = () => (rmSync(after.log), after.start());
  for (const host of [reader, after.start(), withoutLog()]) {
    host.tick();
    assert.deepEqual(importNativeBuildUsage(after.db, new Map(), after.home, host), { written: 0, availability: "measured" });
    assert.equal(tokens(after.db), 80_020);
  }
  after.db.close();

  // The file was there first. Which call is B's alone can't be known: B's count is incomplete, and nothing is added to A's.
  const first = setup();
  first.folder(B);
  first.usageFile(A, 60_000);
  importNativeBuildUsage(first.db, new Map(), first.home, first.start());
  writeFileSync(first.log, mixed);
  const late = first.start();
  assert.equal(late.tick(), 0);
  assert.equal(importNativeBuildUsage(first.db, new Map(), first.home, late).availability, "partial");
  assert.equal(tokens(first.db), 60_010);
  first.db.close();
});

test("calls of no known session count until a session's own file could have them too", () => {
  const { home, log, db, start, usageFile } = setup();
  writeFileSync(log, text(turn(A, id(1)), call(id(1)), ring(1, 30_000), turn(B, id(2)), call(id(9)), ring(2, 20_000)));
  const reader = start();
  assert.equal(reader.tick(), 2);
  assert.deepEqual([bySession(db)["cursor-log:unplaced"], reader.sessions().get(A)], [20_010, true]);
  usageFile(B, 20_000);
  importNativeBuildUsage(db, new Map(), home, reader);
  assert.equal(tokens(db), 50_020);
  for (const host of [reader, start()]) {
    assert.equal(host.tick(), 0);
    assert.deepEqual([tokens(db), host.sessions().get(A)], [50_020, false]);
  }
  db.close();
});

test("a session with calls missing from the log is incomplete, and one never logged is unavailable", () => {
  const { home, log, db, start, folder } = setup();
  const reader = start();
  const state = (host = reader) => {
    host.tick();
    return importNativeBuildUsage(db, new Map(), home, host).availability;
  };
  folder(A);
  writeFileSync(log, text(turn(A, id(1)), call(id(1)), ring(1, 60_000)));
  assert.equal(state(), "measured");
  appendFileSync(log, text(turn(A, id(2), "connect")));
  assert.equal(state(), "partial");
  // A new log doesn't bring back what the old one showed to be missing. Neither does a new start.
  writeFileSync(log, text(boot));
  assert.deepEqual([state(), state(start()), tokens(db)], ["partial", "partial", 60_010]);
  // Nor does deleting the session, whose calls stay counted.
  rmSync(folder(A), { recursive: true });
  assert.equal(state(), "partial");
  db.close();
});

test("a reading nobody could read stays missing when the log is gone", () => {
  const { log, db, start } = setup();
  writeFileSync(log, text(turn(A, id(1)), call(id(1)), ring(1, 60_000), call(id(1), 1), ring(2, 61_000).replace("outputTokens", "completionTokens")));
  const reader = start();
  reader.tick();
  rmSync(log);
  reader.tick();
  for (const host of [reader, start()]) assert.equal(host.sessions().get(A), false);
  db.close();
});

test("what is missing is known before anything is counted", () => {
  const { home, log, db } = setup();
  writeFileSync(log, text(turn(A, id(1)), call(id(1)), ring(1, 60_000), turn(A, id(2), "connect")));
  // A folder is in the way of the file.
  const stateFile = join(home, "blocked");
  mkdirSync(join(stateFile, "x"), { recursive: true });
  const reader = cursorLogUsage(db, { home, stateFile });
  assert.deepEqual([reader.tick(), tokens(db)], [0, 0]);
  rmSync(stateFile, { recursive: true });
  assert.deepEqual([reader.tick(), tokens(db)], [1, 60_010]);
  assert.equal(reader.sessions().get(A), false);
  db.close();
});

test("the usage report counts logged calls as requests and names where they came from", () => {
  const { log, db, start } = setup();
  writeFileSync(
    log,
    text(turn(A, id(1)), call(id(1)), ring(1, 60_000, 10, { read: 50_000 }), call(id(1), 1), ring(2, 61_000, 10, { model: "claude-opus-5.6" })),
  );
  start().tick();
  const { models } = agentUsage(db, [START, START + 86_400_000], false);
  assert.deepEqual(
    models.map((m) => [m.agent, m.model, m.input, m.output, m.requests, m.origin]).sort(),
    [
      ["grok-acp", "claude-opus-5.6", 61_000, 10, 1, "cursor-log"],
      ["grok-acp", "grok-4.7", 60_000, 10, 1, "cursor-log"],
    ].sort(),
  );
  db.close();
});

test("what a session did here and what ran on Cursor's computers both count, whichever is read first", () => {
  const counts = { input: 40_000, output: 20, cacheRead: 0, cacheWrite: 0 };
  const cloud = { id: "bc-" + A, stamp: "1", updatedAt: START, runs: [{ id: "run-1", at: START, state: "measured" as const, counts }], total: counts };
  for (const cloudFirst of [true, false]) {
    const { log, db, start } = setup();
    writeFileSync(log, text(turn(A, id(1)), call(id(1)), ring(1, 60_000), turn(A, id(2), "connect")));
    const steps = [() => start().tick(), () => recordCloudAgent(db, cursorCloudUsage, cloud, START)];
    for (const step of cloudFirst ? steps.reverse() : steps) step();
    for (const step of steps) step();
    assert.equal(tokens(db), 100_030);
    db.close();
  }
});
