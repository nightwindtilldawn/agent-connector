// Development coordination and deployments as the engine serves them (src/development/api.ts), put together by
// src/compose.ts: what a browser may do and what only the desktop app may, and that an approval is for one plan the
// engine finds on record. The repository, the installation and both databases are the test's own.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { planDeployment } from "../src/deployment/plan.ts";
import { scopeOf } from "../src/deployment/host.ts";
import { DeploymentsPage } from "../src/deployment/page.ts";
import { recordRun } from "../src/deployment/engine.ts";
import { DeploymentHistory } from "../src/deployment/history.ts";
import { installed } from "./deployment-app.ts";
import { ending, lines, Repo } from "./development-repo.ts";
import { tempDir } from "./temp-dir.ts";
import { APP_BEARER, serveWorkbench } from "./workbench-client.ts";

// The integrations look for agents' own folders: give them empty ones, never this machine's.
const home = mkdtempSync(join(tmpdir(), "ac-development-home-"));
for (const name of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "GROK_BOT_DIR", "DSH_HOME", "AGENT_CONNECTOR_DATA"]) process.env[name] = join(home, name);
process.env.AGENT_CONNECTOR_NO_CODEX_TRUST = "1"; // never start the real Codex
after(() => rmSync(home, { recursive: true, force: true }));
const { composeEngine } = await import("../src/compose.ts");
const { workbenchIntegrations } = await import("../src/messaging/integrations/index.ts");
const { readServerFile } = await import("../src/server-file.ts");

const hex = (n: number) => randomBytes(n).toString("hex");

async function served(t: TestContext, deployments?: (dataDir: string) => DeploymentsPage) {
  const scope = ending(t);
  const dataDir = tempDir(scope, "ac-dev-http-");
  const parts = composeEngine({ ledger: join(dataDir, "ledger.db"), dataDir, agents: [], integrations: (db) => workbenchIntegrations(db) });
  scope.after(() => parts.db.close());
  const { server, base } = await serveWorkbench({ ...parts, dataDir, ...(deployments && { deployments: deployments(dataDir) }) });
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const call = async (path: string, headers: Record<string, string>, body?: unknown) => {
    const res = await fetch(`${base}/api/v1/${path}`, { headers, ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }) });
    return { status: res.status, body: (await res.json()) as any };
  };
  const app = { authorization: APP_BEARER };
  const bind = hex(32);
  const { code } = (await call("workbench/pair-codes", app, {})).body;
  const paired = await fetch(`${base}/api/v1/workbench/pair`, { method: "POST", headers: { origin: base }, body: JSON.stringify({ code, bind }) });
  const browser = { origin: base, cookie: paired.headers.get("set-cookie")!.split(";")[0]!, "x-workbench-bind": bind };
  const hook = { "x-hook-key": readServerFile(dataDir)!.hookKey };
  return { scope, dataDir, parts, call, app, browser, hook };
}
const SETTINGS = { mode: "coordinate", checks: [{ id: "same", label: "Same", command: "node -e 0", minutes: 1 }] };

test("the commands an integration runs come only from the desktop app, for a project with a repository", async (t) => {
  const { scope, parts, call, app, browser, hook } = await served(t);
  const repo = new Repo(scope, { "src/a.txt": lines(), "src/b.txt": lines() });
  const save = { project: repo.path, settings: SETTINGS, revision: 0 };
  for (const nobody of [{}, hook, { "x-agent-key": hex(32) }] as Array<Record<string, string>>)
    for (const [path, body] of [["development"], ["deployments"], ["development/settings", save]] as Array<[string, unknown?]>)
      assert.equal((await call(path, nobody, body)).status, 401);
  assert.equal((await call("development/settings", browser, save)).status, 403);
  assert.equal(parts.development.projects.of(repo.path).mode, "off");
  const plain = join(repo.root, "plain");
  mkdirSync(plain);
  assert.equal((await call("development/settings", app, { ...save, project: plain })).status, 409);
  assert.equal((await call("development/settings", app, { ...save, project: repo.path.toLowerCase() })).status, 409, "only by its own name");
  assert.equal((await call("development/settings", app, save)).body.result.revision, 1);
  assert.equal((await call("development/settings", app, save)).body.code, "stale");
  assert.deepEqual((await call("development", browser)).body.projects, [
    { project: repo.path, branches: 0, conflicts: 0, failures: 0, integration: null, waiting: 0 },
  ]);
  repo.branch("one", { "src/a.txt": lines({ 5: "one" }) });
  repo.branch("two", { "src/a.txt": lines({ 5: "two" }) });
  await parts.development.pass();
  const view = (await call(`development?project=${encodeURIComponent(repo.path)}`, browser)).body;
  assert.deepEqual([view.canChange, view.branches.length, view.overlaps[0].kind, view.trouble], [false, 2, "conflict", null]);
  // Integrating runs what the owner wrote already, so a browser may start and stop it.
  const started = await call("development/integrations", browser, { action: "start", project: repo.path, branches: ["one"] });
  assert.equal(started.body.result.state, "merging");
  await parts.development.integrations.settled(repo.path);
  assert.equal((await call("development", app)).body.projects[0].integration, "passed");
  assert.equal((await call("development/integrations", browser, { action: "start", project: repo.path, branches: ["none"] })).status, 409);
  assert.equal((await call("development/resolutions", browser, { id: "dr-none", approve: true, commit: hex(20) })).status, 403);
  assert.equal((await call("development/resolutions", browser, { id: "dr-none", approve: false, commit: hex(20) })).body.code, "unknown");
  assert.equal((await call("deployments", app)).status, 404, "this engine was given no history");
});

