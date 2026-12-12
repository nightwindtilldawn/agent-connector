// Who may call what (docs/operation-authorization.md), over a real server with each credential the engine gives out.
import { APP_BEARER, freePort, WORKBENCH_KEY, WORKBENCH_INSTANCE } from "./workbench-client.ts";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// The integrations look for agents' own folders: give them empty ones, never this machine's.
const home = mkdtempSync(join(tmpdir(), "ac-operations-home-"));
for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "GROK_BOT_DIR", "DSH_HOME", "AGENT_CONNECTOR_DATA"]) process.env[name] = join(home, name);
process.env.AGENT_CONNECTOR_NO_CODEX_TRUST = "1"; // never start the real Codex
const { openDb } = await import("../src/db.ts");
const { Engine } = await import("../src/engine.ts");
const { Requests } = await import("../src/requests.ts");
const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
const { startServer } = await import("../src/server.ts");
const { readServerFile } = await import("../src/server-file.ts");

const hex = (n: number) => randomBytes(n).toString("hex");
const binds = { revision: hex(20), protocol: hex(32), bundle: hex(32) };
const CASE = "case-attempt.case-2.attempt-1";
const STEPS = ["task.B.preparer", "task.B.receiver"];

test("operations: over HTTP, only the desktop app approves, a browser can only take away, and agents reach nothing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-operations-http-"));
  const db = openDb(":memory:");
  const port = await freePort();
  const server = startServer({
    ...{ db, port, dataDir: dir, integrations: workbenchIntegrations(db), engine: new Engine(db, []), requests: new Requests() },
    ...{ webDir: dir, workbenchKey: WORKBENCH_KEY, instance: WORKBENCH_INSTANCE },
  });
  await new Promise((ok) => server.once("listening", ok));
  const base = `http://127.0.0.1:${port}`;
  const post = async (path: string, body: unknown, headers: Record<string, string>) => {
    const res = await fetch(base + path, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: (await res.json()) as any };
  };
  try {
    const hook = { "x-hook-key": readServerFile(dir)?.hookKey as string };
    const app = { authorization: APP_BEARER };
    // A browser signs in the way `npm run open` does it: with a code the app's bearer can ask for.
    const bind = hex(32);
    const { code } = (await post("/api/v1/workbench/pair-codes", {}, app)).body;
    const paired = await fetch(`${base}/api/v1/workbench/pair`, { method: "POST", headers: { origin: base }, body: JSON.stringify({ code, bind }) });
    const browser = { origin: base, cookie: (paired.headers.get("set-cookie") as string).split(";")[0], "x-workbench-bind": bind };
    const ASK = "/api/v1/operations/requests";
    const DECIDE = "/api/v1/operations/decisions";
    const secret = hex(32);
    const body = { operation: "r1-execution", scope: { uses: [CASE], binds }, secretHash: createHash("sha256").update(secret).digest("hex") };
    for (const wrong of [{}, app, browser, { "x-agent-key": hex(32) }] as Array<Record<string, string>>)
      assert.equal((await post(ASK, body, wrong)).status, 403);
    const asked = await post(ASK, body, hook);
    assert.equal(asked.status, 200);
    const { id, operation, digest } = asked.body;
    const decision = (action: string) => ({ action, request: id, operation, digest });
    // The requester's credentials decide nothing.
    for (const wrong of [{}, hook, { ...hook, "x-operation-secret": secret }, { "x-agent-key": hex(32) }] as Array<Record<string, string>>)
      for (const action of ["approve", "decline", "revoke"]) assert.equal((await post(DECIDE, decision(action), wrong)).status, 401);
    const own = { ...hook, "x-operation-secret": secret };
    assert.equal((await post(`${ASK}/${id}/step`, { use: CASE, step: STEPS[0] }, own)).body.code, "request-pending");
    // A browser sees it, and can't approve it.
    const seen = (await (await fetch(`${base}/api/v1/operations`, { headers: browser })).json()) as any;
    assert.equal(seen.canApprove, false);
    assert.equal(seen.open[0].id, id);
    const refused = await post(DECIDE, decision("approve"), browser);
    assert.deepEqual([refused.status, refused.body.code], [409, "approve-in-the-app"]);
    assert.equal(db.prepare("SELECT reason FROM audit_log WHERE action = 'operation-approve'").get()?.reason, "approve-in-the-app");
    for (const action of [["approve"], ["decline"], "Approve", null]) assert.equal((await post(DECIDE, { ...decision("x"), action }, app)).status, 400);
    assert.equal(((await (await fetch(`${base}/api/v1/operations`, { headers: app })).json()) as any).canApprove, true);
    assert.equal((await post(DECIDE, decision("approve"), app)).body.result.state, "approved");
    assert.equal((await post(`${ASK}/${id}/step`, { use: CASE, step: STEPS[0] }, hook)).body.code, "unknown-request");
    // Two callers race for one step: one is recorded.
    const raced = await Promise.all([0, 1, 2, 3].map(() => post(`${ASK}/${id}/step`, { use: CASE, step: STEPS[0] }, own)));
    assert.deepEqual(raced.map((r) => r.status).sort(), [200, 409, 409, 409]);
    assert.equal((await post(DECIDE, decision("revoke"), browser)).body.result.state, "revoked");
    assert.equal((await post(`${ASK}/${id}/step`, { use: CASE, step: STEPS[1] }, own)).body.code, "request-revoked");
    const view = (await post(`${ASK}/${id}/view`, {}, own)).body;
    assert.equal(view.steps.length, 1);
    assert.equal(JSON.stringify(view).includes(body.secretHash), false, "the secret's hash is never served");
  } finally {
    server.close();
    server.closeAllConnections();
    db.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});
