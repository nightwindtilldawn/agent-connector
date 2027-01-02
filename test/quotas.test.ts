// Plan limits: reading Claude's and Codex's windows, the stand-ins used when
// an engine fails, and keeping the last numbers across a failed read. The
// engines are fake scripts that answer as the real ones do; the real
// ~/.claude.json and ~/.codex are never touched.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "agent-connector-quota-"));
after(() => rmSync(root, { recursive: true, force: true }));
process.env.CLAUDE_CONFIG_DIR = join(root, "claude");
process.env.CODEX_HOME = join(root, "codex");
process.env.AGENT_CONNECTOR_DATA = join(root, "data");
mkdirSync(join(root, "claude"), { recursive: true });

const { claudeWindows, claudePlan, claudeRecord, claudeQuota, claudeJsonPath } = await import("../src/agents/claude-quota.ts");
const { codexAccountSignal, codexWindows, codexFromAppServer, codexFromSessions, codexQuota } = await import("../src/agents/codex-quota.ts");
const { Quotas } = await import("../src/quotas.ts");

const RATE_LIMITS = {
  five_hour: { utilization: 5, resets_at: "2026-11-29T02:40:00.876250+00:00" },
  seven_day: { utilization: 1, resets_at: "2026-12-05T09:00:00+00:00" },
  seven_day_opus: null,
  seven_day_sonnet: { utilization: 12.5, resets_at: "2026-12-05T09:00:00+00:00" },
  limits: [{ kind: "weekly_scoped", scope: { model: { display_name: "Claude Fable 5" } }, percent: 40, resets_at: "2026-12-05T09:00:00+00:00" }],
};

/** A fake program: `node <script>`. */
function fake(name: string, source: string): string[] {
  const path = join(root, `${name}.mjs`);
  writeFileSync(path, source);
  return [process.execPath, path];
}

const fakeClaude = (payload: unknown) =>
  fake(
    "claude-" + Math.random().toString(36).slice(2),
    `import { createInterface } from "node:readline";
     createInterface({ input: process.stdin }).on("line", (line) => {
       const m = JSON.parse(line);
       if (m.request?.subtype !== "get_usage") return;
       console.log(JSON.stringify({ type: "system", subtype: "init" }));
       console.log(JSON.stringify({type:"control_response",response:{request_id:"different",subtype:"error"}}));
       console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: ${JSON.stringify(payload)} } }));
     });`,
  );

test("Claude's windows: session, week, then each family's week", () => {
  const w = claudeWindows(RATE_LIMITS)!;
  assert.equal(w[0].name, "5-hour limit");
  assert.deepEqual(
    w.map((x) => [x.id, x.short, x.usedPercent]),
    [
      ["session", "5h", 5],
      ["weekly", "Week", 1],
      ["weekly-claude fable 5", "Claude Fable 5", 40],
      ["weekly-sonnet", "Sonnet", 12.5],
    ],
  );
  assert.equal(w[0].resetAt, Date.parse("2026-11-29T02:40:00.876Z"));
  assert.equal(claudeWindows({ seven_day_opus: { utilization: 3 } })?.[0].usedPercent, 3);
});

