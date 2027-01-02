// The end of a turn in a Claude Code log that never writes one. Only Claude Code in a terminal writes how long a turn
// took. Its desktop app and `claude -p` leave the model's final answer as the last word (2.1.358, counted over 62 and 32
// turns of real logs). Before, such a turn stayed open until the session's next prompt: a task its session had finished
// was never completed, and one it was offered right after an earlier turn was called unassessed.
// Temporary ledgers and logs only. No agent is started.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-connector-answers-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.AGENT_CONNECTOR_DATA = join(root, "data");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");

const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { claude } = await import("../src/agents/claude.ts");
const { TurnRecords, followTurns } = await import("../src/turn-records.ts");
type TurnEvidence = import("../src/turn-records.ts").TurnEvidence;
type TurnMark = import("../src/agents/types.ts").TurnMark;
type TurnMove = import("../src/turn-records.ts").TurnMove;

const T = Date.UTC(2027, 0, 1, 12);
const S = 1000;
const iso = (at: number) => new Date(at).toISOString();

/** The lines of a desktop or headless session, as Claude Code 2.1.358 writes them. */
function lines(sessionId: string) {
  const line = (at: number, v: object) => ({ sessionId, timestamp: iso(at), entrypoint: "sdk-cli", isSidechain: false, ...v });
  const user = (at: number, content: unknown, extra: object = {}) => line(at, { type: "user", message: { role: "user", content }, ...extra });
  const model = (at: number, stop_reason: string | null, part: object, extra: object = {}) =>
    line(at, { type: "assistant", message: { role: "assistant", id: `m${at}`, model: "claude-sonnet-5-6", stop_reason, content: [part] }, ...extra });
  return {
    line,
    user,
    model,
    prompt: (at: number) => user(at, "go on"),
    call: (at: number) => model(at, "tool_use", { type: "tool_use", id: `t${at}`, name: "Bash", input: {} }),
    result: (at: number) => user(at, [{ type: "tool_result", tool_use_id: "t", content: "done" }]),
    /** The final answer, over the two lines one response takes. */
    answer: (at: number) => [model(at - 1, "end_turn", { type: "thinking", thinking: "" }), model(at, "end_turn", { type: "text", text: "Done." })],
    duration: (at: number) => line(at, { type: "system", subtype: "turn_duration", durationMs: 1 }),
  };
}

function marks(all: object[], path = join(root, "claude", "projects", "p", "x.jsonl")): string[] {
  const out: string[] = [];
  const sink = new Proxy({ turn: (m: TurnMark) => out.push(`${m.phase} ${(m.at! - T) / S}${m.ended ? ` ${m.ended}` : ""}`) } as any, {
    get: (target, key) => target[key] ?? (() => {}),
  });
  const state = {};
  for (const [offset, v] of all.entries()) claude.parseLine(v, { path, offset, state }, sink);
  return [...out, ...(claude.lastAnswer!(state) ? [`answer ${(claude.lastAnswer!(state)!.at - T) / S}`] : [])];
}

test("a final answer is the turn's end once the next prompt follows it, and the log's last word until then", () => {
  const l = lines("x");
  const turn = [l.prompt(T), l.call(T + 2 * S), l.result(T + 3 * S), ...l.answer(T + 5 * S)];
  assert.deepEqual(marks(turn), ["start 0", "answer 5"], "by itself it ends nothing");
  assert.deepEqual(marks([...turn, l.prompt(T + 9 * S)]), ["start 0", "end 5 finished", "start 9"]);
  // A message that waited is taken up at once. What a background task found starts a turn as well.
  assert.deepEqual(marks([...turn, l.user(T + 5 * S, "<task-notification/>", { origin: { kind: "task-notification" }, isMeta: true })]), [
    "start 0",
    "end 5 finished",
    "start 5",
  ]);
  // Claude Code in a terminal: its own end comes first, and is the only one.
  assert.deepEqual(marks([...turn, l.duration(T + 6 * S), l.prompt(T + 9 * S)]), ["start 0", "end 6 finished", "start 9"]);
});

