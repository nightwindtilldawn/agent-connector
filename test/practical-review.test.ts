import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../src/db.ts";
import { profileQuery } from "../src/execution-profile.ts";
import { Registry } from "../src/registry/registry.ts";
import { executePracticalReview, reviewDigest, type PracticalTarget, type CurrentSubscription, type DedicatedReviewer } from "../src/practical-review.ts";
import {
  practicalClaudeReview,
  reviewArgs,
  reviewEnvironment,
  currentClaudeSubscription,
  practicalModel,
  readReviewResult,
} from "../src/agents/claude-practical.ts";
import { subscriptionGaps } from "../src/review-preflight.ts";

const text = "Only the approved diff";
const loginExpiresAt = new Date(Date.now() + 600000).toISOString();
const account = reviewDigest(JSON.stringify(["a", "b", "pro"]));
const target: PracticalTarget = {
  operation: "example",
  revision: "abc",
  generation: reviewDigest(JSON.stringify([account, "dedicated", loginExpiresAt, "abc"])),
  account,
  session: "dedicated",
  model: practicalModel,
  expires: Date.now() + 300000,
  contentDigest: reviewDigest(text),
  profile: {
    id: "test",
    provider: "example",
    build: "pin",
    configuration: "review",
    harness: "example",
    harnessVersion: "2.1.353",
    installation: "test",
    executionEnvironment: "dedicated",
    installationIdentity: "test",
    destination: "local fixture",
    disclosure: "synthetic",
  },
};
function facts() {
  const settings = JSON.parse(reviewArgs("abc")[5]);
  const status = {
    loggedIn: true,
    authMethod: "claude.ai",
    subscriptionType: "pro",
    email: "a",
    orgId: "b",
    apiProvider: "firstParty",
    configDirectory: "dedicated",
    accountUuid: "abc",
    loginExpiresAt,
  };
  const config = {
    effective: settings,
    sources: [{ source: "flagSettings", settings }],
    served_settings_state: "ineligible",
    applied: { apiProvider: "firstParty", model: target.model, advisor: null, ultracode: false, ultracodeRequested: false },
  };
  const init = {
    pid: 5,
    claude_code_version: "2.1.353",
    fast_mode_state: "off",
    session_state: "idle",
    current_permission_mode: "dontAsk",
    work_in_flight: { busy: false, background_tasks: 0, session_crons: 0 },
    account: { ...status, tokenSource: "claude.ai", apiKeySource: "none" },
    models: [{ value: target.model }],
  };
  const window = { utilization: 99.99, resets_at: new Date(Date.now() + 20000).toISOString() };
  const usage = {
    subscription_type: "pro",
    rate_limits_available: true,
    rate_limits: { extra_usage: { is_enabled: false }, five_hour: window, seven_day: { ...window }, seven_day_sonnet: { ...window } },
  };
  const proc = { pid: 5, launchedWith: (exe: string, args: string[]) => exe === "test" && args[args.indexOf("--session-id") + 1] === "dedicated" };
  return { init, config, usage, status, proc, read: () => currentClaudeSubscription(target, proc, status, init, config, usage) };
}
test("require an explicit model window and independently bind launch, generation and control identity", () => {
  const f = facts();
  Reflect.deleteProperty(f.usage.rate_limits, "seven_day_sonnet");
  assert.equal(f.read(), undefined);
  const row = { kind: "weekly_scoped", scope: { model: { id: "other-sonnet" } }, percent: 1, resets_at: f.usage.rate_limits.seven_day.resets_at };
  Object.assign(f.usage.rate_limits, { limits: [row] });
  assert.equal(f.read(), undefined);
  row.scope.model.id = practicalModel;
  assert.equal(f.read()?.quota, "available");
  f.proc.launchedWith = () => false;
  assert.equal(f.read(), undefined);
  const g = facts();
  g.status.accountUuid = g.init.account.accountUuid = "replacement";
  assert.equal(g.read(), undefined);
  const h = facts();
  Object.assign(h.usage, { session_id: "other" });
  assert.equal(h.read(), undefined);
  const k = facts();
  k.init.account.loginExpiresAt = "changed";
  assert.equal(k.read(), undefined);
});
function fixture(t: TestContext, qualified = true) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const registry = new Registry(db);
  const observe = (value: boolean, id = "practical-review/1") => {
    for (const op of ["create", "message", "cancel", "cleanup", "billing", "automated-review"] as const)
      registry.observe({ ...profileQuery(target.profile, op), value, source: { kind: "qualification", id }, validUntil: target.expires });
  };
  if (qualified) observe(true);
  const counts = { starts: 0, messages: 0, closes: 0, authorized: true };
  const signal: CurrentSubscription = facts().read()!;
  const reviewer: DedicatedReviewer = {
    current: () => true,
    async inspect() {
      return signal;
    },
    async sendOnce(content) {
      counts.messages++;
      assert.equal(content, text);
      return { state: "complete", text: "reviewed" };
    },
    async close() {
      counts.closes++;
      return true;
    },
  };
  const run = (body = text) =>
    executePracticalReview(
      db,
      target,
      body,
      () => counts.authorized,
      async () => {
        counts.starts++;
        return reviewer;
      },
    );
  return { db, run, counts, signal, reviewer, observe };
}

