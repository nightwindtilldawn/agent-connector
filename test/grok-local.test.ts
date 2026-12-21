import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { startLocalGrok } from "../src/grok-local.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { managedGrokSession, scriptedGrokSession } from "../src/messaging/integrations/grok-acp.ts";
import { Requests } from "../src/requests.ts";

test("Trusted Local sends a generated marker, never the owner's command or an attached file", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  let approved = true;
  const input = new PassThrough(),
    output = new PassThrough();
  const sent: string[] = [];
  const reply = (message: object) => output.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  input.on("data", (data) => {
    const { method, id, params } = JSON.parse(data.toString());
    if (method) sent.push(method);
    if (method === "initialize") reply({ id, result: { protocolVersion: 1 } });
    if (method === "session/new") {
      assert.deepEqual(params.mcpServers, []);
      reply({ id, result: { sessionId: "fresh" } });
    }
    if (method === "session/prompt") {
      assert.deepEqual(params.prompt, [{ type: "text", text: "Offline text check " + params._meta.promptId }]);
      assert.doesNotMatch(data.toString(), /owner-fixture/);
    }
  });
  const args = { input, output, workspace: process.cwd(), db, localCheck: () => approved };
  await assert.rejects(managedGrokSession(args), /cannot attach/);
  await assert.rejects(scriptedGrokSession({ ...args, requests: new Requests() }), /cannot attach/);
  await assert.rejects(scriptedGrokSession({ ...args, checkpoint() {} }), /cannot attach/);
  await assert.rejects(scriptedGrokSession({ ...args, beforeTurn: async () => undefined }), /cannot attach/);
  assert.deepEqual(sent, []);
  const { integration, close } = await scriptedGrokSession(args);
  t.after(close);
  const row = () => integration.workbench!.list!(1)[0];
  const id = row().sessionId;
  const command = "/owner-fixture @owner-fixture";
  assert.ok("id" in (await integration.replies!.send(id, command)));
  assert.equal(integration.workbench!.conversation!(id, 1)?.[0].text, command);
  assert.deepEqual(sent, ["initialize", "session/new", "session/prompt"]);
  approved = false;
  assert.equal(row().state, "closed");
  assert.equal(sent.at(-1), "session/cancel");
  approved = true;
  assert.ok("error" in (await integration.replies!.send(id, "stale")));
  assert.equal(sent.length, 4);
});

test("Trusted Local refuses missing consent, recovery, unchecked billing and unpinned programs before enrollment", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const options = {
    db,
    dataDir: process.cwd(),
    workspace: process.cwd(),
    executable: import.meta.filename,
    integrations: new Integrations(),
    requests: new Requests(),
    changed() {},
    authorized: () => false,
  };
  const denied = startLocalGrok(options);
  await assert.rejects(denied.ready, /no longer approved/);
  assert.equal(denied.key(), undefined);
  await denied.stop();
  denied.release();
  assert.throws(() => startLocalGrok({ ...options, recover: {} as never }), /start fresh/);
  if (process.platform !== "win32") return;
  const authorized = () => true;
  await assert.rejects(startLocalGrok({ ...options, authorized }).ready, /billing check/);
  const integrations = new Integrations({ billing: new Billing(db) });
  await assert.rejects(startLocalGrok({ ...options, authorized, integrations }).ready, /pinned/);
  assert.equal(integrations.get("grok-acp"), undefined);
});