test("an answer after which the turn went on is no end", () => {
  const l = lines("x");
  const turn = [l.prompt(T), ...l.answer(T + 5 * S)];
  const on: Array<[what: string, ...rest: object[]]> = [
    ["a call", l.call(T + 7 * S)],
    ["a call's result", l.result(T + 7 * S)],
    ["what a stop hook asks for", l.user(T + 6 * S, "Stop hook feedback: run the tests", { isMeta: true })],
    ["a response cut short", l.model(T + 7 * S, null, { type: "text", text: "I also" })],
  ];
  for (const [what, ...rest] of on) assert.deepEqual(marks([...turn, ...rest, l.prompt(T + 9 * S)]), ["start 0", "start 9"], what);
  // The answer it gives after that is the end.
  assert.deepEqual(marks([...turn, l.user(T + 6 * S, "Stop hook feedback", { isMeta: true }), ...l.answer(T + 8 * S), l.prompt(T + 9 * S)]), [
    "start 0",
    "end 8 finished",
    "start 9",
  ]);
  // A request that failed, or one the user stopped, ended the turn its own way.
  const failed = l.line(T + 7 * S, {
    type: "assistant",
    isApiErrorMessage: true,
    error: "rate_limit",
    message: { role: "assistant", model: "<synthetic>", content: [] },
  });
  assert.deepEqual(marks([...turn, failed, l.prompt(T + 9 * S)]), ["start 0", "end 7 usage-limit", "start 9"]);
  // With the clock set back before the next prompt, nothing says when the turn was over.
  assert.deepEqual(marks([...turn, l.prompt(T + 4 * S)]), ["start 0", "start 4"]);
});

test("what the client notes beside an answer leaves it the last word, and a sub-agent's answer is none", () => {
  const l = lines("x");
  const turn = [l.prompt(T), ...l.answer(T + 5 * S)];
  const beside = [
    l.line(T + 5 * S, { type: "system", subtype: "stop_hook_summary", hookCount: 1 }),
    { type: "last-prompt", lastPrompt: "go on", sessionId: "x" },
    { type: "data-flow-records", v: 1, sessionId: "x", records: [] },
    l.user(T + 6 * S, "<local-command-caveat>…</local-command-caveat>", { isMeta: true }),
    l.user(T + 6 * S, "<command-name>/usage</command-name>"),
    l.user(T + 6 * S, "<local-command-stdout>…</local-command-stdout>"),
    l.line(T + 7 * S, { type: "assistant", message: { role: "assistant", model: "<synthetic>", stop_reason: "stop_sequence", content: [] } }),
  ];
  assert.deepEqual(marks([...turn, ...beside]), ["start 0", "answer 5"]);
  const sub = l.model(T + 3 * S, "end_turn", { type: "text", text: "Found it." }, { isSidechain: true });
  assert.deepEqual(marks([l.prompt(T), l.call(T + S), sub]), ["start 0"]);
  assert.deepEqual(
    marks([l.model(T + 3 * S, "end_turn", { type: "text", text: "Found it." })], join(root, "claude", "projects", "p", "x", "subagents", "agent-a.jsonl")),
    [],
  );
});

/** An engine over a ledger and logs on disk, with the client's word on each session set by the test. */
function world(name: string) {
  const db = openDb(":memory:");
  const clock = { t: T };
  const says = { now: "busy" as TurnEvidence };
  const file = join(root, "claude", "projects", "q", `${name}.jsonl`);
  const engine = new Engine(db, [{ ...claude, discover: () => [file] }]);
  const records = new TurnRecords(db, {
    since: T,
    now: () => clock.t,
    ticks: () => clock.t,
    evidence: () => says.now,
    answered: (agent, parser) => engine.agent(agent)?.lastAnswer?.(parser),
  });
  const told: TurnMove[] = [];
  const reconcile = followTurns(engine, records, { onTurn() {}, end: (_s, _from, _to, _record, move) => void told.push(move!) });
  mkdirSync(join(root, "claude", "projects", "q"), { recursive: true });
  const write = (...all: object[]) => appendFileSync(file, all.map((v) => JSON.stringify(v) + "\n").join(""));
  const pass = async (at: number) => {
    clock.t = at;
    engine.discover();
    engine.poll();
    return (await reconcile()).map((t) => [t.ended, (t.endedAt! - T) / S]);
  };
  const turns = () =>
    (db.prepare("SELECT * FROM turn_records WHERE session = ? ORDER BY id").all(`claude:${name}`) as any[]).map((r) =>
      [(r.started_at - T) / S, r.ended_at === null ? "open" : (r.ended_at - T) / S, r.ended, r.closed_by, r.end_timed].join(" "),
    );
  return { db, says, write, pass, turns, told, file, ...lines(name) };
}

test("a client that is in no turn ends the one whose final answer is the log's last word, at that answer", async () => {
  const w = world("idle");
  w.write(w.prompt(T), w.call(T + 2 * S), w.result(T + 20 * S), ...w.answer(T + 30 * S));
  // At work still, by its own word: a hook may make it go on.
  assert.deepEqual(await w.pass(T + 31 * S), []);
  w.says.now = "idle";
  assert.deepEqual(await w.pass(T + 51 * S), [], "idle once");
  assert.deepEqual(await w.pass(T + 71 * S), [["finished", 30]], "idle twice, with the log as it was");
  assert.deepEqual(w.turns(), ["0 30 finished log 1"]);
  // It is told as an end of the log's own, at its time: so the turn's files count as measured.
  assert.deepEqual(
    w.told.map((m) => [m.startedAt - T, m.endedAt! - T, m.endTimed]),
    [[0, 30 * S, true]],
  );
  // The next prompt gives the same end again, and begins a turn of its own. So does a real end that comes late.
  w.write(w.duration(T + 90 * S), w.prompt(T + 100 * S));
  w.says.now = "busy";
  await w.pass(T + 101 * S);
  assert.deepEqual(w.turns(), ["0 30 finished log 1", "100 open   1"]);
});

