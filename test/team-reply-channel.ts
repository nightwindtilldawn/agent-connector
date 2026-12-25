// The stage of team-reply-lifecycle*.test.ts: the engine's own pieces with the production ClaudeChannel as the reply
// channel, a plug-in played by the files it writes, and the table of what becomes of the owner's reply on each path.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ClaudeChannel } from "../src/claude-channel.ts";
import { channelReplies } from "../src/messaging/channel-delivery.ts";
import { engine, LEAD, type Setup, task, WORKER } from "./team-engine.ts";

/** What the plug-in can write of a prompt, or that its file is gone. `refused` and `expired` are both the channel's `refused`. */
export type Word = "taken" | "started" | "refused" | "expired" | "removed";
/** Where a reply is on its way: left for the plug-in, claimed by it, and after its last word, before any pass saw that. */
export type Point = "waiting" | "taken" | "final";
const BLOCKER = "There is no key.";
/**
 * What an engine that restarts makes of a reply whose channel id it never recorded: it stopped between the handoff
 * and the record. By the rule it didn't arrive, whatever the plug-in says of it later.
 */
const UNRECORDED = "failed";

export interface Stage {
  s: Setup;
  run: string;
  claim: string;
  plugin: ReturnType<typeof pluginIn>;
  channel: ClaudeChannel;
  /** The owner writes in the reply box. Returns the prompt's id, as the channel's folder has it. */
  replies(text?: string): Promise<string>;
  /** The next reply is left with the channel, and the engine ends before it records anything of that. */
  stopsAtHandoff(): void;
  restarts(): Promise<void>;
  /** The worker goes on, and then reports the same blocker again. */
  reportsAgain(): Promise<void>;
  passes(n?: number): Promise<void>;
  fact(): string[];
  counted(): number[];
}

/** The plug-in of the worker's session, by the files it writes into the channel's folder. */
export function pluginIn(dir: string, session = "worker") {
  const file = (id: string) => join(dir, "prompts", session, `${id}.json`);
  const read = (id: string) => JSON.parse(readFileSync(file(id), "utf8")) as { id: string; at: number; takenAt?: number };
  const write = (id: string, more: Record<string, unknown>) => {
    const { id: name, at, takenAt = Date.now() } = read(id);
    writeFileSync(file(id), JSON.stringify({ id: name, at, takenAt, ...more }));
  };
  return {
    file,
    checksIn() {
      mkdirSync(join(dir, "sessions"), { recursive: true });
      writeFileSync(join(dir, "sessions", `${session}.json`), JSON.stringify({ at: Date.now(), version: "test", protocol: 2, features: ["stop"] }));
    },
    prompts: () => (existsSync(join(dir, "prompts", session)) ? readdirSync(join(dir, "prompts", session)).map((name) => name.slice(0, -".json".length)) : []),
    says(id: string, word: Word) {
      if (word === "taken") write(id, {});
      else if (word === "started") write(id, { startedAt: Date.now() });
      else if (word === "refused") write(id, { refused: "Error: the session was closed." });
      else if (word === "expired") write(id, { refused: "expired" });
      else rmSync(file(id));
    },
    /** A write the engine reads in the middle: the file is there and isn't whole. */
    halfWrites: (id: string) => writeFileSync(file(id), '{"id":'),
  };
}

export const count = (s: Setup, sql: string, ...values: string[]) => Number(s.db.prepare(`SELECT count(*) AS n FROM ${sql}`).get(...values)!.n);

