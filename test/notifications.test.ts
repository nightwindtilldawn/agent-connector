import { test } from "node:test";
import assert from "node:assert/strict";
import {
  sessionLabels,
  activityEvent,
  groupActivity,
  notifications,
  recordActivity,
  slots,
  type Activity,
  type Snapshot,
} from "../web/src/notification-model.ts";
import { quietAt, changeStripPrefs, STRIP_DEFAULTS, readStripPrefs } from "../web/src/stripPrefs.ts";
import { labels } from "../web/src/message-labels.ts";
import { cursorCacheLifetime, cursorQuota } from "../src/grok-usage.ts";
import { currentQuotas } from "../web/src/currentQuotas.ts";
import { dashboardReadings } from "../web/src/activity.ts";
import { ringOf, ringPercent, ringSummary, worstLevel, lastReading } from "../web/src/ring.ts";
import { sample } from "../experiments/notification-native/fixture.mjs";

test("both styles and the shortcut share one ordered, deduplicated model", () => {
  for (const n of [0, 1, 5, 7, 52]) {
    const data = sample(n) as unknown as Snapshot;
    const t = notifications(data, {}, STRIP_DEFAULTS);
    assert.deepEqual(notifications(data, {}, { ...STRIP_DEFAULTS, style: "hud" }), t);
    assert.equal(t.waiting.length, n);
    if (n) {
      assert.equal(t.waiting[0].key, "codex:sample-0");
      assert.equal(t.waiting[0].cards, 2);
    }
    assert.equal(t.readings[0].state?.kind, "limit");
    assert.deepEqual(notifications({ ...data, quotas: null }, {}, STRIP_DEFAULTS).readings, []);
  }
  assert.deepEqual(slots(["c", "b"], ["a", "b"]), ["a", "b", "c"]);
  assert.deepEqual(slots(["c", "b"], null), ["c", "b"]);
});

test("Cursor shows the verified weekly window on both docks and toolbar until expiry, never a CLI or Bot percentage", () => {
  for (const usedPercent of [0, 17.5, 100]) {
    const reading = cursorQuota({ observedAt: 100, validUntil: 150, resetAt: 200, usedPercent }, 100);
    const bot = { agent: "grok-bot", windows: [{ ...reading.windows[0], usedPercent: 42 }], observedAt: 90, source: "other" };
    const input = [bot, { ...bot, agent: "grok" }, reading];
    for (const [now, failed, expected] of [
      [99, false, "—"],
      [100, false, ringPercent(ringOf(reading))],
      [149, true, "—"],
      [150, false, "—"],
    ] as const) {
      const quotas = currentQuotas(input, failed, now);
      const { main, other } = dashboardReadings(quotas, []);
      assert.equal(other.length, 2);
      assert.equal(main.length, 1);
      assert.equal(main[0].agent, "grok-acp");
      assert.equal(ringPercent(ringOf(main[0])), expected);
      for (const style of ["hud", "traditional"] as const) {
        const { readings } = notifications({ quotas, sessions: [], requests: [] }, {}, { ...STRIP_DEFAULTS, style });
        assert.equal(readings.length, 1);
        assert.equal(ringPercent(readings[0].state!), expected);
        assert.equal(readings[0].q.windows[0]?.resetAt, now === 100 ? 200 : undefined);
      }
    }
  }
});

