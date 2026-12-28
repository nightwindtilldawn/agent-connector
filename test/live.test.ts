import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "ac-live-"));
process.env.CLAUDE_CONFIG_DIR = home;
const {
  BackgroundCanon,
  claudeFolderNow,
  claudeLookAgain,
  claudeOpenNow,
  OPEN_NOW_EVIDENCE_MS,
  claudeProcesses,
  claudeSessionsVerified,
  grokSessionsPresent,
  lookUpStartTimesAsync,
  ProcessEvidence,
  sameStart,
} = await import("../src/live.ts");

const register = (name: string, v: object) => {
  mkdirSync(join(home, "sessions"), { recursive: true });
  writeFileSync(join(home, "sessions", `${name}.json`), JSON.stringify(v));
};
const clearRegistry = () => rmSync(join(home, "sessions"), { recursive: true, force: true });
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));

/** A lookup that answers what `answer` says, counting calls and the most running at once. */
function fakeLookUp(answer: (pids: number[]) => Map<number, string | { start: string; path: string | null } | null> | null, delayMs = 5) {
  const stats = { calls: 0, running: 0, maxRunning: 0, pids: [] as number[][] };
  const lookUp = async (pids: number[]) => {
    stats.calls++;
    stats.pids.push(pids);
    stats.running++;
    stats.maxRunning = Math.max(stats.maxRunning, stats.running);
    await new Promise((r) => setTimeout(r, delayMs));
    stats.running--;
    return answer(pids);
  };
  return { lookUp, stats };
}

const START = "134405417815847471";

test("a session's folder is read from the registry as it is now, without waiting; what can't be told is undefined", () => {
  clearRegistry();
  assert.equal(claudeFolderNow("s1"), undefined, "no registry");
  register("a", { pid: process.pid, sessionId: "s1", cwd: "C:\\one" });
  assert.equal(claudeFolderNow("s1"), "C:\\one");
  register("a", { pid: process.pid, sessionId: "s1", cwd: "C:\\two" });
  assert.equal(claudeFolderNow("s1"), "C:\\two", "the folder it moved to");
  assert.equal(claudeFolderNow("s2"), undefined, "no such session");
  register("b", { pid: process.pid, sessionId: "s2" });
  assert.equal(claudeFolderNow("s2"), null, "a session that records no folder");
  // The same session twice: told only when both agree.
  register("c", { pid: process.pid, sessionId: "s1", cwd: "C:\\two" });
  assert.equal(claudeFolderNow("s1"), "C:\\two");
  register("c", { pid: process.pid, sessionId: "s1", cwd: "C:\\three" });
  assert.equal(claudeFolderNow("s1"), undefined);
  // Two names of one folder are one folder, as its short 8.3 name and its long one are.
  register("a", { pid: process.pid, sessionId: "s1", cwd: home });
  for (const cwd of [realpathSync.native(home), home.toUpperCase(), join(home, "sessions", "..")]) {
    register("c", { pid: process.pid, sessionId: "s1", cwd });
    const now = claudeFolderNow("s1");
    assert.equal(now && realpathSync.native(now), realpathSync.native(home), cwd);
  }
  register("c", { pid: process.pid, sessionId: "s1", cwd: "C:\\three" });
  assert.equal(claudeFolderNow("s1"), undefined);
  // An entry whose process is gone, or a file being rewritten, says nothing.
  register("a", { pid: 2147483647, sessionId: "s1", cwd: "C:\\two" });
  assert.equal(claudeFolderNow("s1"), "C:\\three");
  writeFileSync(join(home, "sessions", "c.json"), "{");
  assert.equal(claudeFolderNow("s1"), undefined);
  clearRegistry();
});