test("a weekly limit of a Claude family this code doesn't know is shown by the name Claude gives, or by its id", () => {
  const scoped = (model: unknown) =>
    claudeWindows({ five_hour: RATE_LIMITS.five_hour, seven_day: RATE_LIMITS.seven_day, limits: [{ kind: "weekly_scoped", scope: { model }, percent: 40 }] })!
      .slice(2)
      .map((w) => [w.id, w.name, w.usedPercent]);
  assert.deepEqual(scoped({ display_name: "Claude Nova 6", id: "claude-nova-6" }), [["weekly-claude-nova-6", "Weekly · Claude Nova 6", 40]]);
  assert.deepEqual(scoped({ id: "claude-nova-6" }), [["weekly-claude-nova-6", "Weekly · claude-nova-6", 40]]);
  // An ID alone must retain the model version.
  assert.deepEqual(scoped({ id: "claude-opus-9-1-20280101" }), [["weekly-claude-opus-9-1-20280101", "Weekly · claude-opus-9-1-20280101", 40]]);
  // An id that repeats another's words is shown beside it, never in its place.
  const shared = [
    { kind: "weekly_scoped", scope: { model: { id: "nova" } }, percent: 1 },
    { kind: "weekly_scoped", scope: { model: { display_name: "Nova" } }, percent: 100 },
  ];
  for (const limits of [shared, shared.toReversed()])
    assert.deepEqual(
      claudeWindows({ seven_day: RATE_LIMITS.seven_day, limits })!
        .slice(1)
        .map((w) => [w.id, w.name, w.usedPercent]),
      [
        ["weekly-nova", "Weekly · nova", 1],
        ["weekly-nova (2)", "Weekly · Nova · nova (2)", 100],
      ],
    );
  // Neither name nor id: there is nothing to call it.
  for (const model of [{}, { id: "" }, null, undefined]) assert.deepEqual(scoped(model), []);
  assert.deepEqual(scoped({ display_name: "  ", id: "claude-fable-6" }), [["weekly-claude-fable-6", "Weekly · claude-fable-6", 40]]);
  // Show a named period without assuming its scope is a model.
  const keyed = claudeWindows({ seven_day: RATE_LIMITS.seven_day, seven_day_nova: { utilization: 40 } })!;
  assert.deepEqual(
    keyed.map((w) => w.id),
    ["weekly", "weekly-nova"],
  );
});

test("Claude's plan comes from the profile, with Max tiers", () => {
  const max = (userRateLimitTier?: string) => claudePlan({ organizationType: "claude_max", userRateLimitTier });
  assert.equal(max("default_claude_max_5x"), "Max 5x");
  assert.equal(max("default_claude_max_40x"), "Max 40x"); // a tier added later
  assert.equal(max("max_20x_trial"), "Max 20x");
  assert.equal(max("default_claude_max"), "Max");
  assert.equal(max(), "Max");
  assert.equal(claudePlan({ organizationType: "claude_pro", userRateLimitTier: "default_claude_max_5x" }), "Pro");
  assert.equal(claudePlan({ organizationType: "claude_pro" }), "Pro");
  assert.equal(claudePlan({ organizationType: "claude_max", userRateLimitTier: "default_claude_max_20x" }), "Max 20x");
  assert.equal(claudePlan({}, "team"), "Team");
  assert.equal(claudePlan({}), undefined);
});

test("Claude Code's own record counts only for the signed-in account", () => {
  const now = Date.now();
  const json = (accountUuid: string, fetchedAtMs = now - 5000) => ({
    oauthAccount: { accountUuid: "me" },
    cachedUsageUtilization: { accountUuid, fetchedAtMs, utilization: RATE_LIMITS },
  });
  assert.equal(claudeRecord(json("me"))!.windows.length, 4);
  assert.equal(claudeRecord(json("someone-else")), null);
  assert.equal(claudeRecord(json("me", now + 60_000)), null); // from the future
  assert.equal(claudeRecord(json("me", now - 31 * 86_400_000)), null);
});

test("the Claude engine is asked when the record is old, and its answer read", async () => {
  writeFileSync(claudeJsonPath(), JSON.stringify({ oauthAccount: { accountUuid: "me", emailAddress: "me@example.com", organizationType: "claude_pro" } }));
  const r = (await claudeQuota(
    fakeClaude({ subscription_type: "pro", rate_limits_available: true, rate_limits: { ...RATE_LIMITS, extra_usage: { is_enabled: false } } }),
  ).read())!;
  assert.equal(r.source, "Claude Code engine");
  assert.equal(r.accountSignal, "extraOff");
  for (const [enabled, expected] of [
    [true, "extraOn"],
    ["false", undefined],
    [undefined, undefined],
  ]) {
    const reading = await claudeQuota(
      fakeClaude({ rate_limits_available: true, rate_limits: { ...RATE_LIMITS, extra_usage: { is_enabled: enabled } } }),
    ).read();
    assert.equal(reading?.accountSignal, expected);
  }
  assert.equal(r.error, undefined);
  assert.deepEqual(r.account, { label: "me@example.com", plan: "Pro" });
  assert.equal(r.windows[0].usedPercent, 5);
});

test("an API-key login has no plan limits", async () => {
  const r = (await claudeQuota(fakeClaude({ rate_limits_available: false })).read())!;
  assert.equal(r.windows.length, 0);
  assert.match(r.notice!, /No plan limits/);
});