test("a page on a pre-368 engine retires Cursor percentages and warnings at 15 minutes", () => {
  const observedAt = Date.UTC(2026, 11, 31, 16);
  const cutoff = observedAt + 15 * 60_000;
  const validUntil = observedAt + 86_400_000;
  for (const usedPercent of [0, 99]) {
    // The old engine supplied a hard expiry but no freshUntil or staleNotice.
    const legacy = {
      agent: "grok-acp",
      observedAt,
      validUntil,
      source: "Grok Bot cache",
      windows: [{ id: "weekly", name: "Shared weekly", short: "Week", usedPercent, resetAt: validUntil, windowSeconds: 604800 }],
    };
    const [live] = currentQuotas([legacy], false, cutoff - 1);
    assert.equal(live.freshUntil, cutoff);
    assert.equal(ringPercent(ringOf(live)), usedPercent === 0 ? "100%" : "1%");
    for (const now of [cutoff, observedAt + 20 * 60_000]) {
      const rows = currentQuotas([legacy], false, now);
      assert.equal(ringPercent(ringOf(rows[0])), "—");
      assert.equal(worstLevel(rows), "low");
      assert.equal(rows[0].observedAt, observedAt);
      assert.equal(rows[0].lastUsedPercent, usedPercent);
      assert.equal(rows[0].freshUntil, cutoff);
      assert.match(rows[0].notice!, /Grok Bot/);
      for (const style of ["hud", "traditional"] as const) {
        const model = notifications({ quotas: rows, sessions: [], requests: [] }, {}, { ...STRIP_DEFAULTS, style });
        assert.equal(ringPercent(model.readings[0].state!), "—");
      }
    }
    assert.deepEqual(currentQuotas([legacy], false, validUntil), []);
    assert.deepEqual(currentQuotas([legacy], true, observedAt), []);
    assert.deepEqual(currentQuotas([{ ...legacy, validUntil: cutoff - 1 }], false, cutoff - 1), []);
    assert.deepEqual(currentQuotas([{ ...legacy, observedAt: null }], false, cutoff), []);
    const reset = { ...legacy, windows: [{ ...legacy.windows[0], resetAt: cutoff - 1 }] };
    assert.equal(currentQuotas([reset], false, cutoff - 1)[0].lastUsedPercent, usedPercent);
    assert.equal(currentQuotas([{ ...legacy, freshUntil: cutoff + 1 }], false, cutoff)[0].lastUsedPercent, usedPercent);
    assert.equal(currentQuotas([{ ...legacy, freshUntil: cutoff - 1 }], false, cutoff - 1)[0].lastUsedPercent, usedPercent);
    assert.equal(currentQuotas([{ ...legacy, agent: "other" }], false, cutoff)[0].windows.length, 1);
    assert.equal(legacy.windows.length, 1);
  }
});

test("old shared readings disappear from the rings even while idle, and a new account reading restores them", () => {
  const observedAt = 1_800_000_000_000;
  const validUntil = observedAt + 86_400_000;
  const source = { observedAt, validUntil, resetAt: validUntil + 1, usedPercent: 0 };
  const initial = cursorQuota(source, observedAt);
  const cutoff = observedAt + cursorCacheLifetime;
  assert.equal(initial.freshUntil, cutoff);
  const active = currentQuotas([initial], false, cutoff - 1);
  assert.equal(ringPercent(ringOf(active[0])), "100%");
  for (const now of [cutoff, observedAt + 12 * 3600_000]) {
    const quotas = currentQuotas([initial], false, now);
    assert.equal(quotas[0].observedAt, observedAt);
    assert.equal(quotas[0].lastUsedPercent, 0);
    assert.match(lastReading(quotas[0])!.label, /Stale · 0% used/);
    assert.deepEqual(quotas[0].windows, []);
    assert.equal(ringPercent(ringOf(dashboardReadings(quotas, []).main[0])), "—");
    for (const style of ["hud", "traditional"] as const) {
      const { readings } = notifications({ quotas, sessions: [], requests: [] }, {}, { ...STRIP_DEFAULTS, style });
      assert.equal(ringPercent(readings[0].state!), "—");
    }
    assert.deepEqual(currentQuotas([initial], true, now), []);
    const updated = cursorQuota({ ...source, observedAt: now, usedPercent: 1 }, now);
    assert.equal(ringPercent(ringOf(currentQuotas([updated], false, now)[0])), "99%");
  }
  assert.deepEqual(currentQuotas([initial], false, validUntil), []);
  assert.equal(initial.windows[0].usedPercent, 0);
});