test("whether a session is open now is read without waiting, from a lookup made for the decision that asks; anything that can't be told is undefined", async () => {
  clearRegistry();
  let now = 1_000_000;
  type Found = Map<number, { start: string; path: string | null } | null> | null;
  const all = (pids: number[]): Found => new Map(pids.map((p) => [p, { start: START, path: null }]));
  let says = all;
  const { lookUp, stats } = fakeLookUp((pids) => says(pids));
  const gone = 2147483647;
  const evidence = { lookUp: lookUp as (pids: number[]) => Promise<Found>, now: () => now };
  mkdirSync(join(home, "sessions"));
  assert.equal(claudeOpenNow("s1", evidence), false, "a registry read whole, and no such session");
  register("a", { pid: process.pid, sessionId: "s1", cwd: "C:\\one", procStart: START });
  // Its file is there and some process has its number. Whether that is still Claude Code's isn't known yet, and
  // nothing is looked up to find out: the folder alone is no evidence that it is open.
  assert.deepEqual([claudeFolderNow("s1"), claudeOpenNow("s1", evidence), stats.calls], ["C:\\one", undefined, 0]);
  // Once it was looked up for the decision that asks, the same reading answers at once.
  await claudeLookAgain("s1", evidence);
  assert.deepEqual([claudeOpenNow("s1", evidence), stats.calls], [{ workspace: "C:\\one" }, 1]);
  // That lookup is for that decision only. A little later it says nothing any more.
  now += OPEN_NOW_EVIDENCE_MS + 1;
  assert.deepEqual([claudeOpenNow("s1", evidence), stats.calls], [undefined, 1]);
  // Looking again always looks up, whatever was known a moment before.
  await claudeLookAgain("s1", evidence);
  await claudeLookAgain("s1", evidence);
  assert.deepEqual([claudeOpenNow("s1", evidence), stats.calls], [{ workspace: "C:\\one" }, 3]);
  // It is a lookup of its own. The shared process evidence has no part in it: neither what that knows of the
  // process from before, nor that it has no room to look anything up now, decides what is read.
  const shared = new ProcessEvidence({ lookUp: async () => null, maxPending: 0 });
  assert.equal((await shared.get([process.pid], 0)).get(process.pid)?.kind, "unavailable");
  await claudeLookAgain("s1", evidence);
  assert.deepEqual([claudeOpenNow("s1", evidence), stats.calls], [{ workspace: "C:\\one" }, 4]);
  // A lookup that failed leaves nothing, also not what the one before it found.
  says = () => null;
  await claudeLookAgain("s1", evidence);
  assert.deepEqual([claudeOpenNow("s1", evidence), stats.calls], [undefined, 5]);
  // One Windows didn't say the process's start time in is no answer for that row.
  says = (pids) => new Map(pids.map((p) => [p, null]));
  await claudeLookAgain("s1", evidence);
  assert.equal(claudeOpenNow("s1", evidence), undefined);
  // Another session's lookup says nothing of this one.
  says = all;
  register("z", { pid: process.pid, sessionId: "s9", cwd: "C:\\nine", procStart: START });
  await claudeLookAgain("s9", evidence);
  assert.deepEqual([claudeOpenNow("s9", evidence), claudeOpenNow("s1", evidence)], [{ workspace: "C:\\nine" }, undefined]);
  rmSync(join(home, "sessions", "z.json"));
  // Two lookups of one session asked for at once: only the later one says anything, also where it failed and the
  // earlier one, which came back first, didn't.
  let asked = 0;
  says = (pids) => (asked++ === 0 ? all(pids) : null);
  await Promise.all([claudeLookAgain("s1", evidence), claudeLookAgain("s1", evidence)]);
  assert.deepEqual([asked, claudeOpenNow("s1", evidence)], [2, undefined]);
  says = all;
  await claudeLookAgain("s1", evidence);
  // The process's number belongs to another program now: closed.
  register("a", { pid: process.pid, sessionId: "s1", cwd: "C:\\one", procStart: "134404575024806555" });
  assert.equal(claudeOpenNow("s1", evidence), false);
  // No process has its number: closed, with nothing to look up.
  register("a", { pid: gone, sessionId: "s1", cwd: "C:\\one", procStart: START });
  assert.equal(claudeOpenNow("s1", evidence), false);
  // A number with no start time recorded for it, or one that is no time, doesn't say whose process it is: a running
  // process under that number may be any program's, so it isn't told as open.
  for (const procStart of [undefined, "soon", 5, ""]) {
    register("a", { pid: process.pid, sessionId: "s1", cwd: "C:\\one", ...(procStart !== undefined && { procStart }) });
    assert.equal(claudeOpenNow("s1", evidence), undefined, String(procStart));
  }
  // The folder is the one of the entry found open, in the same reading: an entry whose process is gone says nothing
  // of where, and two open entries in two folders are no answer.
  register("a", { pid: process.pid, sessionId: "s1", cwd: "C:\\one", procStart: START });
  register("b", { pid: gone, sessionId: "s1", cwd: "C:\\elsewhere", procStart: START });
  assert.deepEqual(claudeOpenNow("s1", evidence), { workspace: "C:\\one" });
  register("b", { pid: process.pid, sessionId: "s1", cwd: "C:\\elsewhere", procStart: START });
  assert.equal(claudeOpenNow("s1", evidence), undefined);
  // One row that is open and one that can't be told are no answer either: the other may be the session, elsewhere.
  // A row whose process wasn't looked up, and a row with no start time recorded. The registry lists only rows whose
  // process runs, as the test runner's own does.
  const other = process.ppid;
  register("b", { pid: other, sessionId: "s1", cwd: "C:\\elsewhere", procStart: START });
  assert.equal(claudeOpenNow("s1", evidence), undefined, "a second row whose process wasn't looked up");
  register("b", { pid: other, sessionId: "s1", cwd: "C:\\elsewhere" });
  await claudeLookAgain("s1", evidence);
  assert.equal(claudeOpenNow("s1", evidence), undefined, "a second row with no start time");
  rmSync(join(home, "sessions", "b.json"));
  assert.deepEqual(claudeOpenNow("s1", evidence), { workspace: "C:\\one" });
  // A registry that couldn't be read whole proves no session's absence, and no session's one folder: the file that
  // couldn't be read may be another row of it.
  writeFileSync(join(home, "sessions", `${process.pid}.json`), "{");
  assert.equal(claudeOpenNow("s2", evidence), undefined);
  assert.equal(claudeOpenNow("s1", evidence), undefined);
  clearRegistry();
  assert.equal(claudeOpenNow("s1", evidence), undefined, "no registry at all");
});

