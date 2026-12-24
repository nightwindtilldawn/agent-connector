// Team, milestone 5, on the engine's own wiring (src/compose.ts) and the owner's routes: real logs, read as the
// engine reads them, and files measured as it measures them. What each rule decides is in test/team-work.test.ts;
// here it is that the parts are joined: an approval offers, a verdict has the logs read, a turn that ends is told to
// the completion that waits for it, and the page is given what it shows and can do.
import "./team/homes.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Agent, Sink } from "../src/agents/types.ts";
import { PLAN_SCHEMA, type TeamTaskView } from "../src/api-types.ts";
import { Billing } from "../src/billing.ts";
import { composeEngine, watchTurns } from "../src/compose.ts";
import { Integrations } from "../src/messaging/integration.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { Requests } from "../src/requests.ts";
import { startServer } from "../src/server.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import { roleTemplates } from "../src/working-roles.ts";
import { freePort, wb, WORKBENCH_INSTANCE, WORKBENCH_KEY } from "./workbench-client.ts";

const TEAM_LEADER = roleTemplates().find((r) => r.actions.includes("propose"))!.id;
const REVIEWS = roleTemplates().find((r) => r.actions.includes("review"))!.id;
const [LEAD, WORKER, REVIEWER] = ["test:lead", "test:worker", "test:reviewer"];