test("expired usage keeps its timestamp without filling any meter or triggering a limit warning", () => {
  const observedAt = Date.UTC(2026, 11, 31, 16);
  const validUntil = observedAt + 60_000;
  const historyUntil = observedAt + 3 * 86400000;
  const now = observedAt + 27 * 3600000;
  for (const usedPercent of [0, 1, 99, 100]) {
    const source = { observedAt, validUntil, historyUntil, resetAt: validUntil, usedPercent };
    const stale = cursorQuota(source, now);
    const idle = currentQuotas([cursorQuota(source, observedAt)], false, now);
    assert.deepEqual(idle, [stale]);
    assert.equal(stale.windows.length, 0);
    assert.equal(ringPercent(ringOf(stale)), "—");
    assert.equal(worstLevel([stale]), "low");
    assert.equal(lastReading(stale)!.label, "Stale · " + usedPercent + "% used");
    assert.match(lastReading(stale)!.date, /2026/);
    assert.doesNotMatch(ringSummary(stale).lines.join(" "), /remaining|left|Resets/);
    assert.deepEqual(currentQuotas([stale], false, historyUntil), []);
    assert.deepEqual(currentQuotas([stale], true, now), []);
  }
});

test("stream evidence is bounded, scoped to sessions and never promotes handoff or pickup to delivery", () => {
  const base = {
    schema: "message-event/1",
    messageId: "m",
    at: 1,
    from: { agent: "a", sessionId: "one" },
    to: { agent: "a", sessionId: "two" },
    type: "accepted",
    reason: "private",
    text: "secret",
  };
  function event(extra: Record<string, unknown> = {}) {
    return activityEvent(JSON.stringify({ ...base, ...extra }), 100);
  }
  for (const change of [
    { type: "sending" },
    { schema: "policy-event/1" },
    { to: base.from },
    { from: { kind: "user" } },
    { type: "constructor" },
    { at: null },
  ])
    assert.equal(event(change), null);
  assert.equal(activityEvent("{", 0), null);
  const accepted = event()!;
  assert.deepEqual(accepted, { from: "a:one", to: "a:two", state: "accepted", id: "m", at: 1, received: 100 });
  assert.equal(labels.observed, "Delivered");
  assert.equal(labels.retrieved, "Picked up");
  let latest = recordActivity([accepted], event({ type: "observed", at: 3 })!);
  assert.equal(recordActivity(latest, event({ type: "queued", at: 2 })!), latest);
  assert.equal(recordActivity(latest, event({ type: "failed", to: { agent: "b", sessionId: "three" }, at: 4 })!), latest);
  for (let i = 0; i < 100; i++) latest = recordActivity(latest, event({ messageId: "queued-" + i, type: "queued" })!);
  assert.equal(latest.length, 64);
  assert.equal(groupActivity(latest)[0].count, 64);
  const failed: Activity = { ...accepted, id: "f", received: 60100, state: "failed" };
  assert.deepEqual(recordActivity(latest, failed), [failed]);
});

test("legacy choices survive style changes, bad geometry is ignored and quiet time wraps midnight", () => {
  const previous = readStripPrefs(
    JSON.stringify({ manual: "collapsed", showWhen: "always", showLimits: false, opacity: 2, quietStart: "99:35", orientation: "around" }),
  );
  assert.deepEqual(previous, { ...STRIP_DEFAULTS, manual: "collapsed", showWhen: "always", showLimits: false });
  const next = changeStripPrefs(previous, { style: "hud", minimized: true, quiet: true });
  assert.equal(changeStripPrefs(next, { style: "traditional" }).manual, "collapsed");
  assert.deepEqual(readStripPrefs(JSON.stringify(next)), next);
  for (const h of [21, 22, 0, 6, 7, 8]) assert.equal(quietAt(next, new Date(2025, 0, 1, h)), h >= 22 || h < 7);
  assert.equal(quietAt({ ...next, quietStart: "06:00" }, new Date(2025, 0, 1, 6)), true);
});

test("filtered HUD and strip rows use the same anonymous names as message routes even with priority reversed", () => {
  const data = sample(2) as unknown as Snapshot;
  data.sessions[1].title = data.sessions[0].title;
  for (const r of data.requests) r.kind = r.sessionId === "sample-0" ? "plan" : "permission";
  const m = notifications(data, {}, STRIP_DEFAULTS);
  assert.equal(m.waiting[0].key, "codex:sample-1");
  const names = sessionLabels(m, [], true);
  assert.equal(names.get("codex:sample-1"), "Codex · Session (2)");
  assert.equal(names.get("codex:sample-0"), "Codex · Session (1)");
  assert.match(sessionLabels(m, [], false).get(m.waiting[0].key)!, /\(2\)$/);
});
