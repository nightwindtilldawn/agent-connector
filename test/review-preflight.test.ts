import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { claudeReviewSignals, guardedDiagnostic } from "../src/agents/claude-review.ts";
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { profileQuery } from "../src/execution-profile.ts";
import { Registry } from "../src/registry/registry.ts";
import { subscriptionReview, type ReviewTarget, type ReviewObservation, type ReviewRoute } from "../src/review-preflight.ts";
import { startJsonProcess } from "../src/quotas.ts";
import { requestClaudeUsage } from "../src/agents/claude-quota.ts";

test("Claude diagnostic starts no authenticated client for missing recipients or unknown builds", async () => {
  let launches = 0;
  const read = async () => {
    launches++;
  };
  const unavailable = async (): Promise<never> => {
    throw Error("private");
  };
  const qualified = async () => ({ exe: "approved", build: { sha256: "pin" } });
  assert.equal((await guardedDiagnostic(async () => undefined, qualified, read)).reason, "session-unverified");
  assert.equal((await guardedDiagnostic(unavailable, qualified, read)).reason, "session-unverified");
  assert.equal((await guardedDiagnostic(async () => "live", unavailable, read)).reason, "unqualified-executable");
  let n = 0;
  await guardedDiagnostic(async () => (++n === 1 ? "live" : "changed"), qualified, read);
  n = 0;
  await guardedDiagnostic(
    async () => "live",
    async () => (++n === 1 ? qualified() : { exe: "replacement", build: { sha256: "other" } }),
    read,
  );
  assert.equal(launches, 0);
});

test("each later diagnostic call rechecks its executable before it can run", async () => {
  const pin = { exe: "approved", build: { sha256: "pin" } };
  let current = pin;
  let launches = 0;
  const result = await guardedDiagnostic(
    async () => "live",
    async () => current,
    async (check) => {
      await check();
      launches++;
      current = { exe: "approved", build: { sha256: "other" } };
      await check();
      launches++;
    },
  );
  assert.equal(launches, 1);
  assert.equal(result.reason, "diagnostic-or-binding-unavailable");
});

