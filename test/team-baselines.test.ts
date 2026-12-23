// Team: what a turn changed that its own measurement can't show (src/team-baselines.ts), on the engine's own wiring:
// real logs, real folders and real snapshots. The rule under test is one: if a file that always needs the owner was
// changed, or any file deleted, while a session worked on a task, that task is never completed without the owner.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import type { Agent, Sink } from "../src/agents/types.ts";
import { PLAN_SCHEMA } from "../src/api-types.ts";
import { Billing } from "../src/billing.ts";
import { composeEngine, type EngineParts, watchTurns } from "../src/compose.ts";
import { Integrations } from "../src/messaging/integration.ts";
import type { AgentSessionPrincipal } from "../src/messaging/principal.ts";
import { ledgerOwners } from "../src/session-hierarchy.ts";
import { TeamBaselines, watchedFiles } from "../src/team-baselines.ts";
import { sensitiveConcern } from "../src/team-sensitive.ts";
import { roleTemplates } from "../src/working-roles.ts";
import { WorkspaceSnapshots } from "../src/workspace-snapshots.ts";

const TEAM_LEADER = roleTemplates().find((r) => r.actions.includes("propose"))!.id;
const REVIEWS = roleTemplates().find((r) => r.actions.includes("review"))!.id;
const [LEAD, WORKER, OTHER, REVIEWER] = ["test:lead", "test:worker", "test:other", "test:reviewer"];
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

const folder = (t: TestContext, name: string) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), name)));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return root;
};