test("a partial Claude registry identifies unreadable live PID files and ignores stale or stray files", async () => {
  clearRegistry();
  mkdirSync(join(home, "sessions"));
  for (const filename of ["notes.json", "2147483647.json"]) writeFileSync(join(home, "sessions", filename), "{");
  assert.ok(!(await claudeSessionsVerified()).incomplete);
  const entry = join(home, "sessions", `${process.pid}.json`);
  for (const content of ["{", "{}"]) {
    writeFileSync(entry, content);
    const view = await claudeSessionsVerified();
    assert.equal(view.incomplete, true);
    assert.deepEqual([...view.unreadablePids!], [process.pid]);
  }
  clearRegistry();
  const missing = await claudeSessionsVerified();
  assert.equal(missing.incomplete, true);
  assert.equal(missing.unreadablePids, undefined);
});

test("review diagnostics require a single, live Claude image with matching start time", async () => {
  const { claudeReviewRecipient } = await import("../src/live.ts");
  clearRegistry();
  const entry = { pid: process.pid, sessionId: "review", procStart: "134405417815847470" };
  const live = async () => new Map([[process.pid, { start: entry.procStart, path: "C:/test/claude.exe" }]]);
  try {
    register("one", { ...entry, procStart: undefined });
    assert.equal(await claudeReviewRecipient("review", live), undefined);
    register("one", entry);
    assert.ok(await claudeReviewRecipient("review", live));
    assert.equal(await claudeReviewRecipient("review", async () => null), undefined);
    assert.equal(await claudeReviewRecipient("review", async () => new Map([[process.pid, { start: entry.procStart, path: "C:/other.exe" }]])), undefined);
    register("two", entry);
    assert.equal(await claudeReviewRecipient("review", live), undefined);
  } finally {
    clearRegistry();
  }
});

