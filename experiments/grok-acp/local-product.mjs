// Opt-in exercise of the real offline runtime. The synthetic owner, billing
// policy and selected folder exist only in this disposable check.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Billing } from "../../src/billing.ts";
import { openDb } from "../../src/db.ts";
import { grokLaunchers } from "../../src/grok-profiles.ts";
import { Registry } from "../../src/registry/registry.ts";
import { Integrations } from "../../src/messaging/integration.ts";
import { Requests } from "../../src/requests.ts";

const [, , executable] = process.argv;
assert.ok(process.platform === "win32" && executable);
const db = openDb(":memory:");
const billing = new Billing(db);
const integrations = new Integrations({ billing });
const base = realpathSync(tmpdir());
const workspace = mkdtempSync(join(base, "ac-label-"));
const { isolated, local: launch } = await grokLaunchers({
  dataDir: workspace,
  db,
  integrations,
  executable,
  requests: new Requests(),
  changed() {},
}, new Registry(db));
const revision = () => launch.view(true).profile.revision;
async function until(predicate) {
  const end = Date.now() + 18000;
  while (!predicate() && Date.now() < end) await wait(30);
  assert.ok(predicate(), "Expected runtime state was not observed");
}
try {
  const initial = revision();
  assert.equal(launch.view(true).profile.capabilities.create.qualification,"unknown");
  assert.equal(launch.view(true).profile.canCheck,true);
  await launch.decide({revision:initial,check:true});
  assert.equal(launch.view(true).profile.consented,false);
  assert.equal(launch.view(true).profile.canCheck,false);
  assert.equal(launch.view(true).profile.capabilities.create.qualification,"confirmed");
  await assert.rejects(launch.decide({revision:initial,check:true}),/Review/);
  const first = revision();
  await assert.rejects(launch.open(workspace, first), /Review/);
  await launch.decide({ revision: first, accept: true, options: { collaboration: false, gracefulRecovery: false, crashRecovery: false } });
  await assert.rejects(launch.open(workspace, first), /Review/);
  const key = await launch.open(workspace, revision());
  assert.equal(await launch.open(workspace, revision()), key);
  await assert.rejects(isolated.open(workspace), /other execution profile/);
  const agent = integrations.get("grok-acp");
  const row = () => agent.workbench.list(1)[0];
  const id = row().sessionId;
  assert.ok(agent.workbench.desktopOnly);
  assert.ok(!agent.sessions && !agent.delivery && !agent.tools && !agent.identity);
  assert.equal(row().cwd, workspace);
  const send = () => agent.replies.send(id, "Synthetic owner text");
  assert.equal(agent.workbench.footer(row()).kind, "readonly");
  assert.ok("error" in (await send()));
  const rule = { mode: "strict", sources: [], taskCents: 0, monthlyCents: 0, stopPercent: 80 };
  assert.equal(billing.change({ kind: "user" }, { provider: "grok-local", revision: billing.view([agent]).revision, rule }, [agent]), undefined);
  assert.equal(agent.workbench.footer(row()).kind, "composer");
  assert.ok("id" in (await send()));
  await until(() => row().state === "idle");
  const messages = () => agent.workbench.conversation(id, 10);
  assert.equal(messages()[0].text, "Synthetic owner text");
  assert.match(messages()[1].text, /scripted reply/);
  assert.ok("id" in (await send()));
  await until(() => messages().length === 4);
  const stop = await agent.interrupt.request(id);
  assert.ok("id" in stop);
  await until(() => agent.interrupt.status(id, stop.id)?.state === "stopped");
  assert.ok("id" in (await send()));
  await launch.decide({ revision: revision(), accept: false });
  assert.equal(launch.view(true).session, null);
  assert.equal(launch.view(true).profile.consented, false);
  assert.ok("error" in (await send()));
  const totals = billing.view([agent]).providers[0];
  assert.equal(totals.charged + totals.reserved, 0);
  assert.deepEqual(readdirSync(workspace), []);
} finally {
  await launch.shutdown();
  await isolated.shutdown();
  db.close();
  assert.ok(realpathSync(workspace) === workspace && dirname(workspace) === base);
  rmSync(workspace, { recursive: true, force: true });
}
assert.equal(integrations.get("grok-acp"), undefined);
console.log("Offline launch, owner exchange, streamed Stop, revocation and cleanup passed.");