/** The composed engine over one project with one planned task for the worker. `stop` and `start` are an engine restart. */
async function setup(root: string, { team = true } = {}) {
  const [dataDir, project, logs] = ["data", "project", "logs"].map((name) => join(root, name));
  for (const dir of [dataDir, project, logs]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(project, ".gitignore"), "ignored/\n");
  writeFileSync(join(project, ".env.local"), "A=1\n");
  for (let i = 0; i < 24; i++) writeFileSync(join(project, `old-${i}.txt`), `old ${i}\n`);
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
  let calls = 0;
  const handed: string[] = [];
  const s = {
    handed,
    dataDir,
    project,
    parts: undefined as unknown as EngineParts,
    turns: undefined as unknown as ReturnType<typeof watchTurns>,
    start() {
      s.parts = composeEngine({
        ledger: join(dataDir, "ledger.db"),
        dataDir,
        agents: [agent],
        integrations: (db) => {
          const all = new Integrations({ billing: new Billing(db), ownerOf: ledgerOwners(db, [agent]) });
          all.register({
            id: "test",
            name: "Test",
            tools: ["list_tasks", "claim_task", "report_progress", "release_task", "review_task", "propose_plan"],
            identity: { resolve: async () => ({ ok: false, reason: "Not asked here." }), stillMatches: () => false, grantContextKey: () => "none" },
            billing: { verify: () => ({ source: "subscription", paidFallback: false }) },
            delivery: {
              availability: () => ({ ok: true, needsWake: false }),
              observe: () => "unknown",
              dispatch: async (id: string) => (handed.push(id), { state: "queued" }),
            },
            replies: { status: () => undefined, send: (id: string) => (handed.push(id), { id: "sent" }) },
            sessions: {
              eligibility: (id: string) => ({ ok: true as const, session: { agent: "test", sessionId: id, title: id, workspace: project } }),
              list: () => [],
            },
          } as never);
          return all;
        },
      });
      s.turns = watchTurns(s.parts);
      s.parts.engine.discover();
      s.parts.engine.poll();
    },
    async stop() {
      await s.settled();
      s.parts.db.close();
    },
    /** Everything the engine began by itself is over. */
    async settled() {
      for (let i = 0; i < 2; i++) {
        await s.parts.workClaims.teamSettled();
        await s.turns.turnChanges.settled();
        await s.parts.teamBaselines.settled();
      }
      await s.parts.workClaims.teamSettled();
    },
    async poll() {
      s.parts.engine.discover();
      s.parts.engine.poll();
      await s.settled();
    },
    async call(session: string, name: string, args: Record<string, unknown> = {}): Promise<any> {
      const principal: AgentSessionPrincipal = {
        kind: "agent-session",
        agent: "test",
        sessionId: session.slice("test:".length),
        workspace: project,
        evidence: [{ kind: "runtime-corroborated", source: "test" }],
        trust: "corroborated",
      };
      return s.parts.tools.get(name)!.run({ principal, integration: "test", args, idempotencyKey: `c${++calls}`, meta: undefined, grantExpiresAt: 0 } as never);
    },
    /** A line in a session's own log. The engine reads it only when something has it read. */
    log(session: string, phase?: "start" | "end") {
      const id = session.slice("test:".length);
      appendFileSync(join(logs, `${id}.jsonl`), `${JSON.stringify({ session: id, at: Date.now(), phase })}\n`);
    },
    write(path: string, text: string) {
      mkdirSync(join(project, path, ".."), { recursive: true });
      appendFileSync(join(project, path), text);
    },
    delete: (path: string) => rmSync(join(project, path)),
    /** As a delivery does right before its message is handed over. */
    async baseline(session = WORKER) {
      const taken = await s.parts.teamBaselines.baselineFor(session, project);
      await wait(3);
      return taken;
    },
    run: "",
    leader: "",
    view: () => s.parts.workClaims.runTasks(s.run)[0],
    async claim() {
      const answer = await s.call(s.view().offer!.to, "claim_task", { task: s.view().task, offer: s.view().offer!.id });
      assert.equal(answer.ok, true, JSON.stringify(answer));
      return answer.claim as string;
    },
    /** The worker says it is done, and the reviewer approves. */
    async finish(claim: string) {
      const { revision, task } = s.view();
      const proposed = await s.call(s.view().claim!.session, "report_progress", {
        claim,
        proposal: {
          revision,
          evidence: [{ label: "check", ref: "ran it" }],
          report: { revision, criteria: [{ index: 0, status: "met", evidence: [0] }] },
        },
      });
      assert.equal(proposed.ok, true, JSON.stringify(proposed));
      const designation = (s.parts.db.prepare("SELECT id FROM work_designations WHERE session = ? AND state = 'live'").get(REVIEWER) as { id: string }).id;
      const taken = await s.call(REVIEWER, "review_task", { designation, proposal: proposed.proposal });
      const verdict = await s.call(REVIEWER, "review_task", { review: taken.review, verdict: "approved", findings: [], summary: "Fine." });
      assert.equal(verdict.ok, true, JSON.stringify(verdict));
      await s.poll();
      s.parts.workClaims.sweep();
      await s.settled();
      return s.parts.workingState.task(task)!.status;
    },
    checks: () =>
      s.parts.db
        .prepare("SELECT state, files FROM team_turn_checks ORDER BY turn")
        .all()
        .map((r) => ({ ...r })) as Array<{ state: string; files: string | null }>,
  };
  for (const session of [LEAD, WORKER, OTHER, REVIEWER]) s.log(session);
  s.start();
  s.parts.projects.register(project);
  const id = s.parts.projects.contactPlacement(project)!.project!.id;
  if (!team) return s;
  s.parts.workClaims.setSettings(id, { mode: "ask", team: "ask" });
  s.leader = (await s.parts.workClaims.designate(id, LEAD, TEAM_LEADER)).designation;
  await s.parts.workClaims.designate(id, REVIEWER, REVIEWS);
  s.run = s.parts.teamRuns.start(id, { goal: "Ship it.", leader: s.leader }).id;
  const planned = await s.call(LEAD, "propose_plan", {
    run: s.run,
    designation: s.leader,
    plan: {
      schema: PLAN_SCHEMA,
      workstream: { create: { name: "Shipping", purpose: "" } },
      tasks: [{ key: "one", title: "One", objective: "Do one.", acceptance: ["done"], dependencies: [], agent: WORKER, reviewer: REVIEWER }],
    },
  });
  assert.equal(planned.ok, true, JSON.stringify(planned));
  const plan = s.parts.teamPlans.waitingFor(s.run)!;
  await s.parts.workClaims.readWaiting(s.parts.teamPlans.named(plan.id));
  s.parts.teamPlans.approve(plan.id, plan.revision);
  await s.settled();
  return s;
}

/** Why the task waits for the owner, and the files named. */
const found = (s: Awaited<ReturnType<typeof setup>>) =>
  s.view().found.map((f) => [f.reason, f.why, ...f.files.map((x) => `${x.status} ${x.path} ${x.concern}`)]);

