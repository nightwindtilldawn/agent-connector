import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { openDb } from "../src/db.ts";
import { profileQuery } from "../src/execution-profile.ts";
import { Registry } from "../src/registry/registry.ts";
import { DiagnosticLifecycle, installationQuery, watchDiagnostics, type DiagnosticCandidate, type DiagnosticOperation } from "../src/diagnostics.ts";
import { setImmediate as settle } from "node:timers/promises";
import { claudeCandidate, signedOutResult } from "../src/agents/claude-diagnostics.ts";
import { guardedDiagnostic } from "../src/agents/claude-review.ts";
import { claudeUsageControl } from "../src/agents/claude-quota.ts";

const image = {
  exe: join(homedir(), ".local", "bin", "claude.exe"),
  identity: "file",
  sha256: "a".repeat(64),
  publisher: "Anthropic, PBC",
  product: "Claude Code",
  version: "2.1.353.0",
  current: () => true,
};
const status = {
  loggedIn: false,
  authMethod: "none",
  apiProvider: "firstParty",
  analyticsDisabled: true,
  projectsDirectory: "empty",
  configDirectory: "empty",
  loginExpiresAt: null,
  forcedLoginMethod: "claudeai",
};
const usage = () => ({
  type: "control_response",
  response: {
    request_id: claudeUsageControl().request_id,
    subtype: "success",
    response: {
      subscription_type: null,
      rate_limits_available: false,
      rate_limits: null,
      behaviors: null,
      session: { total_cost_usd: 0, total_api_duration_ms: 0, total_duration_ms: 7, total_lines_added: 0, total_lines_removed: 0, model_usage: {} },
    },
  },
});
const response = (output: unknown, code = 0) => ({ code, output: JSON.stringify(output) });

function fixture(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  let time = 1000000000;
  const now = () => time;
  const lifecycle = new DiagnosticLifecycle(db, now);
  const registry = new Registry(db, { now });
  const runs: string[] = [];
  const candidate = (version = "2.1.353", build = "a") =>
    claudeCandidate({ ...image, version: version + ".0", sha256: build.repeat(64) }, async (_, environment, args, input) => {
      assert.ok(args.includes("--restricted"));
      assert.ok(args.includes("--disable-slash-commands"));
      assert.equal(JSON.parse(args[args.indexOf("--settings") + 1]).disableAllHooks, true);
      const env = environment("scratch");
      assert.equal(env.CLAUDE_CODE_DISABLE_AUTO_MEMORY, "1");
      assert.equal(env.CLAUDE_CONFIG_DIR, join("scratch", "claude"));
      assert.ok(!Object.keys(env).some((k) => /TOKEN|SECRET|KEY|AUTH/.test(k)));
      if (args.at(-3) === "plugin") {
        const settings = JSON.parse(args[args.indexOf("--settings") + 1]);
        return response(Object.entries(settings.enabledPlugins).map(([id, enabled]) => ({ id, enabled })));
      }
      if (input) {
        assert.deepEqual(JSON.parse(input), claudeUsageControl());
        assert.equal(args[args.indexOf("--tools") + 1], "");
        assert.equal(args[args.indexOf("--mcp-config") + 1], '{"mcpServers":{}}');
        runs.push("quota");
        return response(usage());
      }
      assert.deepEqual(args.slice(-3), ["auth", "status", "--json"]);
      runs.push("status");
      return response(status, 1);
    });
  return {
    candidate,
    lifecycle,
    db,
    registry,
    runs,
    now,
    tick: (ms: number) => {
      time += ms;
    },
  };
}

