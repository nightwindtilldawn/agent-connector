// What a turn changed, measured: snapshots of a temporary workspace before and
// after, compared. Never the user's projects; the workspace's own git (none
// here) is never touched.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-connector-changes-"));
// A finished turn tidies its snapshots with git in the background: wait for
// that before deleting the folder git is still writing in.
const trackers: Array<{ settled(): Promise<void> }> = [];
after(async () => {
  await Promise.all(trackers.map((t) => t.settled()));
  rmSync(root, { recursive: true, force: true });
});
process.env.AGENT_CONNECTOR_DATA = join(root, "data");
process.env.GROK_BOT_DIR = join(root, "grok-bot-none");
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");

const { WorkspaceSnapshots, untrackable } = await import("../src/workspace-snapshots.ts");
const { TurnChanges, turnChangesOf } = await import("../src/turn-changes.ts");
const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { claude } = await import("../src/agents/claude.ts");

const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
const lines = (n: number, tag = "line") => Array.from({ length: n }, (_, i) => `${tag} ${i + 1}`).join("\n") + "\n";

function workspace(name: string) {
  const ws = join(root, name);
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src", "keep.ts"), lines(10));
  writeFileSync(join(ws, "src", "edit.ts"), lines(10));
  writeFileSync(join(ws, "src", "gone.ts"), lines(5));
  writeFileSync(join(ws, "src", "old-name.ts"), lines(40, "stable"));
  writeFileSync(join(ws, "src", "restored.ts"), lines(3));
  mkdirSync(join(ws, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "x\n");
  return ws;
}

test("a snapshot pair gives the real net change: added, edited, deleted, renamed, binary; restored and ignored files don't show", async () => {
  const ws = workspace("ws-a");
  const shots = new WorkspaceSnapshots(join(root, "data"));
  const before = await shots.snapshot(ws);

  // Changes made any way at all (here: plain file writes, as a shell command would).
  writeFileSync(join(ws, "src", "edit.ts"), lines(10).replace("line 3\n", "line three\n") + "line 11\nline 12\n");
  writeFileSync(join(ws, "src", "new.ts"), lines(4, "fresh"));
  unlinkSync(join(ws, "src", "gone.ts"));
  renameSync(join(ws, "src", "old-name.ts"), join(ws, "src", "new-name.ts"));
  writeFileSync(join(ws, "src", "restored.ts"), "changed for a moment\n");
  writeFileSync(join(ws, "src", "restored.ts"), lines(3)); // and put back
  writeFileSync(join(ws, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3, 0, 0, 255]));
  writeFileSync(join(ws, "node_modules", "pkg", "index.js"), "changed\n"); // ignored
  writeFileSync(join(ws, ".env"), "SECRET=1\n"); // never copied

  const after = await shots.snapshot(ws);
  const files = await shots.diff(ws, before, after);
  const by = Object.fromEntries(files.map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(by).sort(), ["logo.png", "src/edit.ts", "src/gone.ts", "src/new-name.ts", "src/new.ts"]);
  assert.deepEqual([by["src/edit.ts"].status, by["src/edit.ts"].added, by["src/edit.ts"].removed], ["M", 3, 1]); // net: one line changed, two added
  assert.deepEqual([by["src/new.ts"].status, by["src/new.ts"].added, by["src/new.ts"].removed], ["A", 4, 0]);
  assert.deepEqual([by["src/gone.ts"].status, by["src/gone.ts"].removed], ["D", 5]);
  assert.deepEqual(
    [by["src/new-name.ts"].status, by["src/new-name.ts"].old, by["src/new-name.ts"].added, by["src/new-name.ts"].removed],
    ["R", "src/old-name.ts", 0, 0],
  );
  assert.equal(by["logo.png"].binary, true);
  assert.equal(by["logo.png"].added, undefined);
  assert.match(by["src/edit.ts"].patch!, /^@@/);
  assert.match(by["src/edit.ts"].patch!, /\n\+line three\n/);
  assert.equal(await shots.diff(ws, after, after).then((f) => f.length), 0);
});

