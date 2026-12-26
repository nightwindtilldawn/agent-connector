// Antigravity's plan usage, as the sidecar saves it (quota.json) and the engine shows it.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityQuota, antigravityWindows } from "../src/agents/antigravity-quota.ts";

const root = mkdtempSync(join(tmpdir(), "ac-antigravity-quota-"));
after(() => rmSync(root, { recursive: true, force: true }));

// The shape Antigravity 2.36 answered with (RetrieveUserQuotaSummary), as the sidecar keeps it.
const weekly = {
  name: "Gemini Models",
  buckets: [{ id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.9374584, resetTime: "2026-12-08T04:18:17Z" }],
};

test("each limit is a window: what's used, its reset, named with its group only when there are several", () => {
  assert.deepEqual(antigravityWindows({ groups: [weekly] }), [
    {
      id: "Gemini Models:gemini-weekly",
      name: "Weekly limit",
      short: "Week",
      usedPercent: (1 - 0.9374584) * 100,
      resetAt: Date.parse("2026-12-08T04:18:17Z"),
      windowSeconds: 604_800,
    },
  ]);
  const two = antigravityWindows({ groups: [weekly, { name: "Other Models", buckets: [{ id: "o", window: "daily", remainingFraction: 0 }] }] });
  assert.deepEqual(
    two.map((w) => [w.name, w.short, w.usedPercent, w.resetAt]),
    [
      ["Gemini Models · Weekly limit", "Week", (1 - 0.9374584) * 100, Date.parse("2026-12-08T04:18:17Z")],
      ["Other Models · Daily limit", "Day", 100, null],
    ],
  );
  // A window not known here keeps its own name, or is just a limit; its length isn't guessed.
  assert.deepEqual(
    antigravityWindows({
      groups: [
        {
          buckets: [
            { id: "f", name: "Fortnightly Limit Remaining", window: "fortnightly", remainingFraction: 0.5 },
            { id: "g", window: "lunar", remainingFraction: 1 },
            { remainingFraction: 1 },
          ],
        },
      ],
    }).map((w) => [w.id, w.name, w.short, w.usedPercent, w.windowSeconds]),
    [
      ["models:f", "Fortnightly limit", "Limit", 50, null],
      ["models:g", "Limit", "Limit", 0, null],
      ["models:2", "Limit", "Limit", 0, null],
    ],
  );
  // A bucket without a share is left out; nothing at all is no windows.
  assert.deepEqual(antigravityWindows({ groups: [{ buckets: [{ id: "x" }] }] }), []);
  assert.deepEqual(antigravityWindows({}), []);
});

test("the reading: nothing when the sidecar isn't installed, a hint before its first reading, older numbers said so", async () => {
  const dir = join(root, "channel");
  const read = () => antigravityQuota(dir).read();
  assert.equal(await read(), null); // no sidecar: show nothing
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "sidecar.json"), JSON.stringify({ at: Date.now() }));
  assert.match((await read())!.error!, /hasn't reported/);

  const now = Date.now();
  writeFileSync(join(dir, "quota.json"), JSON.stringify({ at: now, plan: "Pro", groups: [weekly] }));
  const fresh = (await read())!;
  assert.equal(fresh.error, undefined);
  assert.deepEqual(fresh.account, { plan: "Pro" });
  assert.equal(fresh.observedAt, now);
  assert.equal(Math.round(fresh.windows[0].usedPercent * 10) / 10, 6.3);

  writeFileSync(join(dir, "quota.json"), JSON.stringify({ at: now - 60 * 60_000, plan: "Pro", groups: [weekly] }));
  assert.match((await read())!.error!, /older numbers/);

  writeFileSync(join(dir, "quota.json"), JSON.stringify({ at: now, plan: "Pro", groups: [weekly], error: "HTTP 503", errorAt: now }));
  const failed = (await read())!;
  assert.equal(failed.windows.length, 1); // the last numbers stay
  assert.match(failed.error!, /HTTP 503.*last numbers/);

  writeFileSync(join(dir, "quota.json"), JSON.stringify({ at: now, plan: "Pro", groups: [] }));
  assert.match((await read())!.notice!, /no plan limits/);
});
