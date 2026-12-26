import "./empty-homes.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, test } from "node:test";
import { AgentAccess } from "../src/messaging/access.ts";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { BindLimiter, Grants } from "../src/messaging/grants.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { Messenger } from "../src/messaging/messenger.ts";
import { PolicyStore } from "../src/messaging/policy.ts";
import { Projects } from "../src/messaging/projects.ts";
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { Engine } from "../src/engine.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { freePort, wb, WORKBENCH_INSTANCE, WORKBENCH_KEY } from "./workbench-client.ts";
import { askAboutTempDrive } from "./temp-drive.ts";

before(askAboutTempDrive);

const path = "/api/v1/workbench/native-sessions";

test("only the desktop owner lists models, and a session opens only with one that was listed", { skip: process.platform !== "win32" }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-models-http-")));
  const db = openDb(":memory:");
  const port = await freePort();
  const origin = "http://127.0.0.1:" + port;
  const opened: unknown[] = [];
  let reads = 0;
  let refuseReview = false;
  const integrations = new Integrations({ billing: new Billing(db) }).register({
    id: "synthetic",
    billing: { providerManaged: true, note: "Synthetic" },
    replies: { send: () => ({ error: "no prompt" }), status: () => undefined },
    workbench: {
      nativeStart: {
        note: "Blank session",
        unavailable: () => undefined,
        async models() {
          reads++;
          return { models: [{ id: "deep-1", name: "Deep" }], current: () => true };
        },
        async review(_root, _model, recheck) {
          recheck();
          if (refuseReview) throw Error("The synthetic settings changed.");
          return { rows: [{ label: "Files", value: "Read only" }], key: "private-key" };
        },
        async open(_root, name, recheck, model, retained) {
          recheck();
          opened.push([name, model, retained]);
          return "thread";
        },
      },
    },
  });
  const projects = new Projects(db);
  assert.ok(projects.register(root).ok);
  const access = new AgentAccess(db);
  const policy = new PolicyStore(root);
  const server = startServer({
    db,
    port,
    engine: new Engine(db, []),
    requests: new Requests(),
    integrations,
    webDir: root,
    dataDir: root,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
    messaging: {
      projects,
      access,
      policy,
      tools: new AgentTools(),
      grants: new Grants(),
      bindLimiter: new BindLimiter(),
      messenger: new Messenger(db, integrations, { projects, access, policy: () => policy.get() }),
      agentKey: () => "synthetic",
    },
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  await once(server, "listening");
  const call = async (body: object, to = path, browser?: Record<string, string>) => {
    const init = { method: "POST", headers: { origin, "content-type": "application/json", ...browser }, body: JSON.stringify(body) };
    const response = await fetch(origin + to, browser ? init : wb(init));
    return { status: response.status, headers: response.headers, body: await response.json() };
  };
  const rule = { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };
  assert.equal((await call({ revision: 0, provider: "synthetic", rule, acceptProviderBilling: true }, "/api/v1/billing")).status, 200);
  const preview = async (): Promise<string> => (await call({ action: "preview", project: root })).body.token;
  const list = (token: string, browser?: Record<string, string>) => call({ action: "models", token, id: "synthetic" }, path, browser);
  const create = (token: string, model?: unknown, review?: unknown) => call({ action: "create", token, id: "synthetic", name: "New", model, review });
  const review = (token: string, browser?: Record<string, string>) => call({ action: "review", token, id: "synthetic", model: "deep-1" }, path, browser);

  const bind = "a".repeat(64);
  const { code } = (await call({}, "/api/v1/workbench/pair-codes")).body;
  const pair = await call({ code, bind }, "/api/v1/workbench/pair", {});
  const browser = { cookie: pair.headers.get("set-cookie")!.split(";")[0], "x-workbench-bind": bind };
  const token = await preview();
  assert.equal((await list(token, browser)).status, 403);
  assert.equal((await list(token, {})).status, 401);
  assert.equal((await list("missing")).status, 409);
  assert.equal(reads, 0);

  assert.deepEqual((await list(token)).body, { models: [{ id: "deep-1", name: "Deep" }] });
  assert.equal((await create(token, 7)).status, 400);
  assert.equal((await create(token, "deep-1", 7)).status, 400);
  assert.equal((await review(token, browser)).status, 403);
  assert.equal((await review("missing")).status, 409);
  const { status, body } = await review(token);
  assert.deepEqual([status, body], [200, { id: body.id, rows: [{ label: "Files", value: "Read only" }] }]);
  assert.equal((await create(token, "deep-1", body.id)).status, 200);
  assert.equal((await list(token)).status, 409);
  for (const model of ["deep-1", "other", ""]) {
    const refused = await create(await preview(), model);
    assert.deepEqual([refused.status, refused.body.code], [409, "not-started"]);
  }
  assert.equal((await create(await preview())).status, 200);
  assert.deepEqual(opened, [
    ["New", "deep-1", "private-key"],
    ["New", undefined, undefined],
  ]);
  assert.equal(reads, 1);
  const retry = await preview();
  await list(retry);
  const previous = await review(retry);
  assert.equal(previous.status, 200);
  refuseReview = true;
  assert.equal((await review(retry)).status, 409);
  assert.equal((await create(retry, "deep-1", previous.body.id)).body.code, "not-started");
  assert.equal(opened.length, 2);
  const fallback = await preview();
  await list(fallback);
  assert.equal((await review(fallback)).status, 409);
  assert.equal((await create(fallback)).status, 200);
  assert.deepEqual(opened.at(-1), ["New", undefined, undefined]);
});