test("live activation is unavailable, even with owner consent and verified facts", async (t) => {
  const { db } = fixture(t);
  const result = await practicalClaudeReview(db, target, text, () => {
    throw Error("must not inspect");
  });
  assert.deepEqual(result, { state: "blocked", reason: "disabled" });
  assert.equal(db.prepare("SELECT * FROM audit_log WHERE action='practical-review'").get(), undefined);
});
test("current quota allows a single practical turn without a completion estimate, never a strict proof", async (t) => {
  const { run, counts } = fixture(t);
  assert.equal((await run()).state, "complete");
  assert.equal((await run()).state, "blocked");
  assert.deepEqual(counts, { starts: 1, messages: 1, closes: 1, authorized: true });
  assert.ok(subscriptionGaps(facts().read()!).includes("allowance-unverified"));
});
test("no dispatch on unavailable or exhausted quota including per-model limits", async (t) => {
  for (const quota of ["exhausted", "unknown"] as const) {
    const { signal, run, counts } = fixture(t);
    signal.quota = quota;
    assert.equal((await run()).state, quota === "exhausted" ? "paused" : "blocked");
    assert.equal(counts.messages, 0);
    assert.equal(counts.closes, 1);
  }
  const f = facts();
  Object.assign(f.usage.rate_limits, { seven_day_sonnet: { ...f.usage.rate_limits.seven_day, utilization: 100 } });
  assert.equal(f.read()?.quota, "exhausted");
});
test("review never inherits shell credentials, plugins, commands or provider redirects", () => {
  const env = reviewEnvironment("test", "system");
  assert.equal(env.CLAUDE_CODE_DISABLE_FAST_MODE, "1");
  assert.equal(env.CLAUDE_CODE_MAX_RETRIES, "0");
  assert.deepEqual(
    Object.keys(env).filter((k) => /ANTHROPIC|OAUTH|GATEWAY|VERTEX|BEDROCK|FOUNDRY|PROXY|API_KEY/.test(k)),
    [],
  );
  const args = reviewArgs("abc");
  assert.equal(args[args.indexOf("--tools") + 1], "");
  assert.ok(args.includes("--strict-mcp-config"));
  assert.ok(!args.includes("--fallback-model"));
  const cfg = JSON.parse(args[5]);
  assert.equal(cfg.fastMode, false);
  assert.equal(cfg.disableAllHooks, true);
  assert.deepEqual(Object.values(cfg.enabledPlugins), Array(6).fill(false));
});
test("active authentication, API provider, policy, Fast mode, extra usage, age and complete windows are independently required", () => {
  for (const change of [
    (f: ReturnType<typeof facts>) => {
      f.init.account.email = "other";
    },
    (f: ReturnType<typeof facts>) => {
      f.status.loggedIn = false;
    },
    (f: ReturnType<typeof facts>) => {
      f.init.pid = 6;
    },
    (f: ReturnType<typeof facts>) => {
      f.init.account.apiKeySource = "env";
    },
    (f: ReturnType<typeof facts>) => {
      f.init.account.tokenSource = "api";
    },
    (f: ReturnType<typeof facts>) => {
      f.config.applied.apiProvider = "gateway";
    },
    (f: ReturnType<typeof facts>) => {
      f.init.fast_mode_state = "on";
    },
    (f: ReturnType<typeof facts>) => {
      f.config.effective.fastMode = true;
    },
    (f: ReturnType<typeof facts>) => {
      f.config.effective.apiKeyHelper = "other";
    },
    (f: ReturnType<typeof facts>) => {
      f.config.served_settings_state = "applied";
    },
    (f: ReturnType<typeof facts>) => {
      f.usage.rate_limits.extra_usage.is_enabled = true;
    },
    (f: ReturnType<typeof facts>) => {
      Reflect.deleteProperty(f.usage.rate_limits, "extra_usage");
    },
    (f: ReturnType<typeof facts>) => {
      Reflect.deleteProperty(f.usage.rate_limits, "five_hour");
    },
    (f: ReturnType<typeof facts>) => {
      f.usage.rate_limits.five_hour.utilization = NaN;
    },
    (f: ReturnType<typeof facts>) => {
      f.usage.rate_limits.seven_day.resets_at = "2001-01-01";
    },
    (f: ReturnType<typeof facts>) => {
      Object.assign(f.usage.rate_limits, { spend_limit: {} });
    },
  ]) {
    const f = facts();
    change(f);
    assert.equal(f.read(), undefined);
  }
});
test("contradictory funding and login markers anywhere in reviewer controls prevent submission", async (t) => {
  for (const change of [
    (f: ReturnType<typeof facts>) => Object.assign(f.status, { tokenSource: "external" }),
    (f: ReturnType<typeof facts>) => Object.assign(f.init.account, { loggedIn: false }),
    (f: ReturnType<typeof facts>) => Object.assign(f.init, { apiKeySource: "apiKeyHelper" }),
    (f: ReturnType<typeof facts>) => Object.assign(f.init.account, { authMethod: "apiKey" }),
    (f: ReturnType<typeof facts>) => Object.assign(f.config.applied, { fastMode: true }),
    (f: ReturnType<typeof facts>) => Object.assign(f.usage, { is_using_overage: true }),
    (f: ReturnType<typeof facts>) => Object.assign(f.usage.rate_limits, { overage_enabled: true }),
    (f: ReturnType<typeof facts>) => Object.assign(f.usage.rate_limits, { overageEnabled: "false" }),
    (f: ReturnType<typeof facts>) => Object.assign(f.usage.rate_limits.seven_day_sonnet, { isUsingOverage: true }),
    (f: ReturnType<typeof facts>) => Object.assign(f.usage.rate_limits.extra_usage, { is_using_overage: true }),
    (f: ReturnType<typeof facts>) => Object.assign(f.usage, { error: "usage unavailable" }),
  ]) {
    const f = facts();
    change(f);
    const review = fixture(t);
    review.reviewer.inspect = async () => f.read();
    assert.equal((await review.run()).state, "blocked");
    assert.equal(review.counts.messages, 0);
    assert.equal(review.counts.closes, 1);
  }
});