const target: ReviewTarget = {
  operation: "review-1",
  revision: "synthetic-revision",
  generation: "process-login",
  account: "a",
  session: "session",
  model: "included",
  profile: {
    id: "dedicated-review",
    provider: "example",
    build: "pin",
    configuration: "clean",
    harness: "reader",
    harnessVersion: "1",
    installation: "local",
    installationIdentity: "pin",
    executionEnvironment: "test",
    destination: "review",
    disclosure: "read only",
  },
};
function fixture(t: TestContext, qualify = true, review = true) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const registry = new Registry(db);
  const billing = new Billing(db);
  const state = { generation: target.generation, submitted: 0, reads: 0, authorized: true };
  const observe = (value: boolean, id = "qualified") =>
    registry.observe({ ...profileQuery(target.profile, "billing"), value, source: { kind: "qualification", id } });
  for (const op of ["create", "message", "cancel", "cleanup", "automated-review"] as const)
    if (review || op !== "automated-review")
      registry.observe({
        ...profileQuery(target.profile, op),
        value: true,
        source: { kind: "qualification", id: op === "automated-review" ? "strict-review/1" : "qualified" },
      });
  if (qualify) observe(true);
  const route: ReviewRoute = {
    current: () => state.generation,
    async inspect(challenge) {
      state.reads++;
      return {
        target,
        challenge,
        generation: state.generation,
        observedAt: Date.now(),
        expires: Date.now() + 30000,
        activeSubscription: true,
        firstParty: true,
        extraUsage: false,
        apiKey: false,
        gateway: false,
        alternateProvider: false,
        sufficient: true,
        proof: { source: "subscription", paidFallback: false },
      };
    },
    submitNow(generation) {
      assert.equal(generation, state.generation);
      state.submitted++;
      return true;
    },
  };
  const execute = subscriptionReview(target, route, () => state.authorized, registry, billing);
  const alter = (fn: (fact: ReviewObservation) => void) => {
    const read = route.inspect;
    route.inspect = async (challenge) => {
      const fact = (await read(challenge))!;
      fn(fact);
      return fact;
    };
  };
  return { state, execute, route, alter, observe, billing, registry };
}
test("practical review evidence cannot qualify strict review", async (t) => {
  const f = fixture(t, true, false);
  f.registry.observe({ ...profileQuery(target.profile, "automated-review"), value: true, source: { kind: "qualification", id: "practical-review/1" } });
  assert.equal(await f.execute(), "unqualified-review");
  assert.equal(f.state.reads, 0);
});
test("messaging and billing alone cannot qualify an automated review", async (t) => {
  const a = fixture(t, true, false);
  assert.equal(await a.execute(), "unqualified-review");
  assert.equal(a.state.reads, 0);
  assert.equal(a.state.submitted, 0);
});
test("authorized review rechecks on actual execution, submits once under a fresh proof", async (t) => {
  const { state, execute } = fixture(t);
  assert.equal(state.reads, 0);
  assert.deepEqual(await Promise.all([execute(), execute()]), ["submitted", "review-consumed"]);
  assert.equal(state.submitted, 1);
});
test("provider controls and quotas never substitute for an included-only proof", async (t) => {
  for (const change of [
    { activeSubscription: false },
    { firstParty: false },
    { extraUsage: true },
    { apiKey: true },
    { gateway: true },
    { alternateProvider: true },
    { sufficient: false },
    { proof: { source: "unknown" } },
    { proof: { source: "api", currency: "USD" } },
    { proof: { source: "subscription", paidFallback: true } },
    { challenge: "old" },
    { expires: Date.now() - 1 },
    { observedAt: Date.now() - 60000 },
    { observedAt: Date.now() + 30000 },
    { expires: NaN },
    ...["session", "account", "model", "operation", "generation", "revision"].map((k) => ({ target: { ...target, [k]: "other" } })),
    { target: { ...target, profile: { ...target.profile, build: "other" } } },
  ]) {
    const { state, execute, alter } = fixture(t);
    alter((fact) => Object.assign(fact, change));
    assert.notEqual(await execute(), "submitted");
    assert.equal(state.submitted, 0);
  }
});
test("missing evidence and contradictory evidence close the gate", async (t) => {
  for (const field of ["extraUsage", "apiKey", "gateway", "firstParty", "alternateProvider", "proof", "sufficient", "observedAt", "generation"]) {
    const { state, execute, alter } = fixture(t);
    alter((fact) => Reflect.deleteProperty(fact, field));
    assert.notEqual(await execute(), "submitted");
    assert.equal(state.submitted, 0);
  }
  const a = fixture(t, false);
  assert.equal(await a.execute(), "unqualified-review");
  assert.equal(a.state.reads, 0);
  const b = fixture(t);
  b.observe(false, "independent");
  assert.equal(await b.execute(), "unqualified-review");
});
test("a queued review cannot outlive a login generation or owner consent", async (t) => {
  const a = fixture(t);
  a.state.generation = "changed";
  assert.equal(await a.execute(), "unbound-review");
  assert.equal(a.state.reads, 0);
  const b = fixture(t);
  b.state.authorized = false;
  assert.equal(await b.execute(), "review-unauthorized");
  assert.equal(b.state.reads, 0);
  for (const change of ["generation", "owner", "registry"]) {
    const { state, execute, alter, observe } = fixture(t);
    alter(() => {
      if (change === "generation") state.generation = "new";
      else if (change === "owner") state.authorized = false;
      else observe(false, "new");
    });
    assert.notEqual(await execute(), "submitted");
    assert.equal(state.submitted, 0);
  }
});
test("revocation or a login switch during billing blocks the final handoff", async (t) => {
  const a = fixture(t);
  a.billing.refuse = () => {
    a.state.authorized = false;
    return undefined;
  };
  assert.equal(await a.execute(), "review-unauthorized");
  assert.equal(a.state.submitted, 0);
  const b = fixture(t);
  b.billing.refuse = () => {
    b.state.generation = "other";
    return undefined;
  };
  assert.equal(await b.execute(), "review-identity-changed");
  assert.equal(b.state.submitted, 0);
});

