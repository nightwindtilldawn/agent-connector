// A disposable Claude Agent rehearsal. No provider, credential, project or real tool.
import { setTimeout as delay } from "node:timers/promises";
import { Billing } from "../../src/billing.ts";
import type { Statement } from "../../src/billing-statements.ts";
import { openDb } from "../../src/db.ts";
import { Registry } from "../../src/registry/registry.ts";
import { dimensions, offlineSession, sampleRoute } from "./session.ts";

const db = openDb(":memory:");
const version = "scripted-v1", account = "demo";
const registry = new Registry(db);
const billing = new Billing(db);
const route = [{ id: sampleRoute }];
for (const query of dimensions(version, account)) {
  registry.observe({ ...query, value: true, source: { kind: query.field === "entitlement" ? "reader" : "qualification", id: "synthetic" } });
}
registry.promote("synthetic");
const error = billing.change({ kind: "user" }, {
  provider: sampleRoute, revision: billing.view(route).revision, acceptOvershoot: true,
  rule: { mode: "monitored", sources: ["api"], taskCents: 10, monthlyCents: 100, stopPercent: 80 },
}, route);
if (error) throw Error(error);

let snapshot: Statement | undefined;
const agent = offlineSession(db, version, account, () => true, (_, report) => {
  report({ input: 100, output: 50 });
}, { intervalMs: 1000, async read() { return snapshot ? [snapshot] : []; } });

function show(step: string) {
  const { billing: { gateway, reserved, pending } } = agent.state();
  console.log(step, {
    estimatedUSD: (gateway!.estimatedMicros / 1_000_000).toFixed(2),
    sampleStatementUSD: gateway!.providerCents === null ? "pending" : (gateway!.providerCents / 100).toFixed(2),
    budgetUsedUSD: (gateway!.budgetCents / 100).toFixed(2),
    reservedUSD: (reserved / 100).toFixed(2), pending, paused: gateway!.paused,
  });
}
try {
  for (const allow of [true, false]) {
    const result = await (allow ? agent.open() : agent.next());
    if ("error" in result) throw Error(result.error);
    await agent.decide(agent.state().approval!, allow);
    if (!agent.state().finished) throw Error("Measurement incomplete.");
    show(allow ? "Approved the first follow-up" : "Declined the second follow-up");
  }
  const through = Date.now();
  const month = new Date(through).toISOString().slice(0,7);
  for (const [revision, cents] of [8, 60, 6].entries()) {
    snapshot = { provider: sampleRoute, account, month, currency: "USD", through, revision, cents };
    const deadline = Date.now()+5000;
    while (agent.state().billing.gateway?.providerCents !== cents) {
      if (Date.now() >= deadline) throw Error("The scheduled comparison did not arrive.");
      await delay(50);
    }
    show("Synthetic statement "+(revision+1));
  }
} finally {
  agent.close();
  db.close();
}