test("an API key in the engine's environment doesn't hide the claude.ai login", async () => {
  const keyAware = fake(
    "claude-key",
    `import { createInterface } from "node:readline";
     createInterface({ input: process.stdin }).on("line", (line) => {
       const m = JSON.parse(line);
       const key = !!process.env.ANTHROPIC_API_KEY;
       console.log(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: m.request_id,
         response: key ? { rate_limits_available: false } : { rate_limits_available: true, rate_limits: ${JSON.stringify(RATE_LIMITS)} } } }));
     });`,
  );
  writeFileSync(claudeJsonPath(), JSON.stringify({ oauthAccount: { accountUuid: "me" } }));
  process.env.ANTHROPIC_API_KEY = "sk-test";
  try {
    const r = (await claudeQuota(keyAware).read())!;
    assert.equal(r.notice, undefined);
    assert.equal(r.windows[0].usedPercent, 5);
  } finally {
    delete process.env.ANTHROPIC_API_KEY;
  }
});

test("a fresh record is used without starting the engine; a failed engine falls back to an old one", async () => {
  const now = Date.now();
  const write = (age: number) =>
    writeFileSync(
      claudeJsonPath(),
      JSON.stringify({ oauthAccount: { accountUuid: "me" }, cachedUsageUtilization: { accountUuid: "me", fetchedAtMs: now - age, utilization: RATE_LIMITS } }),
    );
  const broken = fake("claude-broken", `process.stderr.write("boom"); process.exit(3);`);

  write(10_000);
  const fresh = (await claudeQuota(broken).read())!;
  assert.equal(fresh.source, "Claude Code's own record");
  assert.equal(fresh.error, undefined);

  write(10 * 60_000);
  const old = (await claudeQuota(broken).read())!;
  assert.equal(old.source, "Claude Code's own record");
  assert.match(old.error!, /boom/);
  assert.equal(old.observedAt, now - 10 * 60_000);
});

test("Codex's app-server windows, the codex bucket first", () => {
  const { windows, plan } = codexWindows({
    rateLimitsByLimitId: {
      spark: { limitName: "Spark", primary: { usedPercent: 50, windowDurationMins: 300 } },
      codex: {
        planType: "plus",
        primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1800000000 },
        secondary: { usedPercent: 7, windowDurationMins: 10080 },
      },
    },
  });
  assert.equal(plan, "plus");
  assert.deepEqual(
    windows.map((w) => [w.id, w.short, w.usedPercent]),
    [
      ["codex:primary", "5h", 20],
      ["codex:secondary", "Week", 7],
      ["spark:primary", "Spark 5h", 50],
    ],
  );
  assert.equal(windows[0].resetAt, 1800000000 * 1000);
});

test("A model keeps its limit across response reordering and blank labels", () => {
  const rows = [5, 6].map((n) => ({
    kind: "weekly_scoped",
    scope: { model: { id: "model-" + n, display_name: "Claude Fable " + n } },
    percent: n === 5 ? 100 : 1,
    resets_at: "2030-01-0" + n + "T00:00:00Z",
  }));
  const read = (limits: unknown[]) => claudeWindows({ seven_day: RATE_LIMITS.seven_day, limits })!;
  assert.deepEqual(read(rows), read(rows.toReversed()));
  assert.deepEqual(
    read(rows)
      .slice(1)
      .map((w) => [w.id, w.short, w.usedPercent]),
    [
      ["weekly-model-5", "Claude Fable 5", 100],
      ["weekly-model-6", "Claude Fable 6", 1],
    ],
  );
  const same = rows.map((r) => ({ ...r, scope: { model: { ...r.scope.model, display_name: "Fable" } } }));
  assert.deepEqual(read(same), read(same.toReversed()));
  assert.equal(new Set(read(same).map((w) => w.name)).size, 3);
});

test("Codex merges a distinct singleton with named buckets exactly once", () => {
  const rateLimits = { limitId: "codex", primary: { usedPercent: 100 } };
  const read = (rateLimitsByLimitId: object) => codexWindows({ rateLimits, rateLimitsByLimitId }).windows.map((w) => w.usedPercent);
  assert.deepEqual(read({}), [100]);
  assert.deepEqual(read({ other: { primary: { usedPercent: 1 } } }), [100, 1]);
  assert.deepEqual(read({ codex: rateLimits }), [100]);
});

