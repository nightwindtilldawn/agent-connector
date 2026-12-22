import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { clientAdapters } from "../src/agents/client-adapters.ts";
import { Billing } from "../src/billing.ts";
import { inspectClient } from "../src/client-compatibility.ts";
import { ClaudeChannel } from "../src/claude-channel.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { antigravityIntegration, scriptedDesktop } from "../src/messaging/integrations/antigravity.ts";
import { sample } from "./fixtures/sample-client.ts";

const desktop = "antigravity-desktop";
const owner = { kind: "user" } as const;
const delegated = { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };

test("Desktop passive diagnostics follow image replacement without qualifying execution, ACP or billing", async (t) => {
  const f = sample(t);
  const adapter = { ...clientAdapters.find((a) => a.channel === desktop)!, locate: async () => f.machine.file };
  f.machine.file = "C:\\mock\\language_server.exe";
  const inspect = (digest?: string) => inspectClient(f.db, adapter, f.signal.signal, digest, f.checks);
  await assert.rejects(inspect(), /Unverified/);
  f.machine.publisher = "Google LLC";
  const first = await inspect();
  assert.equal(first.stageIntegrity, true);
  assert.equal(first.isolatedVersion, null);
  await assert.rejects(inspect(first.sha256), /authorization/);
  f.machine.id = "replacement";
  f.machine.sha = "d".repeat(64);
  const second = await inspect();
  assert.notEqual(second.identity, first.identity);
  assert.equal(f.counts.stage, 2);
  assert.equal(f.counts.runs, 0);
  assert.equal(f.registry.list({ kind: "account" }).length, 0);
  const operations = f.registry.list({ kind: "route-capability" }).map((q) => f.registry.history(q)[0].source.id);
  assert.deepEqual(new Set(operations), new Set(["isolated/image-x64/1", "isolated/stage-integrity/1"]));
  f.machine.current = false;
  await assert.rejects(inspect());
});

function fixture(t: TestContext) {
  const { db } = sample(t);
  const policy = new Billing(db);
  const sent: string[] = [];
  const scope = { current: (id: string): boolean => id === "one" };
  const integration = scriptedDesktop(
    db,
    {
      send(id, text) {
        sent.push(text);
        return { id };
      },
      status: () => undefined,
    },
    (id) => scope.current(id),
  );
  const acp = { id: "antigravity-acp", billing: { provider: "antigravity", providerManaged: true, ownerLaunch: true } } as const;
  const integrations = new Integrations({ billing: policy }).register(integration).register(acp);
  const all = integrations.all();
  const change = (provider: string, enabled: boolean) =>
    assert.equal(
      policy.change(
        owner,
        {
          revision: policy.view(all).revision,
          provider,
          rule: enabled ? delegated : null,
          ...(enabled && { acceptProviderBilling: true }),
        },
        all,
      ),
      undefined,
    );
  const route = integrations.get("antigravity")!;
  const send = (id = "one") => route.replies!.send(id, "hello");
  return { db, policy, route, acp, integrations, scope, change, send, sent };
}

test("Desktop is owner reply only and the ordinary engine has no opt-in", async (t) => {
  const f = fixture(t);
  f.change(desktop, true);
  const ordinary = f.policy.guard(antigravityIntegration(new ClaudeChannel("unused")));
  for (const i of [ordinary, f.route]) {
    assert.ok(i.replies);
    for (const key of ["identity", "sessions", "delivery", "tools", "interrupt", "projectTrust"] as const) assert.equal(i[key], undefined);
    assert.equal(i.workbench?.nativeStart, undefined);
  }
  assert.equal(ordinary.billing?.providerManaged, undefined);
  assert.ok("error" in (await ordinary.replies!.send("one", "hello")));
  assert.equal(f.route.workbench?.desktopOnly, true);
  assert.ok(f.policy.admitQueue(desktop, "delivery", f.route.billing!));
  assert.ok(f.policy.admitQueue(desktop, "question", f.route.billing!));
  assert.ok("error" in (await f.send("other")));
  assert.equal(f.sent.length, 0);
});

test("Desktop and ACP require independent overrides, fresh authorization and an unchanged revision", async (t) => {
  const f = fixture(t);
  const acpReady = () => f.policy.providerReady("antigravity", f.acp.billing);
  for (const mode of ["strict", "monitored", "subscription"]) {
    const all = f.integrations.all();
    assert.equal(
      f.policy.change(
        owner,
        {
          revision: f.policy.view(all).revision,
          provider: null,
          rule: { mode, monthlyCents: 100, taskCents: 60, stopPercent: 80, sources: ["credits"] },
          ...(mode === "monitored" && { acceptOvershoot: true }),
        },
        all,
      ),
      undefined,
    );
    assert.ok("error" in (await f.send()));
  }
  f.change("antigravity", true);
  assert.ok(acpReady());
  assert.ok("error" in (await f.send()));
  f.change("antigravity", false);
  f.change(desktop, true);
  assert.equal(acpReady(), false);
  assert.ok("id" in (await f.send()));
  f.scope.current = () => false;
  assert.ok("error" in (await f.send()));
  f.scope.current = () => {
    f.change(desktop, false);
    f.change(desktop, true);
    return true;
  };
  assert.ok("error" in (await f.send()));
  assert.deepEqual(f.sent, ["hello"]);
});