/** A worker that reported its task blocked, a leader that was told and didn't answer, and one turn left in the run. */
export async function within(play: (stage: Stage) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), "ac-reply-channel-"));
  const channel = new ClaudeChannel(dir);
  const plugin = pluginIn(dir);
  const real = channelReplies(channel);
  let left: (() => void) | undefined;
  const s = await engine({
    quickLooks: true,
    replies: {
      ...real,
      send(session, text) {
        const out = real.send(session, text);
        left?.();
        return out;
      },
    },
  });
  try {
    const { run, ids } = await s.planned([task("one")]);
    await s.quiet();
    const claim = await s.accept(ids.one!, WORKER);
    await s.turn(WORKER, (session) => s.call(session, "report_progress", { claim, progress: "blocked", blocker: BLOCKER }));
    await s.quiet();
    // An answer that counts wakes the worker, which takes the run's last turn: one that is counted wrongly shows.
    s.teamRuns.setLimit(run, s.teamRuns.run(run)!.turnsUsed + 1);
    const stage: Stage = {
      s,
      run,
      claim,
      plugin,
      channel,
      async replies(text = "Use the key in the safe.") {
        const before = new Set(plugin.prompts());
        plugin.checksIn();
        await (s.integrations.get("test")!.replies!.send("worker", text) as Promise<unknown>).catch(() => {});
        const [id, ...more] = plugin.prompts().filter((name) => !before.has(name));
        assert.ok(id !== undefined && more.length === 0, "the channel has the reply, once");
        return id;
      },
      stopsAtHandoff() {
        left = () => {
          left = undefined;
          queueMicrotask(() => s.db.close());
        };
      },
      async restarts() {
        await s.stop().catch(() => {});
        await s.restart();
      },
      async reportsAgain() {
        for (const report of [{ progress: "in_progress" }, { progress: "blocked", blocker: BLOCKER }]) {
          const answer = await s.ask(WORKER, "report_progress", { claim, ...report });
          assert.notEqual(answer.ok, false, JSON.stringify(answer));
        }
      },
      async passes(n = 4) {
        for (let i = 0; i < n; i++) await s.tick();
      },
      fact: () =>
        (s.db.prepare("SELECT state FROM team_blockers_facts WHERE kind = 'answer' AND how = 'o' ORDER BY id").all() as Array<{ state: string }>).map(
          (f) => f.state,
        ),
      // The wake-ups sent to the worker, the run's turns, what the worker waits for, and what is the owner's to settle.
      counted: () => [
        count(s, "team_wakes WHERE recipient = ?", WORKER),
        s.teamRuns.run(run)!.turnsUsed,
        count(s, "team_blockers_waiting"),
        count(s, "team_blockers_facts WHERE kind = 'escalated'"),
        count(s, "team_blockers_owners"),
      ],
    };
    await play(stage);
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

/** After the leader's answer nothing of the blocker is left, whatever became of the owner's reply before. */
export async function leaderUnblocks({ s }: Stage, what: string, owners = false) {
  await s.say(LEAD, WORKER);
  assert.deepEqual(
    [count(s, "team_blockers_waiting"), count(s, "team_blockers_facts WHERE kind = 'escalated'"), count(s, "team_blockers_owners")],
    owners ? [1, 1, 1] : [0, 0, 0],
    owners ? `${what}: the blocker is the owner's, and the leader's answer doesn't unblock the worker` : `${what}: the leader's answer unblocks the worker`,
  );
}

export interface Row {
  /** What the plug-in says of the reply, in order. Nothing: it stays as the channel left it. */
  path: Word[];
  /** The engine restarts there, or ended at the handoff before it recorded the channel's id. */
  restart: Point | "unrecorded" | null;
  /** The worker reports its blocker again there. */
  again: Point | null;
  /** A housekeeping pass at each point before the last word, so that the engine has seen every word on the way. */
  seen: boolean;
}
const unread = (point: Point) => (point === "final" ? "its last word is unread" : point);
export const nameOf = ({ path, restart, again, seen }: Row) =>
  [
    ["waiting", ...path].join(" → "),
    restart === "unrecorded" ? "the engine stops at the handoff" : restart ? `a restart while ${unread(restart)}` : "no restart",
    again ? `the blocker reported again while ${unread(again)}` : "not reported again",
    seen ? "a pass at each word" : "no pass until the end",
  ].join(" | ");

/**
 * What becomes of the fact by the rule. A reply whose client starts on it after its session reported again answers
 * nothing: the report it was written for is no longer what its session reported last, so it came too late, as a
 * message does that is started on then.
 */
export function ends({ path, restart, again }: Row): "sent" | "stands" | "failed" {
  if (restart === "unrecorded") return UNRECORDED;
  const last = path.at(-1);
  if (last === "started") return again === "waiting" || again === "taken" ? "failed" : "stands";
  return last === undefined || last === "taken" ? "sent" : "failed";
}

export async function plays(stage: Stage, row: Row) {
  const { plugin } = stage;
  const was = stage.counted();
  const at = async (point: Point) => {
    if (row.again === point) await stage.reportsAgain();
    if (row.seen && point !== "final") await stage.passes(1);
    if (row.restart === point) await stage.restarts();
  };
  if (row.restart === "unrecorded") stage.stopsAtHandoff();
  const id = await stage.replies();
  if (row.restart === "unrecorded") await stage.restarts();
  await at("waiting");
  for (const word of row.path) {
    plugin.says(id, word);
    await at(word === "taken" ? "taken" : "final");
  }
  if (row.path.at(-1) === "taken" || row.path.length === 0) await at("final");
  await stage.passes();
  const end = ends(row);
  // A reply that stands answers the report it was written after. One the worker made since still waits. Made after the
  // channel said that the client started on the reply, it came back after an answer: the call that reports it reads
  // the channel's word first, also when no pass has, and the blocker is the owner's.
  const answered = end === "stands" && row.again === null;
  const back = end === "stands" && row.again === "final";
  const expected = answered ? [was[0]! + 1, was[1]! + 1, 0, 0, 0] : back ? [was[0]!, was[1]!, 1, 1, 1] : was;
  assert.deepEqual([stage.fact(), stage.counted()], [[end], expected]);
  // Read again, as often as the engine passes: nothing more comes of the same file.
  await stage.passes(2);
  assert.deepEqual([stage.fact(), stage.counted()], [[end], expected], "after two more passes");
  await leaderUnblocks(stage, nameOf(row), back);
}

/** Codex's two sequences of round 13 (agent-connector-team-notes, m0-m8-round13.md), each a row of the table. */
export const CODEX: Record<string, Row> = {
  "Codex round 13, blocking 1: a reply that waited is refused while the engine is stopped, and the engine restarts": {
    path: ["refused"],
    restart: "final",
    again: null,
    seen: false,
  },
  "Codex round 13, blocking 2: a reply the plug-in took is refused, and the worker reports its blocker again before a pass reads that": {
    path: ["taken", "refused"],
    restart: null,
    again: "final",
    seen: true,
  },
};

/**
 * Every row for these paths: a restart at each point or none, the engine stopping at the handoff, the blocker
 * reported again at each point or not, with the engine reading each word on the way and without. Left out is only
 * what plays the same: with no pass on the way the engine sees nothing between the handoff and the last word, so a
 * restart or a report in between is one before the last word is read.
 */
export function rowsOf(paths: Word[][]): Row[] {
  const rows: Row[] = [];
  for (const path of paths) {
    const points: Point[] = ["waiting", ...(path.includes("taken") ? (["taken"] as const) : []), "final"];
    for (const restart of [null, "unrecorded", ...points] as const)
      for (const again of [null, ...points])
        for (const seen of [true, false]) {
          const between = (point: Point | "unrecorded" | null) => point === "waiting" || point === "taken";
          if (!seen && (between(restart) || between(again) || restart === "unrecorded")) continue;
          // Stopped at the handoff, the reply failed whatever comes: reported again once, at the end, is enough.
          if (restart === "unrecorded" && between(again)) continue;
          rows.push({ path, restart, again, seen });
        }
  }
  return rows;
}

/** One test for each row, by its name: Codex's two by theirs. */
export function table(paths: Word[][]) {
  for (const row of rowsOf(paths)) {
    const codex = Object.entries(CODEX).find(([, known]) => JSON.stringify(known) === JSON.stringify(row))?.[0];
    test(codex ?? nameOf(row), () => within((stage) => plays(stage, row)));
  }
}