test("lease expiry or withdrawal during plugin inspection prevents the next launch and a retry rechecks plugins", async (t) => {
  for (const mode of ["expire", "withdraw"]) {
    const f = fixture(t);
    let probes = 0;
    const d = claudeCandidate(image, async (bound, _, args, input) => {
      probes++;
      assert.ok(bound.current());
      if (probes === 1) {
        if (mode === "expire") f.tick(120000);
        else f.lifecycle.invalidate(installationQuery(d.profile));
        assert.equal(bound.current(), false);
      }
      if (args.at(-3) === "plugin") return response([{ id: "cc-plugin-flag@builtin", enabled: false }]);
      return input ? response(usage()) : response(status, 1);
    });
    await assert.rejects(f.lifecycle.refresh(d), /withdrawn/);
    assert.equal(probes, 1);
    assert.equal(f.registry.list({ kind: "route-capability" }).length, 0);
    const check = await f.lifecycle.refresh(d);
    assert.equal(probes, 4);
    assert.ok(check("account-status") && check("quota-read"));
  }
});

test("a newly active plugin prevents both controls before they run", async (t) => {
  const f = fixture(t);
  let calls = 0;
  const d = claudeCandidate(image, async (_, __, args) => {
    assert.deepEqual(args.slice(-3), ["plugin", "list", "--json"]);
    calls++;
    return response([{ id: "cc-plugin-new@builtin", enabled: true }]);
  });
  const check = await f.lifecycle.refresh(d);
  assert.equal(calls, 1);
  assert.ok(!check("quota-read") && !check("account-status"));
});

test("2.1.353 qualifies without Memory registration, credentials, billing or any execution grant", async (t) => {
  const f = fixture(t);
  const d = f.candidate();
  const legacy = JSON.parse(readFileSync(new URL("../src/knowledge/claude-builds.json", import.meta.url), "utf8"));
  assert.ok(!legacy.some((b: any) => b.sha256 === d.profile.build));
  const check = await f.lifecycle.refresh(d);
  assert.ok(check("account-status") && check("quota-read"));
  const pin = async () => {
    if (!check("account-status") || !check("quota-read")) throw Error();
    return { exe: image.exe, build: { sha256: image.sha256 } };
  };
  let calls = 0;
  const verdict = await guardedDiagnostic(
    async () => "live",
    pin,
    async (checked) => {
      await checked();
      calls++;
    },
  );
  assert.equal(verdict.reason, "queue-cannot-bind-execution");
  assert.equal(calls, 1);
  assert.equal(f.registry.list({ kind: "account" }).length, 0);
  for (const op of ["create", "message", "cancel", "cleanup", "billing", "hosted-execution", "automated-review", "memory-read", "memory-contribute"] as const) {
    assert.equal(f.registry.resolve(profileQuery(d.profile, op)).status, "unknown");
    assert.equal(check(op as DiagnosticOperation), false);
  }
  const results = f.registry.list({ kind: "route-capability" });
  assert.equal(results.length, 2);
  for (const result of results) {
    const row = f.registry.history(result)[0];
    assert.equal(row.source.kind, "qualification");
    assert.ok(row.source.locator && row.evidence && row.validUntil);
    assert.ok(!JSON.stringify(row).includes(image.exe));
  }
  await f.lifecycle.refresh(f.candidate());
  assert.deepEqual(f.runs, ["status", "quota"]);
});

test("automatic upgrade, downgrade, changed bytes at the same version, rollback and removal", async (t) => {
  const { candidate, lifecycle, registry, runs } = fixture(t);
  const old = await lifecycle.refresh(candidate("2.1.346", "b"));
  const fresh = await lifecycle.refresh(candidate());
  assert.ok(!old("account-status") && fresh("quota-read"));
  await assert.rejects(lifecycle.refresh(candidate("2.1.346", "b")), /review/);
  assert.equal(fresh("account-status"), false);
  await assert.rejects(lifecycle.refresh(candidate("2.1.353", "c")), /review/);
  assert.equal(runs.length, 4);
  const restored = await lifecycle.refresh(candidate());
  assert.equal(runs.length, 6);
  assert.ok(!fresh("account-status") && restored("account-status"));
  lifecycle.invalidate(installationQuery(candidate().profile));
  assert.equal(restored("quota-read"), false);
  await lifecycle.refresh(candidate());
  const replaced = candidate();
  replaced.profile = { ...replaced.profile, installationIdentity: "replacement" };
  await lifecycle.refresh(replaced);
  assert.equal(runs.length, 10);
  assert.equal(registry.list({ kind: "route-capability" }).length, 10);
});

