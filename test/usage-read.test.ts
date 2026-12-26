import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { watchUsage, type UsageRead } from "../web/src/usageRead.ts";
import {
  ComparisonError,
  dateSpan,
  dayStart,
  periodName,
  periodsBetween,
  periodsFor,
  readStatistics,
  selectedBucket,
  type Stats,
  type StatsSnapshot,
} from "../web/src/statsModel.ts";

process.env.TZ = "America/New_York";
const now = new Date(2026, 11, 26, 9, 30).getTime();
const custom = { first: now, last: now };
const stats = (edges: number[]): Stats => ({ edges, rows: [], sessions: {}, firstAt: {} });

test("refreshes publish one complete pair or retain the same dated pair through failure, retry and recovery", async () => {
  const changes = new EventTarget();
  const calls: Array<{ edges: number[]; answer: PromiseWithResolvers<Stats>; signal: AbortSignal }> = [];
  const read = (edges: number[], signal: AbortSignal) => {
    const answer = Promise.withResolvers<Stats>();
    calls.push({ edges, answer, signal });
    return answer.promise;
  };
  const states: UsageRead<StatsSnapshot>[] = [];
  const last = () => states.at(-1)!;
  const watcher = watchUsage(
    changes,
    (signal) => readStatistics("7d", custom, read, signal, now),
    (s) => states.push(s),
  );
  const success = (i: number) => calls[i].answer.resolve(stats(calls[i].edges));
  assert.ok(last().loading && !last().value);
  assert.equal(calls.length, 2);
  success(0);
  await setImmediate();
  assert.equal(last().value, null);
  success(1);
  await setImmediate();
  const good = last();
  assert.ok(good.updatedAt && good.value && !good.loading && !good.failure);
  assert.equal(good.activity, null);
  changes.dispatchEvent(new Event("change"));
  calls[3].answer.reject(new TypeError("comparison unavailable"));
  for (let i = 0; i < 4; i++) changes.dispatchEvent(new Event("change"));
  await setImmediate();
  assert.equal(calls.length, 4, "even a rejected comparison waits for its sibling before the queued read");
  success(2);
  await setImmediate();
  assert.equal(calls.length, 6, "engine burst coalesced");
  assert.ok(last().failure?.cause instanceof ComparisonError);
  assert.equal(last().value, good.value);
  assert.equal(last().updatedAt, good.updatedAt);
  calls[4].answer.reject(new TypeError("offline"));
  success(5);
  await setImmediate();
  assert.ok(last().failure && !last().loading);
  assert.equal(last().value, good.value);
  watcher.request();
  watcher.request();
  assert.equal(calls.length, 8, "one retry reads one pair");
  assert.equal(last().activity, "reading");
  success(6);
  success(7);
  await setImmediate();
  assert.equal(last().failure, null);
  assert.equal(last().activity, "updated");
  assert.notEqual(last().value, good.value);
  watcher.stop();
});

test("leaving a range aborts both requests and ignores late success and failure even with a queued change", async () => {
  const changes = new EventTarget();
  const states: UsageRead<StatsSnapshot>[] = [];
  const pending: Array<{ signal: AbortSignal; answer: PromiseWithResolvers<Stats> }> = [];
  const first = watchUsage(
    changes,
    (signal) =>
      readStatistics(
        "90d",
        custom,
        async (edges, s) => {
          const answer = Promise.withResolvers<Stats>();
          pending.push({ signal: s, answer });
          return answer.promise.then(() => stats(edges));
        },
        signal,
        now,
      ),
    (s) => states.push(s),
  );
  changes.dispatchEvent(new Event("change"));
  first.stop();
  assert.equal(pending.length, 2);
  assert.ok(pending.every((r) => r.signal.aborted));
  const second = watchUsage(
    changes,
    (signal) => readStatistics("7d", custom, async (edges) => stats(edges), signal, now),
    (s) => states.push(s),
  );
  await setImmediate();
  assert.deepEqual(states.at(-1)?.value?.stats.edges, periodsFor("7d", now).edges);
  const count = states.length;
  pending[0].answer.resolve(stats([]));
  pending[1].answer.reject(new TypeError("late previous range"));
  await setImmediate();
  assert.equal(states.length, count);
  assert.equal(pending.length, 2);
  second.stop();
});