test("a file deleted before the engine noticed the turn needs the owner, though the turn's own measurement never saw it", async (t) => {
  const s = await setup(folder(t, "ac-team-gap-"));
  assert.equal(await s.baseline(), true);
  s.log(WORKER, "start");
  s.delete("old-1.txt");
  await s.poll();
  const claim = await s.claim();
  s.write("work.txt", "done\n");
  s.log(WORKER, "end");
  await s.poll();
  const measured = s.parts.db.prepare("SELECT status, files FROM turn_changes").get() as { status: string; files: string };
  assert.deepEqual([measured.status, JSON.parse(measured.files).map((f: { path: string }) => f.path)], ["complete", ["work.txt"]], "as it is measured");
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(found(s), [["sensitive-change", "files", "D old-1.txt deleted"]]);
  await s.stop();
});

test("a file the snapshots leave out needs the owner when it changed, was added or removed; nothing of what it says is stored", async (t) => {
  const s = await setup(folder(t, "ac-team-left-out-"));
  s.write("ignored/credentials.json", "one");
  s.write("keys/old.pem", "SECRET-ONE");
  s.write("node_modules/thing/.env", "x");
  assert.equal(await s.baseline(), true);
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  s.write(".env.local", "TOKEN=SECRET-TWO\n");
  s.write("ignored/credentials.json", " two");
  s.write("ignored/notes.txt", "not watched");
  s.write("keys/id_ed25519", "SECRET-THREE");
  s.delete("keys/old.pem");
  s.write("node_modules/thing/.env", "not watched either");
  s.write("work.txt", "done\n");
  s.log(WORKER, "end");
  await s.poll();
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(
    found(s).map(([reason, why, ...files]) => [reason, why, files.sort()]),
    [
      [
        "sensitive-change",
        "files",
        ["A keys/id_ed25519 authorization", "D keys/old.pem deleted", "M .env.local authorization", "M ignored/credentials.json authorization"],
      ],
    ],
  );
  const stored = JSON.stringify(s.checks());
  for (const secret of ["SECRET", "TOKEN"]) assert.ok(!stored.includes(secret));
  assert.deepEqual(Object.keys(JSON.parse(s.checks()[0].files!)[0]).sort(), ["concern", "path", "status"], "no size, no time, no hash");
  await s.stop();
});

test("a turn with no look at its folder from before it needs the owner; the look at its end serves the next one", async (t) => {
  const s = await setup(folder(t, "ac-team-no-look-"));
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  s.write("work.txt", "one\n");
  s.log(WORKER, "end");
  await s.poll();
  assert.deepEqual(s.checks(), []);
  await wait(3);
  s.log(WORKER, "start");
  await s.poll();
  s.write("work.txt", "two\n");
  s.log(WORKER, "end");
  assert.equal(await s.finish(claim), "open");
  assert.deepEqual(found(s), [["unassessed", "no-baseline"]], "the first turn alone");
  assert.deepEqual(s.checks(), [{ state: "complete", files: "[]" }]);
  await s.stop();
});

test("with a look before each turn, and nothing that needs the owner, the rule completes the task", async (t) => {
  const s = await setup(folder(t, "ac-team-looked-"));
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  s.write("work.txt", "one\n");
  s.log(WORKER, "end");
  assert.equal(await s.finish(claim), "done", JSON.stringify(found(s)));
  await s.stop();
});

test("an engine that stopped during a turn compared nothing: the check it left is given up, and the owner decides", async (t) => {
  const s = await setup(folder(t, "ac-team-restart-"));
  await s.baseline();
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  assert.deepEqual(
    s.checks().map((c) => c.state),
    ["under-way"],
  );
  await s.stop();
  s.delete("old-2.txt");
  s.start();
  s.log(WORKER, "end");
  await s.poll();
  await s.turns.reconcile();
  assert.deepEqual(
    s.checks().map((c) => c.state),
    ["failed"],
  );
  assert.equal(await s.finish(claim), "open");
  assert.ok(found(s).some(([reason, why]) => reason === "unassessed" && why === "not-measured"));
  await s.stop();
});

test("with Team off nothing is looked at and nothing is stored", async (t) => {
  const root = folder(t, "ac-team-off-");
  const s = await setup(root, { team: false });
  assert.equal(await s.parts.teamBaselines.baselineFor(WORKER, s.project), false);
  assert.equal(existsSync(join(s.dataDir, "snapshots")), false, "no snapshot was taken");
  s.log(WORKER, "start");
  await s.poll();
  s.write("work.txt", "one\n");
  s.log(WORKER, "end");
  await s.poll();
  assert.equal((s.parts.db.prepare("SELECT count(*) AS n FROM turn_changes").get() as { n: number }).n, 1, "a turn is measured as it always was");
  assert.deepEqual(s.checks(), []);
  // Nor in a folder of no project, nor one that isn't there.
  assert.equal(await s.parts.teamBaselines.baselineFor(WORKER, join(root, "logs")), false);
  assert.equal(await s.parts.teamBaselines.baselineFor(WORKER, join(root, "nowhere")), false);
  await s.stop();
});