test("a deployment is approved for one plan on record, in the desktop app, and is on the page", async (t) => {
  const a = installed(t);
  await a.host.start();
  a.write("before");
  const run = await recordRun(a.dataDir, a.folder);
  a.scope.after(() => run.history!.close());
  const { call, app, browser, hook } = await served(t, () => new DeploymentsPage(() => run, a.dataDir, a.folder));

  const now = (await call("deployments", browser)).body;
  assert.deepEqual([now.now.version.commit, now.deployments[0].kind, now.deployments[0].by, now.trouble], [a.versions.one, "first", { kind: "unknown" }, null]);
  assert.equal((await call("deployments/plans", browser, { to: a.versions.two })).status, 403);
  const plan = (await call("deployments/plans", app, { to: a.versions.two })).body;
  assert.deepEqual([plan.kind, plan.body.schema, plan.body.blockers], ["deployment", { now: 1, after: 2 }, []]);
  assert.match(plan.command, new RegExp(`carry ${plan.id}$`));
  assert.equal((await call(`deployments/plans?plan=${plan.digest}`, browser)).body.id, plan.id);
  assert.equal((await call("deployments/plans", app, { to: "no-such-branch" })).body.error, "There is no such commit here.");

  const ask = (scope: unknown, operation = "deployment") =>
    call("operations/requests", hook, { operation, scope, secretHash: createHash("sha256").update("s".repeat(64)).digest("hex") });
  const scope = scopeOf(a.history.planned(plan.id)!);
  assert.equal((await ask({ ...scope, binds: { ...scope.binds, plan: hex(32) } })).body.code, "unknown-plan");
  assert.equal((await ask({ ...scope, binds: { ...scope.binds, revision: hex(20) } })).body.code, "another-plan");
  assert.equal((await ask(scope, "restoration")).body.code, "unknown-use");
  const blocked = await planDeployment(a.history, a.ask, a.versions.one);
  assert.equal((await ask(scopeOf(blocked))).body.code, "plan-is-blocked");
  const { id, operation, digest } = (await ask(scope)).body;
  const approve = { action: "approve", request: id, operation, digest };
  assert.equal((await call("operations/decisions", browser, approve)).body.code, "approve-in-the-app");
  assert.equal((await call("operations/decisions", app, approve)).body.result.state, "approved");

  const first = now.deployments[0].id;
  const words = { deployment: first, by: "claude:earlier", words: "It was put here by hand." };
  assert.equal((await call("deployments/statements", browser, words)).status, 403);
  assert.equal((await call("deployments/statements", app, { ...words, by: "somebody" })).status, 409);
  assert.equal((await call("deployments/statements", app, words)).status, 200);
  assert.deepEqual((await call("deployments", app)).body.deployments[0].authorization.words, "It was put here by hand.");
});

test("without a history an engine vouches for no deployment", async (t) => {
  const { call, hook } = await served(t);
  const scope = { uses: ["deployment.00000000-0000-4000-8000-000000000000"], binds: { revision: hex(20), tree: hex(20), plan: hex(32) } };
  assert.equal((await call("operations/requests", hook, { operation: "deployment", scope, secretHash: hex(32) })).body.code, "unknown-plan");
});

test("each start is on record, a move from outside with nobody's name, and a history that can't be read stops nothing", async (t) => {
  const a = installed(t);
  let now = Date.now();
  const start = async () => {
    const run = await recordRun(a.dataDir, a.folder, () => now);
    now += 60_000;
    run.seen();
    now += 60_000;
    run.stopped();
    run.history?.close();
    now += 30_000;
    return run;
  };
  await start();
  await start();
  const list = () => {
    const history = new DeploymentHistory(a.dataDir);
    try {
      return history.list();
    } finally {
      history.close();
    }
  };
  assert.deepEqual(
    list().map((d) => d.kind),
    ["first"],
  );
  a.repo.git(["switch", "-q", "--detach", a.versions.two]);
  const before = now;
  await start();
  const [moved] = list();
  assert.deepEqual(
    [moved!.kind, moved!.by, moved!.authorization, moved!.from.commit, moved!.to.commit, moved!.to.schema],
    ["outside", { kind: "unknown" }, { kind: "unknown" }, a.versions.one, a.versions.two, 2],
  );
  assert.deepEqual([moved!.downFrom, moved!.downTo], [before - 30_000, before], "down no longer than between the two runs");
  // A file that isn't a history, and a folder that isn't a checkout.
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(a.dataDir, "deployments.db"), "not a database, and long enough to be looked at as one ".repeat(20));
  const bad = await start();
  assert.match(bad.trouble!, /not a database/);
  const page = new DeploymentsPage(() => bad, a.dataDir, a.folder);
  assert.deepEqual([page.view().now, page.view().deployments, page.view().trouble], [null, [], bad.trouble]);
});