test("a missing or wrong-range comparison cannot become a trend", async () => {
  const signal = new AbortController().signal;
  await assert.rejects(
    readStatistics("7d", custom, async (edges) => stats(edges.length === 2 ? [1, 2] : edges), signal, now),
    ComparisonError,
  );
  await assert.rejects(
    readStatistics("7d", custom, async (edges) => stats(edges.length === 2 ? edges : [1, 2]), signal, now),
    /mismatched/,
  );
});

test("scoped retries and explicit provider refresh stay separate from engine events and statistics", async () => {
  const changes = new EventTarget();
  let statsReads = 0;
  const other = watchUsage(
    changes,
    async () => ++statsReads,
    () => {},
  );
  const calls: Array<{ refresh: boolean; answer: PromiseWithResolvers<number[]> }> = [];
  const states: UsageRead<number[]>[] = [];
  const limits = watchUsage(
    changes,
    (_signal, refresh) => {
      const answer = Promise.withResolvers<number[]>();
      calls.push({ refresh, answer });
      return answer.promise;
    },
    (s) => states.push(s),
  );
  calls[0].answer.reject(new TypeError("offline"));
  await setImmediate();
  const first = states.at(-1)!;
  assert.ok(!first.loading && first.failure && first.value === null);
  limits.request(first.failure.refresh);
  calls[1].answer.resolve([]);
  await setImmediate();
  assert.equal(statsReads, 1, "quota retry did not reread statistics");
  assert.deepEqual(states.at(-1)?.value, [], "a successful empty result is different from a first failure");
  limits.request(true);
  changes.dispatchEvent(new Event("change"));
  calls[2].answer.resolve([0]);
  await setImmediate();
  assert.deepEqual(
    calls.map((c) => c.refresh),
    [false, false, true, false],
    "an engine event never refreshes providers",
  );
  calls[3].answer.reject(new TypeError("disconnected"));
  await setImmediate();
  assert.deepEqual(states.at(-1)?.value, [0]);
  assert.ok(states.at(-1)?.failure);
  changes.dispatchEvent(new Event("change"));
  calls[4].answer.resolve([42]);
  await setImmediate();
  assert.deepEqual(states.at(-1)?.value, [42]);
  assert.equal(states.at(-1)?.failure, null);
  limits.stop();
  other.stop();
});

test("a refresh pressed during a background read waits, then runs once with the original intent", async () => {
  const changes = new EventTarget();
  const calls: Array<{ refresh: boolean; answer: PromiseWithResolvers<number> }> = [];
  const states: UsageRead<number>[] = [];
  const watcher = watchUsage(
    changes,
    (_signal, refresh) => {
      const answer = Promise.withResolvers<number>();
      calls.push({ refresh, answer });
      return answer.promise;
    },
    (state) => states.push(state),
  );
  calls[0].answer.resolve(1);
  await setImmediate();
  changes.dispatchEvent(new Event("change"));
  assert.equal(states.at(-1)?.loading, false, "a poll shouldn't disable the action or flash a spinner");
  watcher.request(true);
  watcher.request(true);
  assert.equal(calls.length, 2);
  calls[1].answer.resolve(2);
  await setImmediate();
  assert.deepEqual(
    calls.map((c) => c.refresh),
    [false, false, true],
  );
  assert.equal(states.at(-1)?.activity, "reading");
  calls[2].answer.reject(new TypeError("provider refresh failed"));
  await setImmediate();
  assert.equal(states.at(-1)?.failure?.refresh, true);
  assert.equal(states.at(-1)?.value, 2);
  watcher.stop();
});

test("selection follows the date through a rolling week and distinguishes repeated hours and years", () => {
  const { edges } = periodsFor("7d", now);
  const tomorrow = periodsFor("7d", dayStart(now, 1)).edges;
  assert.equal(selectedBucket(tomorrow, edges[2]), 1);
  assert.equal(selectedBucket(tomorrow, edges[0]), null);
  assert.equal(selectedBucket(edges, edges.at(-1)!), null);
  const fall = new Date(2025, 10, 2).getTime();
  const hours = periodsBetween(fall, fall, now).edges;
  assert.equal(hours.length, 26);
  const names = hours.slice(0, -1).map((start, i) => periodName(start, hours[i + 1], "hour", true));
  assert.equal(new Set(names).size, 25);
  assert.match(names[1], /2025/);
  assert.match(periodName(new Date(2025, 11, 29).getTime(), new Date(2026, 0, 4).getTime(), "week", true), /2025.*2026/);
  assert.equal(dateSpan(fall, fall + 3600000), dateSpan(fall, dayStart(fall, 1)));
});