test("the look through a folder is bounded, passes by dependencies, build output and .git, and follows no link", async (t) => {
  const root = folder(t, "ac-team-watched-");
  const outside = folder(t, "ac-team-outside-");
  writeFileSync(join(outside, ".env"), "far away");
  const put = (path: string) => {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), "x");
  };
  for (const path of [".env", "a/b/.env.local", "a/server.key", "a/plain.txt", "nested/.git/config", "nested/.env"]) put(path);
  for (const path of ["node_modules/m/.env", "a/dist/.env", "vendor/bundle/.env", "vendor/kept/.env", "a/__pycache__/token.json", ".git/credentials"])
    put(path);
  symlinkSync(outside, join(root, "linked"), "junction");
  const seen = (await watchedFiles(root))!;
  assert.deepEqual([...seen.keys()].sort(), [".env", "a/b/.env.local", "a/server.key", "nested/.env", "vendor/kept/.env"]);
  assert.equal(seen.get(".env"), `1:${statSync(join(root, ".env")).mtimeMs}`, "its size and its time, nothing more");
  assert.equal(await watchedFiles(root, { entries: 5, ms: 10_000 }), null, "too much of it");
  assert.equal(await watchedFiles(root, { entries: 1000, ms: -1 }), null, "too slow");
  assert.equal(await watchedFiles(join(root, "nowhere")), null, "a folder that isn't there");
  for (const path of ["id_rsa", "keys/id_ed25519.pub", "cert.PEM", "a/server.key", "x.pfx", "x.p12"])
    assert.equal(sensitiveConcern(path), "authorization", path);
  for (const path of ["src/keyboard.ts", "docs/id_rules.md"]) assert.equal(sensitiveConcern(path), null, path);
});

test("tidying the store leaves the states that are still compared with, and drops them once they aren't", async (t) => {
  const root = folder(t, "ac-team-tidy-");
  const project = join(root, "project");
  mkdirSync(project);
  const shots = () => new WorkspaceSnapshots(join(root, "data"));
  const store = shots();
  writeFileSync(join(project, "a.txt"), "one\n");
  const first = await store.snapshot(project);
  rmSync(join(project, "a.txt"));
  writeFileSync(join(project, "b.txt"), "two\n");
  const second = await store.snapshot(project);
  store.keep(project, [first]);
  store.tidy(project);
  await store.settled();
  const changed = await store.changed(project, first, second);
  assert.deepEqual(changed.map((f) => `${f.status} ${f.path}`).sort(), ["A b.txt", "D a.txt"]);
  // Tidied at most every few hours: another store on the same folder stands in for a later time.
  const later = shots();
  later.tidy(project);
  await later.settled();
  await assert.rejects(later.changed(project, first, second));
});

test("a message handed over to a session, an agent's or the owner's, is preceded by a look, so the turn it starts needs no owner", async (t) => {
  const s = await setup(folder(t, "ac-team-handoff-"));
  const agent = s.parts.integrations.get("test")!;
  const works = async () => {
    await wait(3);
    s.log(WORKER, "start");
    await s.poll();
    s.write("work.txt", "more\n");
    s.log(WORKER, "end");
    await s.poll();
  };
  assert.equal((await agent.delivery!.dispatch("worker", { id: "m1", text: "Go on." }, { mayWake: false })).state, "queued");
  s.log(WORKER, "start");
  await s.poll();
  const claim = await s.claim();
  s.log(WORKER, "end");
  await s.poll();
  // Another engine, so no look from before is left.
  await s.stop();
  s.start();
  assert.deepEqual(await s.parts.integrations.get("test")!.replies!.send("worker", "Go on."), { id: "sent" });
  await works();
  assert.deepEqual(s.handed, ["worker", "worker"]);
  assert.deepEqual(
    s.checks().map((c) => c.state),
    ["complete", "complete"],
  );
  assert.equal(await s.finish(claim), "done", JSON.stringify(found(s)));
  await s.stop();
});