test("a session whose pid now belongs to another program is not running (verified), and is dropped from presence once known", async () => {
  clearRegistry();
  // All name this (living) process; only one recorded its real start time.
  register("a", { pid: process.pid, sessionId: "still-here", procStart: "134405417815847470", status: "busy" });
  register("b", { pid: process.pid, sessionId: "long-gone", procStart: "134404575024806555", status: "busy" });
  register("c", { pid: process.pid, sessionId: "no-start-recorded", status: "idle" });
  const { lookUp, stats } = fakeLookUp((pids) => new Map(pids.map((p) => [p, START])));
  const evidence = new ProcessEvidence({ lookUp });
  // Presence never waits: before the start time is known, every registered session shows.
  assert.deepEqual([...claudeProcesses(evidence).keys()].sort(), ["long-gone", "no-start-recorded", "still-here"]);
  const verified = await claudeSessionsVerified(evidence);
  assert.deepEqual([...verified.live.keys()].sort(), ["no-start-recorded", "still-here"]);
  assert.equal(verified.unavailable.size, 0);
  assert.equal(verified.live.get("still-here")?.status, "running");
  // Known now: presence drops the session whose pid moved on.
  assert.deepEqual([...claudeProcesses(evidence).keys()].sort(), ["no-start-recorded", "still-here"]);
  await claudeSessionsVerified(evidence);
  assert.equal(stats.calls, 1, "a living pid's start time is looked up once (one pid, one lookup)");
});

test("a failed or timed-out lookup is 'unavailable', never cached as an answer; presence still shows the session; it recovers", async () => {
  clearRegistry();
  register("a", { pid: process.pid, sessionId: "s1", procStart: START, status: "idle" });
  let failing = true;
  let now = 0;
  const { lookUp, stats } = fakeLookUp((pids) => (failing ? null : new Map(pids.map((p) => [p, START]))));
  const evidence = new ProcessEvidence({ lookUp, now: () => now, random: () => 1, retryBaseMs: 1000, retryMaxMs: 4000 });
  const first = await claudeSessionsVerified(evidence);
  assert.equal(first.live.size, 0);
  assert.deepEqual(first.unavailable.get("s1")?.pid, process.pid);
  assert.equal(first.unavailable.get("s1")?.retryAfterMs, 1000);
  assert.ok(claudeProcesses(evidence).has("s1"), "presence doesn't depend on the strict check");
  // Within the backoff nothing is looked up again; repeated failures back off further (doubling, capped).
  await claudeSessionsVerified(evidence);
  assert.equal(stats.calls, 1);
  now = 1000;
  assert.equal((await claudeSessionsVerified(evidence)).unavailable.get("s1")?.retryAfterMs, 2000);
  now = 3000;
  assert.equal((await claudeSessionsVerified(evidence)).unavailable.get("s1")?.retryAfterMs, 4000);
  now = 7000;
  assert.equal((await claudeSessionsVerified(evidence)).unavailable.get("s1")?.retryAfterMs, 4000, "capped");
  // Windows answers again: the session is running.
  failing = false;
  now = 11_000;
  const recovered = await claudeSessionsVerified(evidence);
  assert.ok(recovered.live.has("s1"));
  assert.equal(recovered.unavailable.size, 0);
});