test("without a final answer as the last word, a client in no turn leaves the turn open", async () => {
  for (const [name, ...last] of [
    ["call", lines("call").call(T + 30 * S)],
    ["result", lines("result").result(T + 30 * S)],
    ["hook", ...lines("hook").answer(T + 29 * S), lines("hook").user(T + 30 * S, "Stop hook feedback", { isMeta: true })],
  ] as Array<[string, ...object[]]>) {
    const w = world(name);
    w.write(w.prompt(T), ...last);
    w.says.now = "idle";
    for (const at of [31, 51, 71, 91]) assert.deepEqual(await w.pass(T + at * S), [], name);
    assert.deepEqual(w.turns(), ["0 open   1"], name);
  }
});

test("a line half written after the answer, or a log that moves, holds the end back", async () => {
  const w = world("moves");
  w.write(w.prompt(T), ...w.answer(T + 10 * S));
  w.says.now = "idle";
  await w.pass(T + 20 * S);
  appendFileSync(w.file, '{"sessionId":"moves","type":"assis');
  for (const at of [40, 60, 80]) assert.deepEqual(await w.pass(T + at * S), []);
  // The line is whole now, and it is a call: the turn went on.
  appendFileSync(w.file, `tant","timestamp":"${iso(T + 85 * S)}","message":{"role":"assistant","stop_reason":"tool_use","content":[]}}\n`);
  for (const at of [100, 120, 140]) assert.deepEqual(await w.pass(T + at * S), []);
  assert.deepEqual(w.turns(), ["0 open   1"]);
  w.write(...w.answer(T + 150 * S));
  await w.pass(T + 160 * S);
  await w.pass(T + 180 * S);
  assert.deepEqual(w.turns(), ["0 150 finished log 1"]);
});

test("a command that answered and exited finished its turn. One that went without an answer was interrupted", async () => {
  const done = world("exited");
  done.write(done.prompt(T), ...done.answer(T + 10 * S));
  await done.pass(T + 11 * S);
  done.says.now = "gone";
  await done.pass(T + 30 * S);
  assert.deepEqual(await done.pass(T + 50 * S), [["finished", 10]]);
  const cut = world("killed");
  cut.write(cut.prompt(T), cut.call(T + 10 * S));
  await cut.pass(T + 11 * S);
  cut.says.now = "gone";
  await cut.pass(T + 30 * S);
  assert.deepEqual(await cut.pass(T + 50 * S), [["interrupted", 50]]);
});

test("a message taken up right after an answer ends the turn at the answer, not at the next prompt", async () => {
  const w = world("queued");
  w.write(w.prompt(T), ...w.answer(T + 10 * S));
  await w.pass(T + 11 * S);
  w.write(w.prompt(T + 12 * S), w.call(T + 13 * S));
  await w.pass(T + 14 * S);
  assert.deepEqual(w.turns(), ["0 10 finished log 1", "12 open   1"]);
});

test("the same turns are recorded however a log without ends was read: in one go, or in any parts", async () => {
  let seed = 7;
  const chance = (p: number) => (seed = (seed * 48271) % 2147483647) / 2147483647 < p;
  for (let n = 0; n < 12; n++) {
    const l = lines(`split-${n}`);
    const all: object[] = [];
    let at = T;
    for (let turn = 0; turn < 6; turn++) {
      all.push(l.prompt((at += 5 * S)));
      while (chance(0.5)) all.push(l.call((at += 3 * S)), l.result((at += S)));
      if (chance(0.3)) all.push(...l.answer((at += 3 * S)), l.user((at += S), "Stop hook feedback", { isMeta: true }), l.call((at += S)), l.result((at += S)));
      if (chance(0.85)) all.push(...l.answer((at += 3 * S)));
      if (chance(0.2)) all.push(l.duration((at += S)));
    }
    const ends = async (name: string, parts: boolean) => {
      const w = world(`split-${n}`);
      rmSync(w.file, { force: true });
      writeFileSync(w.file, "");
      w.says.now = "unknown";
      for (const v of all) {
        w.write(v);
        if (parts && chance(0.5)) await w.pass(at + S);
      }
      await w.pass(at + 2 * S);
      assert.ok(statSync(w.file).size > 0, name);
      return w.turns();
    };
    const whole = await ends("whole", false);
    assert.equal(whole.length, 6);
    assert.deepEqual(await ends("parts", true), whole, `history ${n}`);
  }
});