test("the composed engine: a plan's tasks are offered, assessed from real logs and files, completed or marked, and shown to the owner with what they can do", async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-team-work-engine-")));
  const [dataDir, project, logs] = ["data", "project", "logs"].map((name) => join(root, name));
  for (const dir of [dataDir, project, logs]) mkdirSync(dir);
  writeFileSync(join(project, "old.txt"), "old\n");
  const agent: Agent = {
    id: "test",
    name: "Test",
    discover: () => (existsSync(logs) ? readdirSync(logs).map((f) => join(logs, f)) : []),
    parseLine(value: any, line, sink: Sink) {
      sink.session({ sessionId: value.session, file: line.path, cwd: project, at: value.at, parent: "none" });
      if (value.phase)
        sink.turn?.({ sessionId: value.session, phase: value.phase, at: value.at, ...(value.phase === "end" && { ended: "finished" as const }) });
    },
    items: () => [],
  };
  const parts = composeEngine({
    ledger: join(dataDir, "ledger.db"),
    dataDir,
    agents: [agent],
    integrations: (db) => {
      const all = new Integrations({ billing: new Billing(db), ownerOf: ledgerOwners(db, [agent]) });
      all.register({
        id: "test",
        name: "Test",
        tools: ["list_tasks", "claim_task", "report_progress", "release_task", "review_task", "propose_plan"],
        // The calls below go to the tools themselves. The dispatcher lets an agent call only if it can be identified.
        identity: { resolve: async () => ({ ok: false, reason: "Not asked here." }), stillMatches: () => false, grantContextKey: () => "none" },
        sessions: {
          eligibility: (id: string) => ({ ok: true as const, session: { agent: "test", sessionId: id, title: id, workspace: project } }),
          list: () => [],
        },
      } as never);
      return all;
    },
  });
  const port = await freePort();
  const server = startServer({
    ...parts,
    externalShutdown: true,
    requests: new Requests(),
    webDir: join(root, "no-web"),
    dataDir,
    port,
    workbenchKey: WORKBENCH_KEY,
    instance: WORKBENCH_INSTANCE,
  });
  await once(server, "listening");
  const turns = watchTurns(parts);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await turns.turnChanges.settled();
    await parts.teamBaselines.settled();
    parts.db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const base = `http://127.0.0.1:${port}`;
  const post = async (path: string, body: unknown) => {
    const init = wb();
    const res = await fetch(`${base}/api/v1/${path}`, {
      ...init,
      method: "POST",
      headers: { ...(init.headers as Record<string, string>), "content-type": "application/json", origin: base },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const owner = async (path: string, body: unknown) => {
    const r = await post(path, body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.result;
  };
  const get = async (path: string) => (await (await fetch(`${base}/api/v1/${path}`, wb())).json()) as any;
  const settled = async () => {
    await parts.workClaims.teamSettled();
    await turns.turnChanges.settled();
    await parts.teamBaselines.settled();
    await parts.workClaims.teamSettled();
  };
  let calls = 0;
  const call = async (session: string, name: string, args: Record<string, unknown> = {}): Promise<any> => {
    const principal: AgentSessionPrincipal = {
      kind: "agent-session",
      agent: "test",
      sessionId: session.slice("test:".length),
      workspace: project,
      evidence: [{ kind: "runtime-corroborated", source: "test" }],
      trust: "corroborated",
    };
    const answer: any = await parts.tools
      .get(name)!
      .run({ principal, integration: "test", args, idempotencyKey: `c${++calls}`, meta: undefined, grantExpiresAt: 0 } as never);
    assert.notEqual(answer.ok, false, `${name}: ${JSON.stringify(answer)}`);
    return answer;
  };
  /** A line in a session's own log. The engine reads it only when something has it read. */
  let last = 0;
  const log = (session: string, phase?: "start" | "end") => {
    last = Math.max(Date.now(), last + 1);
    const id = session.slice("test:".length);
    appendFileSync(join(logs, `${id}.jsonl`), `${JSON.stringify({ session: id, at: last, phase })}\n`);
  };
  const begin = async (session: string) => {
    // As a message handed over to it does first.
    assert.equal(await parts.teamBaselines.baselineFor(session, project), true);
    last = Date.now() + 1;
    log(session, "start");
    parts.engine.poll();
    await turns.turnChanges.settled();
  };

  for (const s of [LEAD, WORKER, REVIEWER]) log(s);
  parts.engine.discover();
  parts.engine.poll();
  const id = (await post("messaging/projects", { action: "register", path: project })).body.root as string;
  await owner("working-state/projects", { project: id, mode: "ask", team: "ask" });
  const leads = (await owner("working-state/designations", { action: "designate", project: id, session: LEAD, role: TEAM_LEADER })).designation;
  const reviews = (await owner("working-state/designations", { action: "designate", project: id, session: REVIEWER, role: REVIEWS })).designation;
  const run = (await owner("working-state/runs", { action: "start", project: id, goal: "Ship it.", leader: leads })).id as string;
  await call(LEAD, "propose_plan", {
    run,
    designation: leads,
    plan: {
      schema: PLAN_SCHEMA,
      workstream: { create: { name: "Shipping", purpose: "" } },
      tasks: [
        { key: "one", title: "One", objective: "Do one.", acceptance: ["done"], dependencies: [], agent: WORKER, reviewer: REVIEWER },
        { key: "two", title: "Two", objective: "Do two.", acceptance: ["done"], dependencies: ["one"], agent: WORKER, reviewer: REVIEWER },
      ],
    },
  });
  const { card } = await get(`working-state/plans?run=${run}`);
  await owner("working-state/plans", { action: "approve", plan: card.plan.id, revision: card.plan.revision });
  const view = async (key: string) =>
    ((await get(`working-state/runs?project=${encodeURIComponent(id)}`)).runs[0].work as TeamTaskView[]).find((w) => w.key === key)!;
  const one = await view("one");
  assert.deepEqual(
    [one.phase, one.offer?.to, one.offer?.state, (await view("two")).phase],
    ["offered", WORKER, "pending", "waiting"],
    "offered by the approval",
  );

  const claim = async (key: string) => (await call(WORKER, "claim_task", { task: (await view(key)).task, offer: (await view(key)).offer!.id })).claim as string;
  const propose = async (key: string, held: string) => {
    const { revision } = await view(key);
    return (
      await call(WORKER, "report_progress", {
        claim: held,
        proposal: {
          revision,
          evidence: [{ label: "check", ref: "ran it" }],
          report: { revision, criteria: [{ index: 0, status: "met", evidence: [0] }] },
        },
      })
    ).proposal as string;
  };
  const approve = async (proposal: string) => {
    const taken = await call(REVIEWER, "review_task", { designation: reviews, proposal });
    await call(REVIEWER, "review_task", { review: taken.review, verdict: "approved", findings: [], summary: "Fine." });
  };

  // The first task: the worker's turn deletes a file, and its end is only in the log when the reviewer approves.
  await begin(WORKER);
  const held = await claim("one");
  rmSync(join(project, "old.txt"));
  const proposal = await propose("one", held);
  log(WORKER, "end");
  await approve(proposal);
  await settled();
  const marked = await view("one");
  assert.deepEqual([marked.status, marked.needsOwner], ["open", ["sensitive-change"]], "the verdict had the log read, and the files compared");
  assert.deepEqual(marked.found[0].files, [{ path: "old.txt", status: "D", concern: "deleted" }]);
  assert.deepEqual([marked.can.includes("clear-mark"), (await view("two")).phase], [true, "waiting"]);
  const stale = await post("working-state/runs", { action: "clear-mark", task: marked.task, mark: "0000000000000000", reason: "sensitive-change" });
  assert.deepEqual([stale.status, stale.body.code], [409, "mark-changed"]);
  const unsaid = await post("working-state/runs", { action: "clear-mark", task: marked.task, mark: marked.mark });
  assert.deepEqual([unsaid.status, unsaid.body.code], [409, "invalid"], "which reason is said, and never read as all of them");
  await owner("working-state/runs", { action: "clear-mark", task: marked.task, mark: marked.mark, reason: "sensitive-change" });
  await settled();
  assert.deepEqual([(await view("one")).status, (await view("one")).completed?.by, (await view("two")).phase], ["done", "rule", "offered"]);

  // The second: given back, and offered again by the owner; then approved while the worker's turn is still open.
  await begin(WORKER);
  await call(WORKER, "release_task", { claim: await claim("two"), reason: "Not now." });
  log(WORKER, "end");
  const back = await view("two");
  assert.deepEqual([back.phase, back.listed?.reason, back.can.includes("offer-again")], ["owner", "claim-released", true]);
  const unnamed = await post("working-state/runs", { action: "offer-again", task: back.task });
  assert.deepEqual([unnamed.status, unnamed.body.code], [409, "listing-changed"], "it names what the page showed");
  await owner("working-state/runs", { action: "offer-again", task: back.task, held: back.listed!.id });
  assert.equal((await view("two")).offer?.state, "pending");
  await begin(WORKER);
  const again = await claim("two");
  writeFileSync(join(project, "two.txt"), "two\n");
  await approve(await propose("two", again));
  await settled();
  assert.deepEqual([(await view("two")).status, (await view("two")).needsOwner], ["open", []], "its turn isn't over");
  log(WORKER, "end");
  parts.engine.poll();
  await settled();
  const done = await view("two");
  assert.deepEqual([done.status, done.completed?.by, done.needsOwner], ["done", "rule", []], "no housekeeping pass was needed");
  const [ended] = (await get(`working-state/runs?project=${encodeURIComponent(id)}`)).runs;
  assert.deepEqual([ended.state, ended.reason], ["ended", "completed"]);
  assert.deepEqual(
    parts.db
      .prepare("SELECT outcome, json_extract(actor, '$.kind') AS by FROM work_events WHERE action = 'proposal-close' ORDER BY seq")
      .all()
      .map((r) => ({ ...r })),
    [
      { outcome: "confirmed", by: "engine" },
      { outcome: "confirmed", by: "engine" },
    ],
  );
  assert.ok(existsSync(join(project, "two.txt")));
});