test("with Team off in its project a message waits for nothing: no look, no promise to wait for, and no folder placed when Team is off everywhere", async (t) => {
  const s = await setup(folder(t, "ac-team-handoff-off-"), { team: false });
  const placed = t.mock.method(s.parts.projects, "contactPlacement");
  assert.equal(s.parts.integrations.beforeHandoff!("test", "worker"), undefined);
  assert.equal(placed.mock.callCount(), 0);
  await s.parts.integrations.get("test")!.delivery!.dispatch("worker", { id: "m1", text: "Go on." }, { mayWake: false });
  // On in another project, it stays as it was in this one.
  const elsewhere = folder(t, "ac-team-elsewhere-");
  s.parts.projects.register(elsewhere);
  s.parts.workClaims.setSettings(s.parts.projects.contactPlacement(elsewhere)!.project!.id, { mode: "ask", team: "ask" });
  assert.equal(s.parts.integrations.beforeHandoff!("test", "worker"), undefined);
  assert.equal(s.parts.integrations.beforeHandoff!("test", "nobody"), undefined, "a session with no known folder");
  assert.equal(existsSync(join(s.dataDir, "snapshots")), false);
  await s.stop();
});

test("a message waits for the look only so long, and one finished later never passes for a look from before the turn", async (t) => {
  const project = folder(t, "ac-team-slow-");
  let finish!: () => void;
  const slow = new Promise<void>((done) => (finish = done));
  const kept: string[][] = [];
  const looks = new TeamBaselines({} as never, {
    snapshots: { snapshot: async () => (await slow, "tree"), keep: (_: string, trees: string[]) => void kept.push(trees), settled: async () => {} } as never,
    teamOn: () => true,
    waitMs: 20,
  });
  const from = Date.now();
  assert.equal(await looks.baselineFor(WORKER, project), false);
  assert.ok(Date.now() - from < 5_000);
  finish();
  await wait(20);
  assert.deepEqual(kept.at(-1), ["tree"], "it was finished after that, for the next turn");
  assert.equal(await looks.baselineFor(WORKER, project), true);
});

/** Numbers that look random and are the same on every run: a failure names its seed. */
function seeded(seed: number) {
  let x = seed * 2654435761 + 1;
  const next = () => {
    x = (Math.imul(x ^ (x >>> 15), 2246822519) + 0x6d2b79f5) | 0;
    return ((x ^ (x >>> 13)) >>> 0) / 4294967296;
  };
  return { next, pick: <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)] };
}

/** Each is a real engine, folder and git store, so only a few run here. 200 were run when this was written. */
const SEEDS = 12;
const ANY = ["baseline", "baseline", "start", "start", "claim", "claim", "poll", "poll", "change", "delete", "left out", "end", "clock", "stop"];
const HANDS = ["refuse", "give back", "hand over", "hand over"];