test("process evidence: single flight, one lookup at a time, a bounded queue, expiry, and forgetting dead pids", async () => {
  const { lookUp, stats } = fakeLookUp((pids) => new Map(pids.map((p) => [p, p === 3 ? null : START])), 20);
  let now = 0;
  const dead = new Set<number>();
  const evidence = new ProcessEvidence({
    lookUp,
    isAlive: (pid) => !dead.has(pid),
    pruneEveryMs: 0,
    maxBatch: 2,
    maxPending: 3,
    maxEntries: 4,
    startTtlMs: 1000,
    noneTtlMs: 100,
    now: () => now,
  });
  // Six callers at once for the same pid share one lookup.
  const same = await Promise.all(Array.from({ length: 6 }, () => evidence.get([1])));
  assert.equal(stats.calls, 1);
  for (const m of same) assert.deepEqual(m.get(1), { kind: "start", start: START, path: null });
  // Many pids at once: batched, never more than one lookup running; past the queue's bound, "unavailable" at once.
  const many = await evidence.get([2, 3, 4, 5, 6]);
  assert.equal(stats.maxRunning, 1);
  assert.deepEqual(many.get(3), { kind: "none" });
  assert.equal(many.get(4)?.kind, "start");
  assert.equal(many.get(5)?.kind, "unavailable", "the queue holds 3: pids past it aren't queued");
  assert.equal(many.get(6)?.kind, "unavailable");
  assert.equal(evidence.peek(5), undefined, "and nothing was cached for them");
  assert.ok(stats.pids.every((b) => b.length <= 2));
  // Expiry: "none" is believed briefly, a start time longer; then each is checked again.
  const calls = stats.calls;
  now = 50;
  await evidence.get([1, 3]);
  assert.equal(stats.calls, calls, "both still fresh");
  now = 200;
  await evidence.get([3]);
  assert.equal(stats.calls, calls + 1, "'none' expired");
  assert.equal(evidence.peek(1, 40), undefined, "a strict read asks for a fresher start time");
  now = 1500;
  assert.equal(evidence.peek(1), undefined, "a start time expires too (a pid reused between checks)");
  // Dead pids are forgotten by the cache itself, and a dead pid is "none" without a lookup.
  now = 1550;
  await evidence.get([4]);
  assert.equal(evidence.peek(4)?.kind, "start");
  dead.add(4);
  assert.equal(evidence.peek(4), undefined);
  const before = stats.calls;
  assert.deepEqual((await evidence.get([4])).get(4), { kind: "none" });
  assert.equal(stats.calls, before);
  // A throwing lookup is a failure, not a crash.
  const broken = new ProcessEvidence({ lookUp: async () => Promise.reject(new Error("boom")), isAlive: () => true });
  assert.equal((await broken.get([7])).get(7)?.kind, "unavailable");
});

test("process evidence is shared: a Claude Code registry scan leaves other consumers' pids alone; the executable is kept", async () => {
  clearRegistry();
  register("a", { pid: process.pid, sessionId: "s1", procStart: START, status: "idle" });
  const other = 4242; // e.g. a Grok process another integration checks
  const { lookUp } = fakeLookUp((pids) => new Map(pids.map((p) => [p, { start: START, path: p === other ? "C:\\x\\grok.exe" : null }])));
  const evidence = new ProcessEvidence({ lookUp, isAlive: () => true });
  await evidence.get([other]);
  for (let i = 0; i < 3; i++) {
    claudeProcesses(evidence);
    await claudeSessionsVerified(evidence);
  }
  assert.deepEqual(evidence.peek(other), { kind: "start", start: START, path: "C:\\x\\grok.exe" });
});

const ticks = (ms: number) => String((BigInt(ms) + 11_644_473_600_000n) * 10_000n);
const settle = () => new Promise((r) => setImmediate(r));
/** A background resolver that answers at once (identity) and counts what it was asked. */
const countingCanon = () => {
  const asked: string[] = [];
  const resolve = async (p: string) => {
    asked.push(p);
    return p;
  };
  return { asked, canon: new BackgroundCanon(resolve) };
};