test("a delayed inspection cannot refresh old evidence by returning it with a future reset", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const f = fixture(t);
  f.reviewer.inspect = async () => {
    t.mock.timers.tick(60001);
    return { ...f.signal, until: Date.now() + 1000 };
  };
  assert.equal((await f.run()).state, "blocked");
  assert.equal(f.counts.messages, 0);
  assert.equal(f.counts.closes, 1);
});

test("unknown Registry or changed payload refuses before process startup", async (t) => {
  const ordinary = fixture(t, false);
  const registry = new Registry(ordinary.db);
  for (const op of ["create", "message", "cancel", "cleanup", "billing"] as const)
    registry.observe({
      ...profileQuery(target.profile, op),
      value: true,
      source: { kind: "qualification", id: "practical-review/1" },
      validUntil: target.expires,
    });
  assert.equal((await ordinary.run()).state, "blocked");
  assert.equal(ordinary.counts.starts, 0);
  const a = fixture(t, false);
  assert.equal((await a.run()).state, "blocked");
  assert.equal(a.counts.starts, 0);
  const b = fixture(t);
  assert.equal((await b.run("other")).state, "blocked");
  assert.equal(b.counts.starts, 0);
  const c = fixture(t, false);
  c.observe(true, "unrelated");
  assert.equal((await c.run()).state, "blocked");
  assert.equal(c.counts.starts, 0);
});
test("revocation, disagreement, stale evidence, and session substitution during inspection stop before send", async (t) => {
  for (const field of ["owner", "registry", "session", "stale", "gateway", "fast", "account", "login"]) {
    const f = fixture(t);
    f.reviewer.inspect = async () => {
      if (field === "owner") f.counts.authorized = false;
      if (field === "registry") f.observe(false, "denial");
      if (field === "session") f.signal.session = "other";
      if (field === "stale") f.signal.until = Date.now() - 1;
      if (field === "gateway") f.signal.alternateRoute = true;
      if (field === "fast") f.signal.fast = true;
      if (field === "account") f.signal.account = "other";
      if (field === "login") f.signal.generation = "other";
      return f.signal;
    };
    assert.equal((await f.run()).state, "blocked");
    assert.equal(f.counts.messages, 0);
    assert.equal(f.counts.closes, 1);
  }
});
test("a failed stop or ambiguous submission can never yield approval or be retried", async (t) => {
  for (const fail of ["stop", "send"]) {
    const f = fixture(t);
    if (fail === "stop") f.reviewer.close = async () => false;
    else
      f.reviewer.sendOnce = async () => {
        throw Error("secret");
      };
    const result = await f.run();
    assert.equal(result.state, "incomplete");
    assert.ok(!JSON.stringify(result).includes("secret"));
    assert.equal((await f.run()).state, "blocked");
    assert.equal(f.counts.starts, 1);
  }
});
test("a rate limit pauses a partial response and ignores any later apparent verdict", async () => {
  const init = {
    type: "system",
    subtype: "init",
    model: practicalModel,
    permissionMode: "dontAsk",
    apiKeySource: "none",
    fast_mode_state: "off",
    tools: [],
    plugins: [],
    skills: [],
    mcp_servers: [],
    slash_commands: [],
    additional_directories: [],
  };
  const assistant = {
    type: "assistant",
    parent_tool_use_id: null,
    message: { role: "assistant", model: practicalModel, content: [{ type: "text", text: "done" }] },
  };
  const good = {
    type: "result",
    subtype: "success",
    fast_mode_state: "off",
    result: "done",
    is_error: false,
    num_turns: 1,
    stop_reason: "end_turn",
    modelUsage: { [practicalModel]: {} },
  };
  const run = (...rows: object[]) => readReviewResult({ next: async () => ({ session_id: "s", ...rows.shift() }) }, "s", () => true, Date.now() + 10000);
  assert.equal((await run(init, assistant, good)).state, "complete");
  assert.equal((await run(init, assistant, { ...good, usage: { extra_usage: { is_enabled: false } } })).state, "complete");
  assert.equal((await run(init, assistant, { ...good, usage: { usage: { usage: {} } } })).state, "incomplete");
  assert.equal((await run(init, assistant, { ...good, usage: { is_using_overage: true } })).state, "incomplete");
  for (const change of [{ usage: { overageEnabled: true } }, { error: "failed" }, { is_error: true }])
    assert.equal((await run(init, { ...assistant, message: { ...assistant.message, ...change } }, good)).state, "incomplete");
  assert.equal((await run(init, good)).state, "incomplete");
  for (const change of [{ model: "other" }, { content: [{ type: "tool_use" }] }, { stop_reason: "max_tokens" }])
    assert.equal((await run(init, { ...assistant, message: { ...assistant.message, ...change } }, good)).state, "incomplete");
  for (const change of [{ modelUsage: { other: {} } }, { num_turns: 2 }, { result: "other" }, { stop_reason: "max_tokens" }])
    assert.equal((await run(init, assistant, { ...good, ...change })).state, "incomplete");
  assert.equal((await run(init, assistant, { type: "rate_limit_event", rate_limit_info: { status: "rejected" } }, good)).state, "paused");
  assert.equal((await run(init, { type: "assistant", error: "rate_limit" }, good)).state, "paused");
  for (const error of ["rate_limit", { type: "rate_limit_error" }]) {
    assert.equal((await run(init, assistant, { ...good, is_error: true, error }, good)).state, "paused");
    assert.notEqual((await run(init, assistant, { ...good, error }, good)).state, "complete");
  }
  for (const marker of [{ served_by_anthropic: false }, { apiProvider: "gateway" }, { overageEnabled: true }, { errors: ["unknown"] }]) {
    assert.equal((await run(init, assistant, { ...good, ...marker }, good)).state, "incomplete");
  }
  assert.equal((await run(init, { ...good, session_id: "other" })).state, "incomplete");
  assert.equal((await run({ ...init, plugins: ["unknown"] }, good)).state, "incomplete");
  assert.equal((await run(init, { type: "rate_limit_event", rate_limit_info: { status: "allowed", overageEnabled: true } }, good)).state, "incomplete");
});