test("waiting for every folder's git work ends, also when one folder is given more meanwhile", async () => {
  const [one, two] = [workspace("ws-one"), workspace("ws-two")];
  const shots = new WorkspaceSnapshots(join(root, "data"));
  let later: Promise<string> | undefined;
  void shots.snapshot(one).then(() => (later = shots.snapshot(one)));
  void shots.snapshot(two);
  await shots.settled();
  assert.equal(await Promise.race([later, sleep(0).then(() => "under way")]), await later, "what was asked for meanwhile is over too");
});

test("home-level folders and drives aren't tracked", () => {
  assert.match(untrackable(join(process.env.USERPROFILE ?? process.env.HOME ?? "C:\\Users\\x"))!, /home/);
  assert.equal(untrackable(join(root, "nowhere")), "folder not found");
  assert.equal(untrackable(root), undefined);
});

/** A ledger with one session (and maybe a neighbour) in `ws`. */
function ledger(ws: string, neighbour = false) {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES (?, ?, ?, ?)").run("claude:s1", "claude", "s1", ws);
  if (neighbour) db.prepare("INSERT INTO sessions (key, agent, session_id, cwd) VALUES (?, ?, ?, ?)").run("codex:s2", "codex", "s2", ws);
  return db;
}
const event = (db: any, session: string, at: number) =>
  db
    .prepare("INSERT INTO events (key, session, agent, model, at, input, output, reasoning, cache_read, cache_write) VALUES (?, ?, ?, 'm', ?, 1, 1, 0, 0, 0)")
    .run(`${session}:${at}`, session, session.split(":")[0], at);

test("a live turn: snapshot at its start and end, stored as complete with every file", async () => {
  const ws = workspace("ws-b");
  const db = ledger(ws);
  const tracker = new TurnChanges(db, new Engine(db, []), join(root, "data"));
  trackers.push(tracker);
  const t = Date.now();
  tracker.onTurn({ agent: "claude", sessionId: "s1", phase: "start", at: t });
  await tracker.settled();
  event(db, "claude:s1", Date.now() + 10); // its first model call, after the baseline
  writeFileSync(join(ws, "src", "edit.ts"), lines(12));
  tracker.onTurn({ agent: "claude", sessionId: "s1", phase: "end", at: Date.now() });
  await tracker.settled();
  const [turn] = turnChangesOf(db, "claude:s1");
  assert.equal(turn.status, "complete");
  assert.deepEqual(
    turn.files.map((f) => [f.path, f.added, f.removed, f.attributed]),
    [["src/edit.ts", 2, 0, true]],
  );
});

test("history being read is not tracked; a late baseline makes a turn partial", async () => {
  const ws = workspace("ws-c");
  const db = ledger(ws);
  const tracker = new TurnChanges(db, new Engine(db, []), join(root, "data"));
  trackers.push(tracker);
  tracker.onTurn({ agent: "claude", sessionId: "s1", phase: "start", at: Date.now() - 10 * 60_000 }); // an old turn in the log
  tracker.onTurn({ agent: "claude", sessionId: "s1", phase: "end", at: Date.now() - 9 * 60_000 });
  await tracker.settled();
  assert.equal(turnChangesOf(db, "claude:s1").length, 0);

  const t = Date.now() - 5000;
  event(db, "claude:s1", t + 1000); // a model call finished before the engine saw the turn start
  tracker.onTurn({ agent: "claude", sessionId: "s1", phase: "start", at: t });
  await tracker.settled();
  writeFileSync(join(ws, "src", "new.ts"), "x\n");
  tracker.onTurn({ agent: "claude", sessionId: "s1", phase: "end", at: Date.now() });
  await tracker.settled();
  const [turn] = turnChangesOf(db, "claude:s1");
  assert.equal(turn.status, "partial");
  assert.match(turn.note!, /may be missing/);
});