test("Model limits with shared names stay distinct and durations are never rounded to a familiar plan", () => {
  const scoped = (name: string, percent: number) => ({ kind: "weekly_scoped", scope: { model: { display_name: name } }, percent });
  const result = claudeWindows({ ...RATE_LIMITS, limits: [scoped("Claude Fable 5", 100), scoped("Claude Fable 6", 1), scoped("Future", 20)] })!;
  assert.equal(new Set(result.map((w) => w.id)).size, result.length);
  assert.deepEqual(
    result.map((w) => w.usedPercent).sort((a, b) => a - b),
    [1, 1, 5, 12.5, 20, 100],
  );
  const { windows } = codexWindows({ rateLimits: { primary: { usedPercent: 42, windowDurationMins: 305 }, secondary: { usedPercent: null } } });
  assert.deepEqual(
    windows.map((w) => w.name),
    ["305-minute limit"],
  );
});

test("Codex limits of a length or a kind not seen before are named from what Codex reports", () => {
  const { windows } = codexWindows({
    rateLimitsByLimitId: {
      nova: { limitName: "Nova", primary: { usedPercent: 1, windowDurationMins: 4320 }, secondary: { usedPercent: 2, windowDurationMins: 120 } },
      unnamed: { primary: { usedPercent: 3, windowDurationMins: 45 } },
      codex: { primary: { usedPercent: 4 }, secondary: { usedPercent: 5, windowDurationMins: "soon" } },
    },
  });
  assert.deepEqual(
    windows.map((w) => [w.name, w.short, w.usedPercent, w.windowSeconds]),
    [
      ["Usage limit", "Usage", 4, null],
      ["Secondary limit", "Secondary", 5, null],
      ["Nova · 3-day limit", "Nova 3d", 1, 3 * 86400],
      ["Nova · 2-hour limit", "Nova 2h", 2, 7200],
      ["unnamed · 45-minute limit", "unnamed 45m", 3, 2700],
    ],
  );
});

test("Codex's app-server is asked over JSON-RPC", async () => {
  const server = fake(
    "codex-server",
    `import { createInterface } from "node:readline";
     const say = (m) => console.log(JSON.stringify(m));
     createInterface({ input: process.stdin }).on("line", (line) => {
       const m = JSON.parse(line);
       if (m.method === "initialize") say({ id: m.id, result: { userAgent: "fake" } });
       if (m.method === "account/rateLimits/read") say({ id: m.id, result: { rateLimits: { limitId: "codex", planType: "pro", credits:{hasCredits:true,unlimited:false,balance:"1.52"}, primary: { usedPercent: 33, windowDurationMins: 300 } } } });
       if (m.method === "account/read") say({ id: m.id, result: { account: { type: "chatgpt", email: "me@example.com" } } });
     });`,
  );
  const r = (await codexQuota(server).read())!;
  assert.equal(r.source, "Codex app-server");
  assert.equal(r.accountSignal, "credits");
  assert.deepEqual(r.account, { label: "me@example.com", plan: "pro" });
  assert.equal(r.windows[0].usedPercent, 33);
});

test("Codex's app-server answers in either order; a login without plan limits and a refusal each say so", async () => {
  const ask = (limits: object, account: object) =>
    codexFromAppServer(
      fake(
        "codex-" + Math.random().toString(36).slice(2),
        `import { createInterface } from "node:readline";
     const say = (m) => console.log(JSON.stringify(m));
     createInterface({ input: process.stdin }).on("line", (line) => {
       const m = JSON.parse(line);
       if (m.method === "initialize") say({ id: m.id, result: {} });
       // The account first, though it was asked for last.
       if (m.method === "account/read") { say({ id: m.id, ${JSON.stringify(account).slice(1, -1)} }); say({ id: 2, ${JSON.stringify(limits).slice(1, -1)} }); }
     });`,
      ),
    );
  const refused = { error: { message: "no limits here" } };
  const r = await ask({ result: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300 } } } }, { result: { account: { type: "chatgpt" } } });
  assert.equal(r.windows[0].usedPercent, 12);
  const key = await ask(refused, { result: { account: { type: "apiKey" } } });
  assert.deepEqual([key.windows, key.accountSignal, key.notice], [[], "api", "No plan limits for this login."]);
  const other = await ask(refused, { result: { account: { type: "somethingNew" } } });
  assert.deepEqual([other.accountSignal, other.notice], [undefined, "No plan limits for this login."]);
  await assert.rejects(ask(refused, { result: { requiresOpenaiAuth: true, account: null } }), /isn't signed in/);
  for (const account of [{ result: { account: { type: "chatgpt" } } }, { result: { account: {} } }, { error: { message: "no account" } }])
    await assert.rejects(ask(refused, account), /^Error: Codex: no limits here$/);
  await assert.rejects(ask({ error: {} }, { result: {} }), /app-server error/);
});