test("Grok presence drops a registry row whose pid is gone, newer than the session, or another program; never waits", async () => {
  const grokHome = join(home, "grok");
  mkdirSync(grokHome, { recursive: true });
  const opened = Date.parse("2026-12-10T12:00:00.000Z");
  writeFileSync(
    join(grokHome, "active_sessions.json"),
    JSON.stringify([
      { session_id: "open", pid: process.pid, opened_at: new Date(opened).toISOString() },
      { session_id: "no-time", pid: process.pid },
      { session_id: "dead", pid: 2 ** 22 + 12345, opened_at: new Date(opened).toISOString() },
    ]),
  );
  const present = async (answer: { start: string; path: string | null } | null, configured?: string) => {
    const evidence = new ProcessEvidence({ lookUp: async (pids) => new Map(pids.map((p) => [p, answer])) });
    const options = { configured: () => configured, canon: countingCanon().canon };
    const before = [...grokSessionsPresent(evidence, grokHome, options)].sort();
    await evidence.get([process.pid]);
    grokSessionsPresent(evidence, grokHome, options);
    await settle(); // background path resolution
    return { before, after: [...grokSessionsPresent(evidence, grokHome, options)].sort() };
  };
  // Before anything is known, every row with a living pid shows; the lookup runs in the background.
  const grok = await present({ start: ticks(opened - 5000), path: "C:\\Users\\x\\.grok\\bin\\grok.exe" });
  assert.deepEqual(grok.before, ["no-time", "open"]);
  assert.deepEqual(grok.after, ["no-time", "open"]);
  // Started within a second after opened_at (timestamp rounding): still shown.
  assert.deepEqual((await present({ start: ticks(opened + 500), path: "C:\\x\\GROK.EXE" })).after, ["no-time", "open"]);
  // The pid now belongs to a process started after the session opened: that row goes.
  assert.deepEqual((await present({ start: ticks(opened + 60_000), path: "C:\\x\\grok.exe" })).after, ["no-time"]);
  // Another program: both rows naming the pid go.
  assert.deepEqual((await present({ start: ticks(opened - 5000), path: "C:\\Windows\\notepad.exe" })).after, []);
  // Windows won't name the image: judged by the start time alone.
  assert.deepEqual((await present({ start: ticks(opened - 5000), path: null })).after, ["no-time", "open"]);
  // Windows won't say anything for this pid (another user's): not shown.
  assert.deepEqual((await present(null)).after, []);
  // A renamed image counts when it is the configured executable (AGENT_CONNECTOR_GROK_EXE), and only then.
  const image = { start: ticks(opened - 5000), path: "C:\\tools\\renamed-cli.exe" };
  assert.deepEqual((await present(image, "C:\\tools\\renamed-cli.exe")).after, ["no-time", "open"]);
  assert.deepEqual((await present(image, "C:\\tools\\other.exe")).after, []);
  assert.deepEqual((await present(image)).after, []);
});

test("Grok presence never searches PATH or resolves paths on the scan without a configured executable", async () => {
  const grokHome = join(home, "grok-default");
  mkdirSync(grokHome, { recursive: true });
  writeFileSync(
    join(grokHome, "active_sessions.json"),
    JSON.stringify([{ session_id: "s", pid: process.pid, opened_at: new Date(Date.parse("2026-12-10T12:00:00Z")).toISOString() }]),
  );
  const saved = process.env.AGENT_CONNECTOR_GROK_EXE;
  delete process.env.AGENT_CONNECTOR_GROK_EXE;
  try {
    const evidence = new ProcessEvidence({
      lookUp: async (pids) => new Map(pids.map((p) => [p, { start: ticks(Date.parse("2026-12-10T11:00:00Z")), path: "C:\\Windows\\notepad.exe" }])),
    });
    const { asked, canon } = countingCanon();
    grokSessionsPresent(evidence, grokHome, { canon }); // the default `configured`: the environment
    await evidence.get([process.pid]);
    for (let i = 0; i < 3; i++) {
      assert.deepEqual([...grokSessionsPresent(evidence, grokHome, { canon })], []);
      await settle();
    }
    assert.deepEqual(asked, [], "nothing resolved: only the name rule applies");
  } finally {
    if (saved !== undefined) process.env.AGENT_CONNECTOR_GROK_EXE = saved;
  }
});

