// Opt-in exercise of the real offline runtime. The synthetic owner, billing
// policy and selected folder exist only in this disposable check.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Billing } from "../../src/billing.ts";
import { openDb } from "../../src/db.ts";
import { startLocalGrok } from "../../src/grok-local.ts";
import { Integrations } from "../../src/messaging/integration.ts";
import { Requests } from "../../src/requests.ts";

const [, , executable] = process.argv;
assert.ok(process.platform === "win32" && executable);
const db = openDb(":memory:");
const billing = new Billing(db);
const integrations = new Integrations({ billing });
const base = realpathSync(tmpdir());
const workspace = mkdtempSync(join(base, "ac-label-"));
let approved = true;
const launch = startLocalGrok({
  workspace,
  dataDir: workspace,
  db,
  integrations,
  executable,
  requests: new Requests(),
  authorized: () => approved,
  changed() {},
});
async function until(predicate) {
  const end = Date.now() + 18000;
  while (!predicate() && Date.now() < end) await wait(30);
  assert.ok(predicate(), "Expected runtime state was not observed");
}
try {
  await launch.ready;
  const agent = integrations.get("grok-acp");
  const row = () => agent.workbench.list(1)[0];
  const id = row().sessionId;
  assert.ok(agent.workbench.desktopOnly);
  assert.ok(!agent.sessions && !agent.delivery && !agent.tools && !agent.identity);
  assert.equal(row().cwd, workspace);
  const send = () => agent.replies.send(id, "Synthetic owner text");
  assert.ok("error" in (await send()));
  const rule = { mode: "strict", sources: [], taskCents: 0, monthlyCents: 0, stopPercent: 80 };
  assert.equal(billing.change({ kind: "user" }, { provider: "grok-local", revision: billing.view([agent]).revision, rule }, [agent]), undefined);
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
  approved = false;
  await until(() => launch.ended());
  assert.ok("error" in (await send()));
  const totals = billing.view([agent]).providers[0];
  assert.equal(totals.charged + totals.reserved, 0);
  assert.deepEqual(readdirSync(workspace), []);
} finally {
  await launch.stop();
  launch.release();
  db.close();
  assert.ok(realpathSync(workspace) === workspace && dirname(workspace) === base);
  rmSync(workspace, { recursive: true, force: true });
}
assert.equal(integrations.get("grok-acp"), undefined);
console.log("Offline launch, owner exchange, streamed Stop, revocation and cleanup passed.");
