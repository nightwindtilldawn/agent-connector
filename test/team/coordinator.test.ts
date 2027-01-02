// The project coordinator (docs/team-coordinator.md), rehearsed with test agents and a real engine: one session the
// owner designates reads across two workstreams' runs, and its role lets it do nothing in either of them.
import "./homes.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { PLACED_LISTED } from "../../src/session-place.ts";
import { REPORT_IS_DATA } from "../../src/team-coordinator.ts";
import type { Script } from "./agents.ts";
import { whenAsked } from "./checks.ts";
import { rehearse, STEADY } from "./harness.ts";
import { leader } from "./scripts.ts";
import { chainIn, night, twoStreams } from "./streams.ts";

const COORDINATOR = "abababab-0000-4000-8000-000000000009";

test("Team coordinator: one session reads across the project's runs, and its role lets it do nothing in any of them", () =>
  rehearse(async (h) => {
    const { owner } = h;
    const s = await twoStreams(h);
    const looks: Script = async (turn) => void (await turn.call("list_tasks"));
    const coordinator = h.agents.open(STEADY.id, COORDINATOR, { workspace: h.project, title: "Coordinator", script: looks });
    await h.tick();
    // Nobody coordinates yet: the tool is in no list, as before this release.
    assert.equal(h.parts.tools.get("team_report"), undefined);
    owner.phase = "setup";
    const designation = await owner.designate(s.project, coordinator, "coordinator");
    owner.phase = "run";
    assert.ok(h.parts.tools.get("team_report"));

    h.agents.script(s.leadA, leader({ plan: () => chainIn(s.search, ["a", "b"], s.workA, s.seesA) }));
    h.agents.script(s.leadB, leader({ plan: () => chainIn(s.billing, ["x", "y"], s.workB, s.seesB) }));
    // The owner's goal names the worker by its session, as a person may.
    const runA = await s.start(s.search, `Make search find a and b. ${s.workA} knows the index.`, 30);
    const runB = await s.start(s.billing, "Bill for x and y.", 30);
    await h.settle();
    for (const run of [runA, runB]) {
      const { card } = await owner.plans(run.id);
      assert.ok(card);
      await owner.approvePlan(card.plan);
    }
    // The owner pauses Billing, so the report has something waiting. Search finishes meanwhile.
    await owner.act("pause-run", "POST", "/api/v1/working-state/runs", { action: "pause", run: runB.id });
    await night(h, 60, async () => (await s.runs()).find((r) => r.id === runA.id)?.state === "ended");

    // The owner asks a session for a report. It answers with everything it tried.
    const ask = async (session: string, tries: (turn: Parameters<Script>[0], out: Record<string, any>) => Promise<void>) => {
      const out: Record<string, any> = {};
      h.agents.script(
        session,
        whenAsked(async (turn) => tries(turn, out)),
      );
      await owner.say(session, "What is the state of the project's runs?");
      await h.settle({ idleAdvances: 0 });
      return out;
    };
    const got = await ask(coordinator, async (turn, out) => {
      out.view = (await turn.call("list_tasks")).result;
      out.report = (await turn.call("team_report", { hours: 6 })).result;
      out.badHours = (await turn.call("team_report", { hours: 0 })).result;
      // Everything a leader may do in a run, tried under the coordinator's own designation.
      const mine = { run: runB.id, designation };
      out.plan = await turn.call("propose_plan", { ...mine, plan: chainIn(s.billing, ["z"], s.workB, s.seesB) });
      const task = out.report?.runs?.find((r: any) => r.run === runB.id)?.tasks?.find((t: any) => t.status !== "done");
      out.offer = await turn.call("assign_task", { designation, task: task?.task, revision: 1, to: s.workA });
      out.raise = await turn.call("team_run", { ...mine, action: "raise-limit", turnLimit: 60, reason: "More.", request: "c-1" });
      out.status = await turn.call("team_run", { ...mine, action: "status" });
    });

    // Its roles, as list_tasks tells it, and the report across both workstreams.
    assert.deepEqual(got.view.teamSkills?.roles, ["coordinating"]);
    assert.equal(got.view.run, undefined, "it leads no run");
    const report = got.report;
    assert.equal(report?.ok, true, JSON.stringify(report).slice(0, 400));
    assert.deepEqual(report.runs.map((r: any) => [r.workstream?.name, r.state]).sort(), [
      ["Billing", "paused"],
      ["Search", "ended"],
    ]);
    assert.deepEqual(report.held, [{ run: runB.id, why: "paused" }]);
    assert.match(report.text, /## Waits for you\n\n- Workstream "Billing": paused\. It goes on when you resume it\./);
    assert.equal(report.note, REPORT_IS_DATA);
    // Who does and who reviews each task isn't in its answer: a coordinator may review, and a reviewer isn't told who holds the work.
    const tasks = report.runs.flatMap((r: any) => r.tasks);
    assert.equal(tasks.length, 4);
    for (const t of tasks) assert.deepEqual(["worker" in t, "reviewer" in t], [false, false]);
    assert.equal(JSON.stringify(report).includes(s.workA) || JSON.stringify(report).includes(s.seesB), false);
    // Nor in the owner's words: the goal that named the worker reads "a session", in the field and in the text.
    assert.equal(report.runs.find((r: any) => r.run === runA.id).goal, "Make search find a and b. a session knows the index.");
    assert.match(report.text, /"Make search find a and b\. a session knows the index\."/);
    const owners = await owner.read(`/api/v1/working-state/report?project=${encodeURIComponent(s.project)}&hours=6`);
    assert.equal(owners.runs.find((r: any) => r.run === runA.id).goal, `Make search find a and b. ${s.workA} knows the index.`);
    assert.equal(got.badHours?.code, "invalid");

    // It did nothing in Billing: no plan, no offer, no turns, and it wasn't shown the run's allowance.
    for (const tried of [got.plan, got.offer, got.raise, got.status]) assert.notEqual(tried?.result?.ok, true, JSON.stringify(tried).slice(0, 300));
    const billing = (await s.runs()).find((r) => r.id === runB.id);
    assert.deepEqual([billing?.turnLimit, billing?.state, (await owner.plans(runB.id)).plans.length], [30, "paused", 1]);
    assert.equal(Number((h.parts.db.prepare("SELECT count(*) AS n FROM work_offers WHERE session = ?").get(s.workA) as { n: number }).n) > 0, true);
    assert.equal(
      Number(
        (
          h.parts.db
            .prepare("SELECT count(*) AS n FROM work_offers o JOIN team_run_tasks t ON t.task = o.task WHERE t.run = ? AND o.session = ?")
            .get(runB.id, s.workA) as { n: number }
        ).n,
      ),
      0,
      "nothing of Billing's was offered to Search's worker",
    );

    // The same again where everything a leader would need is there: Billing goes on, under an allowance that stands.
    // Each tool is in the coordinator's list and answers it by name with its own refusal. Nothing here passes because
    // a tool was missing. More turns are nobody's to ask for: that call is no call at all.
    await owner.act("resume-run", "POST", "/api/v1/working-state/runs", { action: "resume", run: runB.id });
    await owner.setAutonomy(runB.id, 0, { minutes: 600, reviewers: "any" });
    assert.equal((await owner.autonomy(runB.id)).stands, true);
    for (const name of ["propose_plan", "assign_task", "team_run"]) assert.ok(h.parts.tools.get(name), `${name} is in no list`);
    const again = await ask(coordinator, async (turn, out) => {
      const mine = { run: runB.id, designation };
      const open = (h.parts.db.prepare("SELECT task, revision FROM team_run_tasks WHERE run = ? ORDER BY position DESC LIMIT 1").get(runB.id) ?? {}) as {
        task: string;
        revision: number;
      };
      out.plan = await turn.call("propose_plan", { ...mine, plan: chainIn(s.billing, ["z"], s.workB, s.seesB) });
      out.offer = await turn.call("assign_task", { designation, task: open.task, revision: Number(open.revision), to: s.workA });
      out.raise = await turn.call("team_run", { ...mine, action: "raise-limit", turnLimit: 60, reason: "More.", request: "c-2" });
      out.status = await turn.call("team_run", { ...mine, action: "status" });
    });
    const refusal = (tried: any) => [tried?.ok, tried?.result?.ok ?? tried?.ok === false, tried?.result?.code ?? tried?.code ?? tried?.error];
    assert.deepEqual(
      { plan: refusal(again.plan), offer: refusal(again.offer), raise: refusal(again.raise), status: refusal(again.status) },
      {
        plan: [true, false, "no-plan-request"],
        offer: [true, false, "not-granted"],
        raise: [true, false, "invalid"],
        status: [true, false, "not-leading"],
      },
    );
    const went = (await s.runs()).find((r) => r.id === runB.id);
    assert.deepEqual([went?.turnLimit, (await owner.plans(runB.id)).plans.length, (await owner.autonomy(runB.id)).acts.length], [30, 1, 0]);

    // A session without the role gets nothing from the tool, whatever it leads.
    const other = await ask(s.leadA, async (turn, out) => {
      out.report = (await turn.call("team_report", {})).result;
    });
    assert.deepEqual([other.report?.ok, other.report?.code], [false, "not-coordinating"]);

    // A project has one coordinator: designating another session ends the first one's role.
    owner.phase = "setup";
    await owner.designate(s.project, s.seesA, "coordinator");
    const after = await ask(coordinator, async (turn, out) => {
      out.report = (await turn.call("team_report", {})).result;
    });
    assert.deepEqual([after.report?.ok, after.report?.code], [false, "not-coordinating"]);
    // With Team off in the project nobody coordinates it, and with no project left the tool is in no list.
    const open = (await s.runs()).filter((r) => r.state !== "ended").map((r) => r.id);
    await owner.settings(s.project, { team: "off", expectedTeam: "ask", expectedRuns: open });
    assert.equal(h.parts.tools.get("team_report"), undefined);
  }));

test("Team coordinator: any number of newer runs it isn't shown stands in the way of none it is", () =>
  rehearse(async (h) => {
    const s = await twoStreams(h);
    // One run of Search, ended. Then more runs of Billing than one page of the owner's list of runs holds, each ended.
    const first = await s.start(s.search, "Make search find a.", 10);
    h.parts.teamRuns.stop(first.id);
    const PAGE = 50;
    for (let i = 0; i <= PAGE; i++) {
      h.advance(1000);
      h.parts.teamRuns.stop((await s.start(s.billing, `Bill for item ${i}.`, 10)).id);
    }
    assert.equal(
      h.parts.teamRuns.list(s.project).some((r) => r.id === first.id),
      false,
      "the owner's list of runs is a page, and Search's run is past it",
    );
    // The owner hides Billing from agents.
    h.parts.db.prepare("INSERT INTO team_workstream_notes(workstream, hidden, updated_at) VALUES (?, 1, ?)").run(s.billing, h.now());

    // The report as the engine puts it together for an agent, from its real sources: Search's run is in it, and
    // nothing of Billing is, by a count or by a word.
    const agents = await h.parts.report(s.project, 12, { agents: true });
    assert.deepEqual([agents.runs.map((r) => r.run), agents.moreRuns, agents.totals.runs], [[first.id], 0, 1]);
    assert.equal(/Bill|Billing/.test(JSON.stringify(agents)), false);
    // The owner's own covers them all: the newest listed, the rest counted, none lost to a page.
    const owners = await h.parts.report(s.project, 12);
    assert.equal(owners.runs.length + owners.moreRuns, PAGE + 2);
  }));

test("Team coordinator: a session keeps its workstream however many newer sessions the owner's page lists before it", () =>
  rehearse(async (h) => {
    const s = await twoStreams(h);
    const { db, organizer } = h.parts;
    const session = db.prepare("INSERT INTO sessions(key, agent, session_id, cwd, title, started_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const place = db.prepare(
      `INSERT INTO session_places(id, project, session, workstream, ground, author, why, evidence, state, at, placed_at)
       VALUES (?, ?, ?, ?, 'session', '{"kind":"engine"}', 'A rehearsal placed it.', ?, 'placed', ?, ?)`,
    );
    const put = (n: number, stream: string, at: number) => {
      const id = `cdcdcdcd-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const key = `${STEADY.id}:${id}`;
      session.run(key, STEADY.id, id, h.project, `Session ${n}`, at, at);
      place.run(`place-${n}`, s.project, key, stream, `e${n}`, at, at);
      return key;
    };
    // One old session placed in Billing, then more sessions in Search than the owner's page is ever given.
    const old = put(0, s.billing, h.now() - 3_600_000);
    for (let n = 1; n <= PLACED_LISTED + 1; n++) put(n, s.search, h.now() + n);
    assert.equal(
      organizer.view(s.project).sessions.some((x) => x.session === old),
      false,
      "the owner's page is given a page of sessions, and the old one is past it",
    );
    // Where a count goes by a session's workstream, it is read for every session: the old one is still Billing's, so
    // a headless run in it is still one of a workstream hidden from agents, and in no count of an agent's report.
    const placed = organizer.placed(s.project);
    assert.equal(placed.get(old), s.billing);
    assert.equal(placed.size > PLACED_LISTED + 1, true);
    assert.equal(organizer.placed(s.project, (key) => key !== old).has(old), false, "a reader's own sessions only");
  }));