test("billing refusal, transport errors and diagnostics cannot leak errors or trigger retries", async (t) => {
  const a = fixture(t);
  a.billing.refuse = () => "internal reason";
  assert.equal(await a.execute(), "billing-refused");
  assert.equal(a.state.submitted, 0);
  const b = fixture(t);
  b.route.inspect = async () => {
    throw Error("private");
  };
  assert.equal(await b.execute(), "review-unverifiable");
  assert.equal(b.state.submitted, 0);
  const c = fixture(t);
  c.route.submitNow = () => {
    throw Error("private");
  };
  assert.equal(await c.execute(), "submission-unknown");
  assert.equal(await c.execute(), "review-consumed");
});
test("Claude status stays diagnostic with extra usage off, no quota, ambiguous key or an account switch", () => {
  const status = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "pro", email: "sensitive", orgId: "org" };
  const w = { utilization: 9, resets_at: new Date(Date.now() + 10000).toISOString() };
  const limits = { five_hour: w, seven_day: w, extra_usage: { is_enabled: false } };
  const data = { rate_limits_available: true, subscription_type: "pro", rate_limits: limits };
  const msg = { response: { subtype: "success", response: data } };
  const a = claudeReviewSignals(status, status, msg);
  assert.equal(a.extraUsage, "disabled");
  assert.deepEqual(a.gaps, ["api-key-unverified", "alternate-route-unverified", "allowance-unverified", "paid-fallback-unverified"]);
  assert.equal(a.windows, "headroom");
  assert.equal(a.allowanceCoversReview, "unverified");
  assert.equal(a.keySourceExplicitlyNone, false);
  assert.ok(!JSON.stringify(a).includes("sensitive"));
  assert.equal(claudeReviewSignals(status, { ...status, email: "different" }, msg).extraUsage, "unknown");
  assert.equal(claudeReviewSignals(status, { ...status, apiKeySource: "env" }, msg).authenticated, false);
  limits.extra_usage.is_enabled = true;
  assert.equal(claudeReviewSignals(status, status, msg).extraUsage, "enabled");
  // A limit for a family this code doesn't know can only hold a review back, never let one through.
  const reset = w.resets_at;
  const withNew = (percent: number, resets_at?: string) => {
    Object.assign(limits, { limits: [{ kind: "weekly_scoped", scope: { model: { id: "claude-nova-6" } }, percent, resets_at }] });
    return claudeReviewSignals(status, status, msg).windows;
  };
  assert.deepEqual([withNew(9, reset), withNew(100, reset), withNew(9)], ["headroom", "exhausted", "unknown"]);
  // One known only by its id never hides another that shares its words, whichever comes first.
  const scoped = (model: object, percent: number, resets_at?: string) => ({ kind: "weekly_scoped", scope: { model }, percent, resets_at });
  const both = (...entries: object[]) =>
    [entries, entries.toReversed()].map((list) => {
      Object.assign(limits, { limits: list });
      return claudeReviewSignals(status, status, msg).windows;
    });
  assert.deepEqual(both(scoped({ display_name: " ", id: "claude-fable-6" }, 100, reset)), ["exhausted", "exhausted"]);
  const named = { display_name: "Nova", id: "claude-nova-6" };
  for (const other of [named, { id: "nova" }]) {
    assert.deepEqual(both(scoped(other, 100, reset), scoped({ id: "nova" }, 1, reset)), ["exhausted", "exhausted"]);
    assert.deepEqual(both(scoped(other, 1, reset), scoped({ id: "nova" }, 100, reset)), ["exhausted", "exhausted"]);
    assert.deepEqual(both(scoped(other, 9), scoped({ id: "nova" }, 1, reset)), ["unknown", "unknown"]);
    assert.deepEqual(both(scoped(other, 9, reset), scoped({ id: "nova" }, 1)), ["unknown", "unknown"]);
    assert.deepEqual(both(scoped(other, 9, reset), scoped({ id: "nova" }, 1, reset)), ["headroom", "headroom"]);
  }
  w.utilization = 100;
  assert.equal(withNew(9, reset), "exhausted");
  Object.assign(limits, { seven_day: null });
  assert.equal(withNew(9, reset), "unknown"); // it doesn't stand in for the weekly limit
  Object.assign(limits, { seven_day: w, limits: undefined });
  assert.equal(claudeReviewSignals(status, status, msg).windows, "exhausted");
  Object.assign(data, { rate_limits: null });
  assert.equal(claudeReviewSignals(status, status, msg).extraUsage, "unknown");
  assert.equal(claudeReviewSignals(status, status, msg).windows, "unknown");
});
test("isolated usage control cannot inherit the caller environment or send a prompt", async () => {
  process.env.AC_TEST_SENTINEL = "present";
  const proc = startJsonProcess(
    [process.execPath],
    [
      "-e",
      `process.stdin.once("data",raw=>{
 const m=JSON.parse(raw);
 if(process.env.AC_TEST_SENTINEL||m.type!=="control_request"||m.request.subtype!=="get_usage"||m.request.skip_behaviors!==true||m.message)process.exit(1);
 console.log(JSON.stringify({type:"control_response",response:{request_id:m.request_id,subtype:"success"}}))
 })`,
    ],
    { inheritEnv: false, env: { SystemRoot: process.env.SystemRoot ?? "" } },
  );
  try {
    assert.equal((await requestClaudeUsage(proc))?.response.subtype, "success");
  } finally {
    proc.close();
    delete process.env.AC_TEST_SENTINEL;
  }
});