test("Grok presence keeps a row found not to be Grok's hidden while its evidence is refreshed; new rows are judged afresh", async () => {
  const grokHome = join(home, "grok-expiry");
  mkdirSync(grokHome, { recursive: true });
  const opened = Date.parse("2026-12-10T12:00:00.000Z");
  const rows = (openedAt: number) =>
    writeFileSync(
      join(grokHome, "active_sessions.json"),
      JSON.stringify([{ session_id: "stale", pid: process.pid, opened_at: new Date(openedAt).toISOString() }]),
    );
  let clock = 1_000_000;
  let path: string | null = "C:\\Windows\\notepad.exe";
  const { lookUp, stats } = fakeLookUp((pids) => new Map(pids.map((p) => [p, { start: ticks(opened - 5000), path }])), 1);
  const evidence = new ProcessEvidence({ lookUp, now: () => clock });
  const options = { configured: () => undefined, canon: countingCanon().canon };
  const scan = () => [...grokSessionsPresent(evidence, grokHome, options)];
  const expire = () => {
    clock += 10 * 60_000 + 1;
  };
  rows(opened);
  assert.deepEqual(scan(), ["stale"], "unknown at first: shown");
  await evidence.get([process.pid]);
  assert.deepEqual(scan(), []);
  // The cached answer expires: the row stays hidden while the lookup runs again, and after it.
  expire();
  assert.deepEqual(scan(), []);
  await evidence.get([process.pid]);
  assert.deepEqual(scan(), []);
  assert.equal(stats.calls, 2, "the expired answer was looked up again");
  // The same process (same start), but this time Windows doesn't name the image: no evidence it changed, still hidden.
  path = null;
  expire();
  assert.deepEqual(scan(), []);
  await evidence.get([process.pid]);
  assert.deepEqual(scan(), []);
  // A changed row (a new opened_at) isn't held back by the old row's mismatch: while its evidence is being
  // refreshed it shows, as any new row does, and the fresh answer decides.
  path = "C:\\Windows\\notepad.exe";
  expire();
  rows(opened + 1);
  assert.deepEqual(scan(), ["stale"]);
  await evidence.get([process.pid]);
  assert.deepEqual(scan(), []);
  // Fresh evidence that the image is Grok's brings a hidden row back.
  path = "C:\\x\\grok.exe";
  expire();
  await evidence.get([process.pid]);
  assert.deepEqual(scan(), ["stale"]);
});

test("background canonical paths: resolved off the scan, kept while refreshed, relative spellings refused", async () => {
  let clock = 0;
  const asked: string[] = [];
  let answer = (p: string) => p.toUpperCase();
  const canon = new BackgroundCanon(
    async (p) => {
      asked.push(p);
      return answer(p);
    },
    1000,
    256,
    () => clock,
  );
  assert.equal(canon.get("C:\\a\\b.exe"), undefined, "not known until resolved");
  assert.equal(canon.get("C:\\a\\b.exe"), undefined);
  await settle();
  assert.equal(canon.get("C:\\a\\b.exe"), "C:\\A\\B.EXE");
  assert.deepEqual(asked, ["C:\\a\\b.exe"], "one resolution in flight at a time");
  clock += 1000;
  answer = () => {
    throw Error("offline");
  };
  assert.equal(canon.get("C:\\a\\b.exe"), "C:\\A\\B.EXE", "the old answer is kept while refreshing");
  await settle();
  assert.equal(canon.get("C:\\a\\b.exe"), null, "a path that no longer resolves");
  assert.equal(canon.get("relative.exe"), null);
  assert.equal(asked.length, 2, "relative spellings are never resolved");
});

test("start times match within a second, and only when Windows says one", () => {
  assert.equal(sameStart("134405417815847470", "134405417825847469"), true);
  assert.equal(sameStart("134405417815847470", "134405417835847470"), false);
  assert.equal(sameStart("134405417815847470", null), false);
  assert.equal(sameStart(undefined, null), true);
});

test("Windows reports this process's start time and executable", { skip: process.platform !== "win32" }, async () => {
  // PowerShell may start slowly on a busy machine; the time limit itself is tested below.
  const found = await lookUpStartTimesAsync([process.pid, 2 ** 31 - 2], 30_000);
  assert.match(found?.get(process.pid)?.start ?? "", /^\d{18}$/);
  assert.equal(found?.get(process.pid)?.path?.toLowerCase(), process.execPath.toLowerCase());
  assert.equal(found?.get(2 ** 31 - 2), null);
  // A lookup that can't finish in time fails as a whole (null), rather than answering "no such process".
  assert.equal(await lookUpStartTimesAsync([process.pid], 1), null);
});