test("the watcher skips unopened slots, detects upgrades, coalesces checks and drains on shutdown", async (t) => {
  const f = fixture(t);
  const slot = installationQuery(f.candidate().profile);
  t.mock.timers.enable({ apis: ["setInterval"] });
  let id = "one";
  const events: string[] = [];
  const close = watchDiagnostics(
    f.db,
    slot,
    () => id,
    async (signal) => {
      events.push(id);
      if (id === "two") await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
    },
  );
  await settle();
  assert.equal(events.length, 0);
  await f.lifecycle.refresh(f.candidate());
  t.mock.timers.tick(60000);
  await settle();
  t.mock.timers.tick(60000);
  await settle();
  id = "two";
  t.mock.timers.tick(60000);
  id = "three";
  t.mock.timers.tick(60000);
  await close();
  t.mock.timers.tick(60000);
  assert.deepEqual(events, ["one", "two"]);
});

test("a failed check names the client and our own reason, never a path, a command or its output", async (t) => {
  const f = fixture(t);
  await f.lifecycle.refresh(f.candidate());
  const slot = installationQuery(f.candidate().profile);
  const lines: string[] = [];
  t.mock.method(console, "error", (line: string) => lines.push(line));
  const secret = "C:\\Users\\Someone\\private";
  const failures: [unknown, string][] = [
    [Error("Unqualified native directory."), "Unqualified native directory."],
    [Object.assign(Error(`EPERM: operation not permitted, open '${secret}'`), { code: "EPERM" }), "Unexpected failure (EPERM)."],
    [Object.assign(Error(`Command failed: powershell.exe -Command ${secret}`), { code: 1, stderr: secret }), "Unexpected failure."],
    [new SyntaxError(`Unexpected token 'x', "${secret}" is not valid JSON`), "Unexpected failure."],
    [Object.assign(Error("unrecognized"), { code: "ERR_SQLITE_ERROR" }), "Unexpected failure (ERR_SQLITE_ERROR)."],
    // Text with the shape of a reason or a code is still not one of ours.
    [Error("Private project plan."), "Unexpected failure."],
    [Object.assign(Error("unrecognized"), { code: "PRIVATE_PROJECT" }), "Unexpected failure."],
    [Object.assign(Error("unrecognized"), { code: "toString" }), "Unexpected failure."],
    [Object.assign(Error("Plain sentence."), { code: secret }), "Unexpected failure."],
    [secret, "Unexpected failure."],
  ];
  for (const [error, reason] of failures) {
    for (const [mode, name, shown] of [
      ["enrolled", undefined, "claude-native (enrolled check)"],
      ["passive", "public-name", "public-name (passive check)"],
    ] as const) {
      const close = watchDiagnostics(
        f.db,
        slot,
        () => "file",
        async () => {
          throw error;
        },
        mode,
        name,
      );
      await settle();
      await close();
      assert.deepEqual(lines.splice(0), [
        `[diagnostics] Offline verification unavailable for ${shown}: ${reason} Check the installation and review changed builds.`,
      ]);
    }
  }
});

test("a changed usage contract retires only that capability, including on rollback", async (t) => {
  const f = fixture(t);
  const a = await f.lifecycle.refresh(f.candidate());
  const b = f.candidate();
  b.checks[1].contract = "other";
  b.checks[1].run = async () => false;
  const denied = await f.lifecycle.refresh(b);
  assert.ok(a("account-status") && !a("quota-read") && denied("account-status") && !denied("quota-read"));
  assert.deepEqual(f.runs, ["status", "quota"]);
  const back = await f.lifecycle.refresh(f.candidate());
  assert.ok(back("quota-read") && !a("quota-read"));
  assert.deepEqual(f.runs, ["status", "quota", "quota"]);
});