test("Codex credit availability cannot be inferred from ambiguous account snapshots", () => {
  const empty = { limitId: "codex", credits: { hasCredits: false, unlimited: false, balance: "0.00" } };
  assert.equal(codexAccountSignal({ rateLimits: empty }), "noCredits");
  const unlimited = { ...empty, credits: { hasCredits: true, unlimited: true, balance: null } };
  assert.equal(codexAccountSignal({ rateLimitsByLimitId: { codex: unlimited } }), "unlimited");
  assert.equal(codexAccountSignal({ rateLimits: empty, rateLimitsByLimitId: { codex: unlimited } }), undefined);
  for (const credits of [{}, null, { ...empty.credits, hasCredits: "false" }, { ...empty.credits, balance: "-1" }, { ...empty.credits, balance: "1.00" }])
    assert.equal(codexAccountSignal({ rateLimits: { ...empty, credits } }), undefined);
});

test("without its app-server, Codex's last session stands in", async () => {
  const day = join(root, "codex", "sessions", "2026", "11", "28");
  mkdirSync(day, { recursive: true });
  const lines = [
    { timestamp: "2026-11-28T10:00:00Z", type: "session_meta", payload: {} },
    {
      timestamp: "2026-11-28T10:01:00Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: null,
        rate_limits: {
          primary: { used_percent: 10, window_minutes: 300, resets_at: 1800000000 },
          secondary: { used_percent: 4, window_minutes: 10080 },
          plan_type: "plus",
        },
      },
    },
    {
      timestamp: "2026-11-28T10:05:00Z",
      type: "event_msg",
      payload: { type: "token_count", info: null, rate_limits: { primary: { used_percent: 12, window_minutes: 300 } } },
    },
  ];
  writeFileSync(join(day, "rollout-2026-11-28T10-00-00-abc.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  const s = codexFromSessions()!;
  assert.equal(s.windows[0].usedPercent, 12); // the latest call
  assert.equal(s.observedAt, Date.parse("2026-11-28T10:05:00Z"));

  // A session started later but idle since doesn't hide the older one still running.
  const idle = {
    timestamp: "2026-11-28T10:03:00Z",
    type: "event_msg",
    payload: { type: "token_count", info: null, rate_limits: { primary: { used_percent: 99, window_minutes: 300 } } },
  };
  writeFileSync(join(day, "rollout-2026-11-28T10-02-00-def.jsonl"), JSON.stringify(idle) + "\n");
  assert.equal(codexFromSessions()!.windows[0].usedPercent, 12);

  const broken = fake("codex-broken", `process.exit(1);`);
  const r = (await codexQuota(broken).read())!;
  assert.equal(r.source, "Codex's last session");
  assert.ok(r.error);
});

test("a failed read keeps the last windows, and readings survive a restart", async () => {
  const dataDir = join(root, "q");
  let fail = false;
  const reader = {
    agent: "claude",
    everyMs: 0,
    read: async () =>
      fail
        ? { agent: "claude", windows: [], observedAt: null, source: "x", error: "offline" }
        : {
            agent: "claude",
            windows: [{ id: "session", name: "s", short: "5h", usedPercent: 9, resetAt: null, windowSeconds: null }],
            observedAt: 1,
            source: "x",
          },
  };
  const quotas = new Quotas([reader], dataDir);
  let changes = 0;
  quotas.on("change", () => changes++);
  await quotas.refresh();
  assert.equal(quotas.list()[0].windows[0].usedPercent, 9);
  fail = true;
  await quotas.refresh(); // everyMs 0: reads again
  assert.equal(quotas.list()[0].windows[0].usedPercent, 9);
  assert.equal(quotas.list()[0].error, "offline");
  assert.equal(changes, 2);
  // Forced reads are still at most once a minute.
  await quotas.refresh(true);
  assert.equal(changes, 2);

  const again = new Quotas([reader], dataDir);
  assert.equal(again.list()[0].windows[0].usedPercent, 9);
  assert.ok(JSON.parse(readFileSync(join(dataDir, "quotas.json"), "utf8")).length === 1);
});

test("a pending client renewal follows the latest read even when the old windows are kept", async () => {
  const dataDir = join(root, "renewal");
  const base = { agent: "grok", source: "CLI", observedAt: 1 };
  const window = { id: "week", name: "Weekly", short: "Week", usedPercent: 9, resetAt: null, windowSeconds: null };
  const sequence = [
    { ...base, windows: [window] },
    { ...base, windows: [], error: "pending", renewalPending: true },
    { ...base, windows: [], error: "offline" },
    { ...base, windows: [window] },
  ];
  const reader = { agent: "grok", everyMs: 0, read: async () => sequence.shift()! };
  const quotas = new Quotas([reader], dataDir);
  for (const [message, pending] of [
    [undefined, undefined],
    ["pending", true],
    ["offline", undefined],
    [undefined, undefined],
  ]) {
    await quotas.refresh();
    const [saved] = new Quotas([reader], dataDir).list();
    assert.equal(saved.renewalPending, pending);
    assert.equal(saved.error, message);
    assert.equal(saved.windows[0].usedPercent, 9);
  }
});

test("saved readings replace the file whole, and readings that can't be saved still show", async () => {
  const window = (usedPercent: number) => [{ id: "session", name: "s", short: "5h", usedPercent, resetAt: null, windowSeconds: null }];
  let used = 9;
  const reader = { agent: "claude", everyMs: 0, read: async () => ({ agent: "claude", windows: window(used), observedAt: 1, source: "x" }) };
  const dataDir = join(root, "q-saved");
  const quotas = new Quotas([reader], dataDir);
  await quotas.refresh();
  used = 10;
  await quotas.refresh();
  assert.deepEqual(readdirSync(dataDir), ["quotas.json"], "no temporary file stays behind");
  assert.equal(readFileSync(join(dataDir, "quotas.json"), "utf8"), JSON.stringify([{ agent: "claude", windows: window(10), observedAt: 1, source: "x" }]));

  const notAFolder = join(root, "q-file");
  writeFileSync(notAFolder, "");
  const unsaved = new Quotas([reader], notAFolder);
  let changes = 0;
  unsaved.on("change", () => changes++);
  await unsaved.refresh();
  assert.equal(unsaved.list()[0].windows[0].usedPercent, 10);
  assert.equal(changes, 1);
});

test("threads Codex Desktop imported from other agents are recognised", async () => {
  const { codexImportedThreads } = await import("../src/agents/codex.ts");
  const home = join(root, "codex-imports");
  mkdirSync(home, { recursive: true });
  assert.equal(codexImportedThreads(home).size, 0);
  writeFileSync(
    join(home, "external_agent_session_imports.json"),
    JSON.stringify({ records: [{ source_path: "x.jsonl", imported_thread_id: "t-1" }, { imported_thread_id: 5 }], detected_connector_records: [] }),
  );
  assert.deepEqual([...codexImportedThreads(home)], ["t-1"]);
});

test("a Codex session is running from task_started until task_complete or turn_aborted", async () => {
  const { codexTurnOpen } = await import("../src/agents/codex.ts");
  const file = join(root, "turns.jsonl");
  const ev = (type: string) => JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload: { type } });
  writeFileSync(file, JSON.stringify({ type: "session_meta", payload: {} }) + "\n");
  assert.equal(codexTurnOpen(file), null); // no turn yet: fall back to recency
  const add = async (type: string) => {
    writeFileSync(file, readFileSync(file, "utf8") + ev(type) + "\n");
  };
  await add("task_started");
  assert.equal(codexTurnOpen(file), true);
  await add("token_count");
  assert.equal(codexTurnOpen(file), true);
  await add("task_complete");
  assert.equal(codexTurnOpen(file), false);
  await add("task_started");
  await add("turn_aborted");
  assert.equal(codexTurnOpen(file), false);
});