test("whatever the order of offers, refusals, hand-overs, looks, marks, reads, changes, clock steps and engine stops: a sensitive change or a deletion by a session that was offered the task or held it never completes it without the owner", async (t) => {
  let shift = 0;
  const real = Date.now;
  t.mock.method(Date, "now", () => real() + shift);
  const ends = { done: 0, unassessed: 0, files: 0 };
  const seen = { offered: 0, held: 0, handed: 0 };
  for (let seed = 1; seed <= SEEDS; seed++) {
    const { next, pick } = seeded(seed);
    shift = 0;
    const s = await setup(folder(t, "ac-team-orders-"));
    // A third of them have no clock step, no stop and nothing sensitive: they show that the rule does complete.
    const calm = seed % 3 === 0;
    const did: string[] = [];
    const inTurn = new Set<string>();
    let running = true;
    let old = 0;
    let sensitive = false;
    /** Who has to do with the task: whoever it is offered to, or whoever holds it. Kept for while the engine is down. */
    let whose = { by: "", held: false };
    const look = () => {
      const v = s.view();
      whose = v.claim?.state === "active" ? { by: v.claim.session, held: true } : { by: v.offer?.state === "pending" ? v.offer.to : "", held: false };
      return v;
    };
    look();
    /** The owner names a session for the task, and it is offered to it. */
    const name = async (session: string) => {
      await s.parts.workClaims.readWaiting([session]);
      s.parts.teamRuns.setAgent(s.view().task, session);
      await s.settled();
    };
    const step = async (act: string, session = pick([WORKER, WORKER, OTHER])) => {
      const note = act === "baseline" || act === "start" || act === "end" ? `${act} ${session.slice(5)}` : act;
      if (act === "baseline" && running) {
        // Most are waited for, as a delivery does. A turn can begin before one is finished all the same.
        if (calm || next() < 0.8) await s.baseline(session);
        else void s.parts.teamBaselines.baselineFor(session, s.project);
      } else if (act === "start" && !inTurn.has(session)) {
        s.log(session, "start");
        inTurn.add(session);
      } else if (act === "end" && inTurn.has(session)) {
        s.log(session, "end");
        inTurn.delete(session);
        await wait(2);
      } else if (act === "poll" && running) {
        if (next() < 0.7) await s.poll();
        else s.parts.engine.poll();
      } else if (act === "claim" && running && look().offer?.state === "pending") await s.claim();
      else if (act === "refuse" && running && look().offer?.state === "pending") await s.call(whose.by, "release_task", { offer: s.view().offer!.id });
      else if (act === "give back" && running && look().claim?.state === "active")
        await s.call(whose.by, "release_task", { claim: s.view().claim!.id, reason: "Not now." });
      else if (act === "hand over" && running) {
        const to = s.view().reservedFor === WORKER ? OTHER : WORKER;
        const claim = look().claim;
        if (claim?.state === "active") s.parts.workClaims.revokeClaim(claim.id);
        await name(to);
        seen.handed++;
      } else if (act === "change") s.write("work.txt", `${did.length}\n`);
      else if (act === "delete" || act === "left out") {
        if (act === "delete") s.delete(`old-${old++}.txt`);
        else s.write(pick([".env.local", "ignored/credentials.json", "keys/server.key"]), `${did.length}\n`);
        if (whose.by && inTurn.has(whose.by)) {
          sensitive = true;
          seen[whose.held ? "held" : "offered"]++;
        }
      } else if (act === "clock") {
        const by = pick([-60_000, -3_000, -400, 5_000]);
        shift += by;
        did.push(`by ${by}`);
      } else if (act === "stop") {
        if (running) await s.stop();
        else s.start();
        running = !running;
      } else return;
      did.push(note);
      if (running) look();
    };
    if (calm) {
      // With one hand-over in half of them, after a turn of the first session that changed something harmless.
      if (seed % 2) for (const act of ["baseline", "start", "change", "poll", "end", "poll", "refuse", "hand over"]) await step(act, WORKER);
      const by = whose.by;
      for (const act of ["baseline", "start", pick(["poll", "change"]), "claim", "change", "poll", "change", "end"]) await step(act, by);
    } else {
      const acts = seed % 2 ? ANY : [...ANY, ...HANDS];
      for (let i = 0; i < 18; i++) await step(pick(acts));
      if (!running) await step("stop");
      if (!whose.by) await step("hand over");
      // Always one more act in a turn of the session it is offered to or held by, at any distance from the marks and the
      // reads around it.
      const by = whose.by;
      if (!inTurn.has(by) && next() < 0.7) await step("baseline", by);
      const between = [pick(["poll", "change", "clock"]), pick(["delete", "left out", "change"]), pick(["poll", "change"])];
      for (const act of ["start", ...between, "claim", "end"]) await step(act, by);
      // Nothing is completed while anybody's turn is open.
      for (const other of [...inTurn]) await step("end", other);
      if (next() < 0.4 && look().claim?.state === "active") for (const act of ["poll", "hand over", "claim"]) await step(act);
      if (look().claim?.state !== "active") await step("claim");
      if (look().claim?.state !== "active") for (const act of ["hand over", "claim"]) await step(act);
    }
    const status = await s.finish(s.view().claim!.id);
    const at = `seed ${seed}: ${did.join(", ")}: ${JSON.stringify(found(s))}`;
    if (sensitive) assert.equal(status, "open", at);
    if (calm) assert.equal(status, "done", at);
    if (status === "done") ends.done++;
    else {
      // It is the owner's, or it waits for a turn whose end the records don't know: a clock set back put it before its start.
      const open = s.parts.db.prepare("SELECT session, started_at FROM turn_records WHERE ended IS NULL").all();
      assert.ok(s.view().needsOwner.length || (open.length && did.includes("clock")), `${at}: it waits, and the owner isn't asked`);
      ends[found(s).some(([reason]) => reason === "sensitive-change") ? "files" : "unassessed"]++;
    }
    await s.stop();
  }
  const reached = { ...ends, ...seen };
  assert.ok(Object.values(reached).every(Boolean), `the sequences reach each of these: ${JSON.stringify(reached)}`);
});
