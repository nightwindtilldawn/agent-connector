// What the owner reads on the Team page's plan card and in Project details, rendered by the page's own components:
// everything the engine says about a plan is on the card, and a project with Team off looks as it did before Team.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { PlanCard, TeamPageData } from "../web/src/team-contract.ts";
import { LOST } from "../web/src/team-pick.ts";
import { changeTask, draftOf } from "../web/src/team-plan-edit.ts";
import { teamSample } from "../web/src/team-sample.ts";
import { inEarlier, needs } from "../web/src/team-view.ts";

const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());

const text = (html: string) => html.replaceAll("<!-- -->", "").replaceAll("&#x27;", "'").replaceAll("&quot;", '"');

test("the plan card shows every note, conflict and fact the engine gives, and approves only what can be approved", async () => {
  const { PlanView } = await vite.ssrLoadModule("/src/TeamPlan.tsx");
  const data = teamSample("run");
  const render = (card: Partial<PlanCard>, more: Partial<TeamPageData> = {}) =>
    text(
      renderToStaticMarkup(
        createElement(PlanView, {
          data: { ...data, ...more, card: { ...data.card!, ...card } },
          send: async () => true,
          control: () => ({ busy: false, disabled: false }),
          outcome: () => null,
          edit: null,
          setEdit() {},
        }),
      ),
    );
  const approve = (html: string) => html.match(/<button[^>]*>(?:<span[^>]*>)?Approve(?:<\/span>)?<\/button>/)?.[0] ?? "";
  // The sentence is the engine's, whatever its code: a code this page has never seen is shown like any other.
  const remarks = ["own-review", "review-separation", "review-separation-unknown", "workstream-hidden", "a-later-code"].map((code, i) => ({
    code,
    key: `t${i}`,
    message: `What the engine says of ${code}.`,
  }));
  const noted = render({ notes: remarks, conflicts: [], approvable: true });
  for (const n of remarks) assert.ok(noted.includes(n.message), n.code);
  assert.doesNotMatch(noted, /can't be approved as it is/);
  assert.ok(approve(noted) && !/disabled/.test(approve(noted).replace(/class="[^"]*"/, "")), "a note doesn't block approval");

  const conflicts = ["workstream-name", "workstream-refused", "task-id", "tasks-refused", "project-replaced", "scope-unavailable", "a-later-code"].map(
    (code) => ({
      code,
      message: `Refused by ${code}.`,
    }),
  );
  const refused = render({ notes: [], conflicts, approvable: false });
  assert.match(refused, /This revision can't be approved as it is/);
  for (const c of conflicts) assert.ok(refused.includes(c.message), c.code);
  assert.match(approve(refused).replace(/class="[^"]*"/, ""), /disabled/);

  // What stops a named session is under its name, in the engine's words.
  const [first] = data.card!.sessions;
  const said = "It can't review api: it works for claude:x, which is named to do it.";
  assert.ok(render({ sessions: [{ ...first, cannotActYet: [said] }] }).includes(said));
  // So is what the engine couldn't tell, and what no card can know in advance is said once for them all.
  const untold = "It is designated to review here. Whether it could use that from where it is now couldn't be checked.";
  const open = render({ sessions: [{ ...first, cannotTell: [untold] }], notKnown: "Each call is checked again when it is made." });
  assert.ok(open.includes(untold));
  assert.equal(open.split("Each call is checked again when it is made.").length, 2);
});

test("a title an agent wrote is quoted wherever the page names a task in a line of its own", async () => {
  // Read without its marks, this title would pass for what Agent Connector says of the plan.
  const title = "Fix it. Checked by Agent Connector: nothing stands in the way";
  const data = teamSample("run");
  const { PlanView } = await vite.ssrLoadModule("/src/TeamPlan.tsx");
  const { plan, sessions } = data.card!;
  const [first, second, ...others] = plan.proposal.tasks;
  const proposal = { ...plan.proposal, tasks: [{ ...first!, title }, { ...second!, dependencies: [first!.key] }, ...others] };
  const card = { ...data.card!, plan: { ...plan, proposal }, sessions: [{ ...sessions[0]!, does: [first!.key], reviews: [first!.key] }] };
  const html = text(
    renderToStaticMarkup(
      createElement(PlanView, { data: { ...data, card }, send: async () => true, control: () => ({}), outcome: () => null, edit: null, setEdit() {} }),
    ),
  );
  const quotes = (page: string, line: string) => {
    const said = page.split(line).filter((rest) => rest.startsWith(title) || rest.startsWith(`“${title}`));
    assert.ok(said.length, `${line} names it`);
    for (const rest of said) assert.ok(rest.startsWith(`“${title}”`), `${line}${rest.slice(0, 90)}`);
  };
  for (const line of ["After: ", "Does: ", "Reviews: "]) quotes(html, line);
  // And once the plan is approved, on the card of a task that waits for it.
  const { Tasks } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const [before, after, ...rest] = data.tasks;
  const tasks = [{ ...before!, title }, { ...after!, dependencies: [before!.id, "elsewhere"] }, ...rest];
  const page = text(
    renderToStaticMarkup(createElement(Tasks, { ...given({ ...data, tasks }), openTask() {}, inPlan: () => true, filter: null, open: after!.id })),
  );
  quotes(page, "After: ");
  assert.ok(page.includes(`“${title}”, a task outside this run`));
});

test("Project details offers Team where the engine has it, says it only where it is on, and is otherwise as before", async () => {
  const { ProjectSettings } = await vite.ssrLoadModule("/src/ProjectSettings.tsx");
  const project = "C:\\synthetic\\alpha";
  const settings = { project, mode: "allow", offers: "designated", acceptance: "owner", reviewSeparation: "session", reviewTrust: "corroborated" };
  const render = (saved: object) =>
    text(
      renderToStaticMarkup(
        createElement(ProjectSettings, {
          id: project,
          name: "Storefront",
          board: { tasks: [], designations: [], roles: [], projects: [saved] },
          input: [],
          changes: new EventTarget(),
          guidelines: { list: { schema: "guidelines/1", projects: [] }, problem: null },
          act() {},
        }),
      ),
    );
  const [older, off, on] = [render(settings), render({ ...settings, team: "off" }), render({ ...settings, team: "ask" })];
  // An engine without the setting is offered nothing of it.
  assert.doesNotMatch(older, /Team/);
  // Off: the one difference is the control that turns it on, in the closed Edit policies.
  const [before, inside] = [off.slice(0, off.indexOf("policyEditor")), off.slice(off.indexOf("policyEditor"))];
  assert.doesNotMatch(before, /Team/);
  assert.match(inside, /<option value="off" selected="">Off<\/option><option value="ask">Ask<\/option>/);
  assert.doesNotMatch(inside.slice(0, inside.indexOf(">")), /open/);
  assert.doesNotMatch(off, /automatic/i, "a plan that starts without an approval isn't offered");
  // On: the saved policies say so.
  assert.match(on.slice(0, on.indexOf("policyEditor")), /Team/);
});

test("where claims are on Ask, both the setting and the Approve button say that a run's accepted offer claims its task without asking again", async () => {
  const { ProjectSettings } = await vite.ssrLoadModule("/src/ProjectSettings.tsx");
  const { PlanView } = await vite.ssrLoadModule("/src/TeamPlan.tsx");
  const { CLAIMS_IN_A_RUN } = await vite.ssrLoadModule("/src/project-settings.ts");
  const project = "C:\\synthetic\\alpha";
  const settings = (more: object) =>
    text(
      renderToStaticMarkup(
        createElement(ProjectSettings, {
          id: project,
          name: "Storefront",
          board: { tasks: [], designations: [], roles: [], projects: [{ project, offers: "owner", acceptance: "owner", ...more }] },
          input: [],
          changes: new EventTarget(),
          guidelines: { list: { schema: "guidelines/1", projects: [] }, problem: null },
          act() {},
        }),
      ),
    );
  assert.ok(settings({ mode: "ask", team: "ask" }).includes(CLAIMS_IN_A_RUN));
  for (const other of [{ mode: "ask", team: "off" }, { mode: "ask" }, { mode: "allow", team: "ask" }, { mode: "off", team: "ask" }])
    assert.ok(!settings(other).includes(CLAIMS_IN_A_RUN), JSON.stringify(other));
  const data = teamSample("run");
  const approving = (mode: TeamPageData["mode"]) =>
    text(
      renderToStaticMarkup(
        createElement(PlanView, {
          data: { ...data, mode },
          send: async () => true,
          control: () => ({ busy: false, disabled: false }),
          outcome: () => null,
          edit: null,
          setEdit() {},
        }),
      ),
    );
  for (const mode of ["ask", "allow"] as const) assert.match(approving(mode), /that session claims it at once by accepting/, mode);
  assert.match(approving("ask"), /this approval counts for those claims, though agent claims are on Ask/);
  assert.doesNotMatch(approving("allow"), /on Ask/);
});

test("an update opened shows its whole report: what comes next, what the agent ran, and its evidence", async () => {
  const { Conversation } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const base = teamSample("run");
  const task = { revision: 1, acceptance: ["It works."] };
  const update = { kind: "update" as const, at: 1, session: base.sessions[0].session, task: null, workstream: null, summary: "Halfway.", original: null };
  const html = text(
    renderToStaticMarkup(
      createElement(Conversation, {
        data: {
          ...base,
          conversation: [
            {
              ...update,
              id: "a",
              did: "progress",
              report: {
                task,
                progress: { schema: "report/1", revision: 1, summary: "Halfway.", criteria: [{ index: 0, status: "in-progress" }], next: "Write the tests." },
              },
            },
            {
              ...update,
              id: "b",
              did: "proposed",
              report: {
                task,
                completion: {
                  schema: "report/1",
                  revision: 1,
                  summary: "Done.",
                  criteria: [{ index: 0, status: "met", evidence: [0] }],
                  verification: [{ what: "npm test", result: "passed" }],
                  limitations: "Not on Windows.",
                },
                evidence: [{ label: "tests", ref: "reset.test.ts" }],
              },
            },
          ],
        },
        filter: null,
        seeTask() {},
      }),
    ),
  );
  assert.match(html, /Next, the agent says: Write the tests\./);
  assert.match(html, /What the agent says it ran\. Agent Connector ran none of it:.*npm test: <strong>passed<\/strong>/);
  assert.match(html, /tests: <code>reset\.test\.ts<\/code>/);
  assert.match(html, /Limitations the agent reports: Not on Windows\./);
});

test("a message in the leader's conversation that Agent Connector didn't frame names no author", async () => {
  const { Conversation } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const data = teamSample("run");
  const line = (entry: object) =>
    text(
      renderToStaticMarkup(
        createElement(Conversation, { data: { ...data, conversation: [{ id: "x", at: 1, text: "Go on.", ...entry }] }, filter: null, seeTask() {} }),
      ),
    );
  assert.match(line({ kind: "to-leader" }), /Message to the leader/);
  assert.doesNotMatch(line({ kind: "to-leader" }), /You/);
  assert.match(line({ kind: "owner" }), /You/);
});

test("a plan edit outlasts the page being taken away, and stays with the run and the revision it was made for", async () => {
  const { PlanView } = await vite.ssrLoadModule("/src/TeamPlan.tsx");
  const { unsaved } = await vite.ssrLoadModule("/src/team-unsaved.ts");
  const data = teamSample("run");
  const plan = data.card!.plan;
  const draft = { ...draftOf(plan.proposal), workstream: "", name: "My own words" };
  const edit = { run: data.run!.id, plan: plan.id, revision: plan.revision, from: plan.proposal, draft };
  // Kept where no component's end reaches it, for one project and no other.
  unsaved.set(`plan:${data.project}`, edit);
  assert.equal(unsaved.get(`plan:${data.project}`), edit);
  assert.equal(unsaved.get("plan:C:\\another"), undefined);
  const saving = (more: Partial<TeamPageData>) => {
    const html = text(
      renderToStaticMarkup(
        createElement(PlanView, {
          data: { ...data, ...more },
          send: async () => true,
          control: () => ({ busy: false, disabled: false }),
          outcome: () => null,
          edit: unsaved.get(`plan:${data.project}`),
          setEdit() {},
        }),
      ),
    );
    assert.match(html, /My own words/, "what they wrote is there");
    const button = html.match(/<button[^>]*>(?:<span[^>]*>)?Save as the next revision/)![0].replace(/class="[^"]*"/, "");
    return /disabled/.test(button) ? "no" : "yes";
  };
  assert.equal(saving({}), "yes");
  assert.equal(saving({ card: { ...data.card!, plan: { ...plan, revision: plan.revision + 1 } } }), "no", "another revision");
  assert.equal(saving({ card: { ...data.card!, plan: { ...plan, id: "plan-3" } } }), "no", "another plan");
  assert.equal(saving({ run: { ...data.run!, id: "run-2" } }), "no", "another run");
  assert.equal(saving({ card: null }), "no");
  unsaved.set(`plan:${data.project}`, undefined);
  assert.equal(unsaved.get(`plan:${data.project}`), undefined);
});

/** What a part of the page is given beside its data. `busy`: the control whose change is under way. */
const given = (data: TeamPageData, busy: string | null = null) => ({
  data,
  send: async () => true,
  control: (id: string) => ({ busy: busy === id, disabled: busy !== null && busy !== id }),
  outcome: () => null,
});
/** Each field of what is drawn: its label, and whether it takes nothing now, by itself or by the group it is in. */
const fields = (html: string) =>
  [...html.matchAll(/<label class="ui-field-label" for="([^"]+)">([^<]*)<\/label>/g)].map(([, id, label]) => {
    const at = html.indexOf(` id="${id}"`);
    const tag = html.slice(html.lastIndexOf("<", at), html.indexOf(">", at));
    const group = html.slice(0, at).lastIndexOf('<fieldset class="team-edit"');
    const locked = group >= 0 && html.indexOf("</fieldset>", at) >= 0 && / disabled=""/.test(html.slice(group, html.indexOf(">", group)));
    return [label, locked || / disabled=""/.test(tag)] as const;
  });

test("while what the owner wrote is being saved, its fields take nothing: nothing typed then can be lost", async () => {
  const { PlanView } = await vite.ssrLoadModule("/src/TeamPlan.tsx");
  const { RunStatus } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const data = teamSample("run");
  const plan = data.card!.plan;
  const edit = { run: data.run!.id, plan: plan.id, revision: plan.revision, from: plan.proposal, draft: { ...draftOf(plan.proposal), workstream: "" } };
  const editor = (busy: string | null) => text(renderToStaticMarkup(createElement(PlanView, { ...given(data, busy), edit, setEdit() {}, savedEdit() {} })));
  const open = fields(editor(null));
  for (const label of ["Workstream", "Its name", "What it is for", "Title", "Objective", "Done when", "Worker", "Reviewer", "Short name"])
    assert.ok(
      open.some(([l, locked]) => l === label && !locked),
      `${label} can be written`,
    );
  assert.ok(
    fields(editor("plan:save")).every(([, locked]) => locked),
    "all of it waits while it is saved",
  );
  assert.ok(
    fields(editor("pause-all")).every(([, locked]) => !locked),
    "and not for another change",
  );
  assert.match(editor("plan:save"), /<button[^>]* disabled=""[^>]*>Discard the edit|<button[^>]* disabled=""[^>]*>Close/, "it can't be discarded meanwhile");

  const start = (busy: string | null) =>
    fields(text(renderToStaticMarkup(createElement(RunStatus, { ...given(teamSample("no-run"), busy), openMessaging() {} }))));
  assert.deepEqual(start(null), [
    ["Start a run", false],
    ["Leader", false],
    ["Turn limit", false],
  ]);
  assert.deepEqual(start("start"), [
    ["Start a run", true],
    ["Leader", true],
    ["Turn limit", true],
  ]);
  const limit = (busy: string | null) => fields(text(renderToStaticMarkup(createElement(RunStatus, { ...given(data, busy), openMessaging() {} }))));
  assert.deepEqual([limit(null), limit("limit")], [[["Turn limit", false]], [["Turn limit", true]]]);
});

test("a select never shows one thing and saves another: a choice that is gone is said to be, and can't be saved", async () => {
  const { PlanView } = await vite.ssrLoadModule("/src/TeamPlan.tsx");
  const { PickSelect } = await vite.ssrLoadModule("/src/TeamParts.tsx");
  const select = (value: string, dropped: string | null, options = ["a", "b"]) =>
    text(
      renderToStaticMarkup(
        createElement(PickSelect, { label: "Worker", pick: { value, dropped, choose() {} }, options, name: (o: string) => `Session ${o}`, none: "Nobody" }),
      ),
    );
  const shows = (html: string) => html.match(/<option[^>]* selected=""[^>]*>([^<]*)/)?.[1];
  assert.equal(shows(select("b", null)), "Session b");
  assert.equal(shows(select("", null)), "Nobody");
  assert.equal(shows(select("", "gone")), "Choose again", "not Nobody, which would be a choice");
  assert.match(select("", "gone"), /aria-invalid="true".*isn't offered any more\. Choose again\./);
  assert.match(select("a", "moved"), /This was changed meanwhile, so your choice was dropped\./);
  assert.equal(shows(select("c", null)), "Session c", "one that couldn't be looked up now is what would be saved, so it is shown");

  // The plan's editor, with a session that left the project after the owner chose it.
  const data = teamSample("run");
  const plan = data.card!.plan;
  const from = draftOf(plan.proposal);
  const draft = changeTask({ ...from, name: "Mine" }, from.tasks[0].id, { agent: "codex:left" });
  const edit = { run: data.run!.id, plan: plan.id, revision: plan.revision, from: plan.proposal, draft };
  const editor = (candidates: string[] | null) =>
    text(renderToStaticMarkup(createElement(PlanView, { ...given({ ...data, candidates }), edit, setEdit() {}, savedEdit() {} })));
  const save = (html: string) => !/disabled=""/.test(html.match(/<button[^>]*>Save as the next revision/)![0]);
  assert.equal(save(editor(["codex:left"])), true);
  const left = editor([]);
  assert.equal(save(left), false);
  assert.match(left, /needs its worker chosen again/);
  assert.ok(!left.includes("codex:left") && left.includes(`value="${LOST}"`));
  assert.equal(save(editor(null)), true, "sessions that couldn't be read aren't gone");
});

test("what waits in an earlier run is drawn with that run's name, and with what settles it", async () => {
  const { NeedCard, Tasks } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const base = teamSample("run");
  const run = { ...base.run!, id: "run-before", goal: "Get login stable.", state: "ended" as const, reason: "completed" as const };
  const task = { ...base.tasks.find((t) => t.column === "done")!, id: "t-before", title: "Fix the reset email", needsOwner: ["late-change" as const] };
  const work = {
    ...base.taskStates![base.tasks.find((t) => t.column === "done")!.id],
    run: run.id,
    task: task.id,
    needsOwner: task.needsOwner,
    mark: "mark:1",
    can: ["clear-mark"],
  };
  const data = { ...base, earlier: [{ run, tasks: [task], states: { [task.id]: work } }] };
  const need = needs(data, null).find((n) => "earlier" in n && n.earlier === run.id)!;
  assert.equal(need.kind, "late");
  const links = { openTask() {}, inPlan: () => true, seeTask() {}, seePlan() {}, seeLeader() {}, openMessaging() {} };
  const card = text(renderToStaticMarkup(createElement(NeedCard, { ...given(inEarlier(data, run.id)), ...links, need })));
  assert.match(card, /Fix the reset email.*Earlier run “Get login stable\.”, started .*Accept the change/);
  const tasks = text(renderToStaticMarkup(createElement(Tasks, { ...given(data), ...links, filter: null, open: null })));
  assert.match(tasks, /<h3>Earlier run “Get login stable\.”, started .*Fix the reset email/);
  const without = text(renderToStaticMarkup(createElement(Tasks, { ...given(base), ...links, filter: null, open: null })));
  assert.doesNotMatch(without, /Earlier run/);
});

test("a run whose leader is from before Team says so in the engine's words, on the one card that appoints it again", async () => {
  const { NeedCard } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const message = "This run needs a Team leader. Appoint it again as Team leader, and it goes on leading this run.";
  const data = { ...teamSample("reappoint"), planBlocked: { code: "run-leader-role", message } };
  const asked = needs(data, null).filter((n) => n.kind === "leading" || n.kind === "hidden");
  assert.deepEqual(
    asked.map((n) => n.kind),
    ["leading"],
  );
  const links = { openTask() {}, inPlan: () => true, seeTask() {}, seePlan() {}, seeLeader() {}, openMessaging() {} };
  const card = (of: TeamPageData, need: unknown) => text(renderToStaticMarkup(createElement(NeedCard, { ...given(of), ...links, need })));
  assert.match(card(data, asked[0]), /This run needs a Team leader\. Appoint it again.*>Appoint again as Team leader</);
  // Any other reason, one a later engine adds included, is shown as it is said.
  const later = { ...teamSample("run"), planBlocked: { code: "a-later-code", message: "Something else is in the way." } };
  assert.match(
    card(
      later,
      needs(later, null).find((n) => n.kind === "hidden"),
    ),
    /Something else is in the way\./,
  );
});

test("the leader's select offers the sessions of this project first, then the others, and takes a key that no list has", async () => {
  const { Leader } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const html = text(renderToStaticMarkup(createElement(Leader, { ...given(teamSample("run")), section: { current: null } })));
  assert.match(
    html,
    /Codex · Auth<\/option><option[^>]*>Claude Code · Docs and reviews<\/option><optgroup label="Other sessions[^"]*">.*Codex · Mobile.*<\/optgroup>/,
  );
  assert.match(html, /A session that isn't listed.*Its key.*placeholder="agent:session id"/);
});

test("each control that clears a reason says what is left, beside its name; a criterion says whose word it has", async () => {
  const { Tasks } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const base = teamSample("run");
  const task = base.tasks.find((t) => t.id === "t-sessions")!;
  const needsOwner = ["plan", "sensitive-change"] as const;
  const [first, ...rest] = task.criteria;
  const data = {
    ...base,
    tasks: [{ ...task, needsOwner: [...needsOwner], criteria: [{ ...first, by: "codex:sample-mobile" }, ...rest] }],
    taskStates: { [task.id]: { ...base.taskStates![task.id], needsOwner: [...needsOwner] } },
  };
  const row = text(renderToStaticMarkup(createElement(Tasks, { ...given(data), openTask() {}, inPlan: () => true, filter: null, open: task.id })));
  assert.match(row, /“Drop the plan's mark”: you will still confirm it, because a turn changed files that always need you\./);
  assert.match(row, /“Accept the changed files”: you will still confirm it, because the plan marked it as yours\./);
  assert.match(row, /Worker: says met, by <[^·]*Codex · Mobile/);
});

test("a session's question is called a question, and a permission a permission", async () => {
  const { NeedCard } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const base = teamSample("run");
  const card = (kind: "permission" | "question" | "plan") => {
    const data = { ...base, permissions: [{ ...base.permissions[0], kind }] };
    const need = needs(data, null).find((n) => n.kind === "permission")!;
    return text(
      renderToStaticMarkup(
        createElement(NeedCard, { ...given(data), need, openTask() {}, inPlan: () => false, seeTask() {}, seePlan() {}, seeLeader() {}, openMessaging() {} }),
      ),
    );
  };
  assert.match(card("permission"), /A session asks permission.*waits for your answer about Bash\./);
  assert.match(card("question"), /A session asks you something.*waits for your answer to its question\./);
  assert.match(card("plan"), /A session shows you its own plan.*waits for your decision on it\./);
});

test("Pause all shows on every view while it is on, with the way to lift it, and nothing is drawn while it is off", async () => {
  const { PausedBar, PausedNotice } = await vite.ssrLoadModule("/src/PausedNotice.tsx");
  const bar = (more: object) => text(renderToStaticMarkup(createElement(PausedBar, { paused: true, busy: false, failed: null, resume() {}, ...more })));
  assert.equal(bar({ paused: false }), "");
  // The app's error line stays exactly as it was while nothing is paused, and keeps its place above the pause.
  const error = createElement("div", { className: "error" }, "Disconnected");
  assert.equal(bar({ paused: false, children: error }), '<div class="error">Disconnected</div>');
  assert.match(bar({ children: error }), /^<div class="app-paused"><div class="error">Disconnected<\/div>/);
  assert.equal(renderToStaticMarkup(createElement(PausedNotice, { changes: new EventTarget() })), "", "nothing before the engine answered");
  assert.match(bar({}), /Everything is paused/);
  assert.match(bar({}), /<button[^>]*>(?:<span[^>]*>)?Resume all/);
  assert.match(bar({ failed: "Agent Connector didn't answer." }), /role="alert".*Agent Connector didn't answer\./);
  // The app draws it once, around its own error line: outside the workbench and the other views, and under no condition.
  const app = readFileSync(new URL("../web/src/App.tsx", import.meta.url), "utf8");
  assert.equal(app.match(/<PausedNotice\b/g)?.length, 1);
  assert.match(app, /\n {6}<PausedNotice changes=\{changes\}>.*<\/PausedNotice>\n {6}<UpdateNotice \/>\n\n {6}\{inWorkspace \? \(/);
});