test("the previous turn's last reply, just before a new prompt, doesn't make the new turn partial", async () => {
  const ws = workspace("ws-c2");
  const db = ledger(ws);
  const tracker = new TurnChanges(db, new Engine(db, []), join(root, "data"));
  trackers.push(tracker);
  const t = Date.now() - 3000;
  event(db, "claude:s1", t - 40); // the last turn's final reply, 40 ms before this prompt (seen live)
  tracker.onTurn({ agent: "claude", sessionId: "s1", phase: "start", at: t });
  await tracker.settled();
  writeFileSync(join(ws, "src", "new.ts"), "x\n");
  tracker.onTurn({ agent: "claude", sessionId: "s1", phase: "end", at: Date.now() });
  await tracker.settled();
  const [turn] = turnChangesOf(db, "claude:s1");
  assert.equal(turn.status, "complete");
});

test("the boundary: a call at the turn's start millisecond is the previous turn's; one a millisecond later is this turn's", async () => {
  for (const [name, offset, expected] of [
    ["ws-c3", 0, "complete"],
    ["ws-c4", 1, "partial"],
  ] as const) {
    const ws = workspace(name);
    const db = ledger(ws);
    const tracker = new TurnChanges(db, new Engine(db, []), join(root, "data"));
    trackers.push(tracker);
    const t = Date.now() - 3000;
    event(db, "claude:s1", t + offset); // finished before the engine took the baseline
    tracker.onTurn({ agent: "claude", sessionId: "s1", phase: "start", at: t });
    await tracker.settled();
    writeFileSync(join(ws, "src", "new.ts"), "x\n");
    tracker.onTurn({ agent: "claude", sessionId: "s1", phase: "end", at: Date.now() });
    await tracker.settled();
    const [turn] = turnChangesOf(db, "claude:s1");
    assert.equal(turn.status, expected, `a call ${offset} ms after the prompt`);
  }
});

test("another session active in the same folder: shared, and files no tool call named aren't attributed", async (context) => {
  const ws = workspace("ws-d");
  const db = ledger(ws, true);
  const tracker = new TurnChanges(db, new Engine(db, [claude]), join(root, "data"));
  trackers.push(tracker);
  // Simulate a baseline that starts later than the old 300 ms edit timer. Both trees still come from real Git.
  const snapshot = WorkspaceSnapshots.prototype.snapshot;
  const delayed = context.mock.method(
    WorkspaceSnapshots.prototype,
    "snapshot",
    async function (this: InstanceType<typeof WorkspaceSnapshots>, cwd: string) {
      await sleep(400);
      return snapshot.call(this, cwd);
    },
    { times: 1 },
  );
  const t = Date.now();
  tracker.onTurn({ agent: "claude", sessionId: "s1", phase: "start", at: t });
  await delayed.mock.calls[0].result;
  const transcript = join(root, "shared-turn.jsonl");
  const call = { type: "tool_use", name: "Edit", input: { file_path: "src/edit.ts" } };
  writeFileSync(transcript, JSON.stringify({ type: "assistant", timestamp: new Date().toISOString(), message: { role: "assistant", content: [call] } }));
  db.prepare("UPDATE sessions SET file = ? WHERE key = ?").run(transcript, "claude:s1");
  event(db, "codex:s2", Date.now()); // the neighbour works meanwhile
  writeFileSync(join(ws, "src", "keep.ts"), lines(11));
  writeFileSync(join(ws, "src", "edit.ts"), lines(12));
  tracker.onTurn({ agent: "claude", sessionId: "s1", phase: "end", at: Date.now() });
  await tracker.settled();
  const [turn] = turnChangesOf(db, "claude:s1");
  assert.equal(turn.status, "shared");
  assert.deepEqual(
    turn.files.map((f) => [f.path, f.added, f.removed, f.attributed]),
    [
      ["src/edit.ts", 2, 0, true],
      ["src/keep.ts", 1, 0, false],
    ],
  );
  assert.match(turn.note!, /Another session/);
  assert.ok(!existsSync(join(ws, ".git"))); // the workspace itself stays untouched
  assert.equal(readFileSync(join(ws, "src", "keep.ts"), "utf8"), lines(11));
  assert.equal(readFileSync(join(ws, "src", "edit.ts"), "utf8"), lines(12));
});