test("expired evidence is rechecked and conflicting sources cannot revive an old pass", async (t) => {
  const f = fixture(t);
  const old = await f.lifecycle.refresh(f.candidate());
  f.tick(7 * 86400000);
  assert.ok(!old("account-status"));
  const renewed = await f.lifecycle.refresh(f.candidate());
  assert.equal(f.runs.length, 4);
  assert.ok(renewed("account-status"));
  const q = f.registry.list({ kind: "route-capability" }).find((q) => f.registry.history(q)[0].source.id.includes("account-status"))!;
  assert.equal(f.registry.history(q).length, 2);
  f.registry.observe({ ...q, value: false, source: { kind: "qualification", id: "disagreement" }, validUntil: f.now() + 1 });
  assert.equal(f.registry.resolve(q).status, "disputed");
  assert.ok(!renewed("account-status") && renewed("quota-read"));
  f.tick(1);
  assert.equal(f.registry.resolve(q).value, true);
  assert.equal((await f.lifecycle.refresh(f.candidate()))("account-status"), false);
});

test("concurrent checks share a lease across lifecycle instances, late completions cannot publish", async (t) => {
  const f = fixture(t);
  const barrier = Promise.withResolvers<boolean>();
  const a = f.candidate();
  a.checks[0].run = () => barrier.promise;
  const pending = f.lifecycle.refresh(a);
  const second = new DiagnosticLifecycle(f.db, f.now);
  await assert.rejects(second.refresh(f.candidate()), /progress/);
  const next = await second.refresh(f.candidate("2.1.354", "b"));
  barrier.resolve(true);
  await assert.rejects(pending, /changed|superseded/);
  assert.ok(next("quota-read"));
  assert.equal(f.registry.list({ kind: "route-capability" }).length, 2);
});

test("cleanup failure, lost file, clock reversal and expired lease fail closed", async (t) => {
  const f = fixture(t);
  for (const mode of ["cleanup", "changed", "expired"]) {
    let current = true;
    const d = f.candidate();
    d.current = () => current;
    d.checks[0].run = async () => {
      if (mode === "cleanup") throw Error("teardown");
      if (mode === "changed") current = false;
      if (mode === "expired") f.tick(121000);
      return true;
    };
    await assert.rejects(f.lifecycle.refresh(d));
    assert.equal(f.registry.list({ kind: "route-capability" }).length, 0);
  }
  await f.lifecycle.refresh(f.candidate());
  f.tick(-100);
  await assert.rejects(f.lifecycle.refresh(f.candidate()));
});

test("other providers, installations and destinations cannot borrow a result", async (t) => {
  const f = fixture(t);
  await f.lifecycle.refresh(f.candidate());
  for (const changed of [{ provider: "different" }, { installation: "different" }, { destination: "different" }]) {
    const d = f.candidate();
    d.profile = { ...d.profile, ...changed };
    await f.lifecycle.refresh(d);
  }
  assert.equal(f.runs.length, 8);
  const d: DiagnosticCandidate = f.candidate();
  d.checks[0].operation = "message" as DiagnosticOperation;
  await assert.rejects(f.lifecycle.refresh(d));
});

test("reject material authentication, permission, surface or billing changes and unverifiable origins", () => {
  for (const delta of [{ publisher: "Unknown" }, { product: "Unrelated" }, { version: "1.2.3-beta" }, { exe: "PATH" }])
    assert.throws(() => claudeCandidate({ ...image, ...delta }));
  for (const delta of [{ loggedIn: true }, { apiProvider: "proxy" }, { authMethod: "apikey" }, { forcedLoginMethod: null }, { tools: ["shell"] }])
    assert.equal(signedOutResult("account-status", response({ ...status, ...delta }, 1)), false);
  for (const delta of [{ total_cost_usd: 1 }, { total_api_duration_ms: 1 }, { model_usage: { model: 1 } }, { total_lines_added: 1 }]) {
    const m = usage();
    Object.assign(m.response.response.session, delta);
    assert.equal(signedOutResult("quota-read", response(m)), false);
  }
  for (const extra of ["permission_request", "tool_use", "user", "assistant"]) {
    const output = JSON.stringify({ type: extra }) + "\n" + JSON.stringify(usage());
    assert.equal(signedOutResult("quota-read", { code: 0, output }), false);
  }
  assert.equal(signedOutResult("quota-read", { code: 0, output: "invalid" }), false);
});
