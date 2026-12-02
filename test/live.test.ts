import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const home = mkdtempSync(join(tmpdir(), "ac-live-"));
process.env.CLAUDE_CONFIG_DIR = home;
const { claudeProcesses, claudeSessionsVerified, lookUpStartTimes, lookUpStartTimesAsync, ProcessEvidence, sameStart } = await import("../src/live.ts");

const register = (name: string, v: object) => {
  mkdirSync(join(home, "sessions"), { recursive: true });
  writeFileSync(join(home, "sessions", `${name}.json`), JSON.stringify(v));
};
const clearRegistry = () => rmSync(join(home, "sessions"), { recursive: true, force: true });

/** A lookup that answers what `answer` says, counting calls and the most running at once. */
function fakeLookUp(answer: (pids: number[]) => Map<number, string | null> | null, delayMs = 5) {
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
  const evidence = new ProcessEvidence({ lookUp, maxBatch: 2, maxPending: 3, maxEntries: 4, startTtlMs: 1000, noneTtlMs: 100, now: () => now });
  // Six callers at once for the same pid share one lookup.
  const same = await Promise.all(Array.from({ length: 6 }, () => evidence.get([1])));
  assert.equal(stats.calls, 1);
  for (const m of same) assert.deepEqual(m.get(1), { kind: "start", start: START });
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
  now = 1500;
  assert.equal(evidence.peek(1), undefined, "a start time expires too (a pid reused between checks)");
  // Bounded storage, and dead pids forgotten.
  assert.ok(evidence.peek(2) === undefined || evidence.peek(2)?.kind === "start");
  evidence.forgetExcept(new Set([3]));
  assert.equal(evidence.peek(4), undefined);
  // A throwing lookup is a failure, not a crash.
  const broken = new ProcessEvidence({ lookUp: async () => Promise.reject(new Error("boom")) });
  assert.equal((await broken.get([7])).get(7)?.kind, "unavailable");
});

test("start times match within a second, and only when Windows says one", () => {
  assert.equal(sameStart("134405417815847470", "134405417825847469"), true);
  assert.equal(sameStart("134405417815847470", "134405417835847470"), false);
  assert.equal(sameStart("134405417815847470", null), false);
  assert.equal(sameStart(undefined, null), true);
});

test("Windows reports this process's start time", { skip: process.platform !== "win32" }, async () => {
  const times = lookUpStartTimes([process.pid, 2 ** 31 - 2]);
  assert.match(times.get(process.pid) ?? "", /^\d{18}$/);
  assert.equal(times.get(2 ** 31 - 2), null);
  const async = await lookUpStartTimesAsync([process.pid, 2 ** 31 - 2]);
  assert.equal(async?.get(process.pid), times.get(process.pid));
  assert.equal(async?.get(2 ** 31 - 2), null);
  // A lookup that can't finish in time fails as a whole (null), rather than answering "no such process".
  assert.equal(await lookUpStartTimesAsync([process.pid], 1), null);
});
