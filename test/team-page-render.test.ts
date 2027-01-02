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

// The page reads its data in the browser, so drawn on a server it would only ever say that it is reading. For the test
// that draws it whole, it begins with what is given here instead. Its other parts are drawn as they are.
const begun: { load?: object } = {};
const EMPTY_AT_FIRST = "useState<TeamLoad>()";
const vite = await createServer({
  configFile: "web/vite.config.ts",
  appType: "custom",
  server: { middlewareMode: true, ws: false, watch: null },
  plugins: [
    {
      name: "team-page-begun",
      enforce: "pre",
      transform: (code, id) => (id.endsWith("/TeamPage.tsx") ? code.replace(EMPTY_AT_FIRST, "useState<TeamLoad>(() => globalThis.teamPageBegun?.load)") : null),
    },
  ],
});
Object.assign(globalThis, { teamPageBegun: begun });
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

test("All workstreams names each set-aside task and its state even when no room is selected", async () => {
  const { AllWorkstreams } = await vite.ssrLoadModule("/src/TeamStreams.tsx");
  const data = teamSample("run");
  const done = data.tasks.find((t) => t.column === "done")!;
  const tasks = [
    { ...done, title: "Rename a heading", revision: done.approvedRevision + 1 },
    { ...done, id: "cancelled", title: "Remove a link", column: "cancelled" },
    { ...done, id: "moved", title: "Check the menu", moved: true },
    { ...done, id: "blocked", title: "Read the manual", column: "blocked", holder: null },
    { ...done, id: "in_progress", title: "Add a link", column: "in_progress", holder: null },
  ];
  const render = (state: string) => {
    const streams = [{ scope: "ws-login", run: { ...data.run, state }, tasks, attention: [] }];
    return text(renderToStaticMarkup(createElement(AllWorkstreams, { ...given(data), data: { ...data, run: null, streams }, open() {}, openSession() {} })));
  };
  const active = render("running");
  assert.match(active, /0 of 5 done, 4 set aside, 1 changed after approval/);
  assert.match(active, /“Remove a link” · Cancelled/);
  assert.match(active, /“Check the menu” · Moved out of this project/);
  assert.match(active, /“Read the manual” · Blocked by you/);
  assert.match(active, /“Add a link” · Set in progress by you/);
  const ended = render("ended");
  assert.match(ended, /1 of 5 done, 4 set aside/);
  assert.doesNotMatch(ended, /changed after approval/);
});

test("All workstreams is one list: a row a workstream, named by it, with what stops it in view under the row", async () => {
  const { AllWorkstreams } = await vite.ssrLoadModule("/src/TeamStreams.tsx");
  const data = teamSample("run");
  const [first] = data.tasks;
  const blocked = { ...first!, id: "stuck", title: "Check tax at checkout", column: "blocked", blocker: "Waiting for the tax fixture.", moved: false };
  const streams = [
    { scope: "ws-login", run: { ...data.run, state: "running" }, tasks: [blocked], attention: [] },
    { scope: "ws-mobile", run: null, tasks: [], attention: [] },
  ];
  const execution = { mode: "workstreams", targets: [{ scope: "ws-login", session: data.sessions[0]!.session }] };
  const html = text(
    renderToStaticMarkup(createElement(AllWorkstreams, { ...given(data), data: { ...data, run: null, streams, execution }, open() {}, openSession() {} })),
  );
  // One card, and in it one row for each workstream: the row is the button, and its name begins with the workstream's.
  assert.equal(html.split('class="ui-card"').length, 2);
  const rows = [...html.matchAll(/<button type="button" class="ui-list-row-main"[^>]*title="Open ([^"]+)"[^>]*>.*?<\/button>/g)];
  assert.deepEqual(
    rows.map((r) => r[1]),
    ["Login fixes", "Mobile app"],
  );
  for (const [button, name] of rows) assert.ok(button.includes(`<span class="ui-list-row-label"><span>${name}</span></span>`), name);
  assert.doesNotMatch(html, /Open workstream/);
  // The leader, how the run stands and what it is for are the row's own words. The state and the count are at its end.
  assert.match(rows[0]![0], /Leader · .* · (No plan|Plan \d+ · [^·<]+) · \d+ of \d+ turns left/);
  assert.match(rows[1]![0], /No leader/);
  assert.match(html, /<span class="team-stream-progress"><span>0\/1<\/span>/);
  assert.match(html, /<span class="team-stream-progress"><\/span>/, "a row without tasks keeps the place of the count");
  // What blocks a task is not behind a press, and the tasks themselves are.
  const [before, folded] = html.split("<details");
  assert.match(before!, /“Check tax at checkout” · Blocked · Waiting for the tax fixture\./);
  assert.match(folded!, /Tasks.*1 open.*“Check tax at checkout”/);
});

test("the left column: a workstream is one line, a session under its agent isn't named by the agent again, and the coordinator is called that", async () => {
  const { TeamRail } = await vite.ssrLoadModule("/src/TeamRail.tsx");
  const { roster } = await vite.ssrLoadModule("/src/team-room.ts");
  const { groupRoster } = await vite.ssrLoadModule("/src/team-roster.ts");
  const small = roster(teamSample("run"));
  const [one] = small.sessions;
  const session = (key: string, name: string, more: object) => ({
    ...one,
    session: key,
    agent: key.split(":")[0],
    name,
    label: undefined,
    state: "open",
    leader: false,
    role: "Worker",
    activity: "Available",
    place: { workstream: "w" },
    whole: false,
    also: [],
    ...more,
  });
  const workstreams = [
    {
      id: "w",
      name: "Checkout",
      purpose: "Taxes",
      hiddenFromAgents: false,
      tasks: { total: 3, done: 1, blocked: 1, review: 0 },
      note: "1 of 3 done, 1 blocked · archived",
      needs: 2,
    },
    {
      id: "v",
      name: "Mobile app",
      purpose: "",
      hiddenFromAgents: false,
      tasks: { total: 0, done: 0, blocked: 0, review: 0 },
      note: "No tasks in this run",
      needs: 0,
    },
    { id: "u", name: "Help pages", purpose: "", hiddenFromAgents: false, tasks: { total: 2, done: 0, blocked: 0, review: 0 }, note: "Paused", needs: 0 },
  ];
  const sessions = [
    session("codex:a", "Codex · Auth", {}),
    session("codex:m", "Codex · Mobile", {}),
    session("claude:d", "Claude Code · Docs and reviews", {}),
    session("claude:c", "Claude Code · Across the project", { place: { workstream: null }, whole: true, role: "Project coordinator with authority" }),
  ];
  const team = { ...small, workstreams, sessions, all: { note: "3 open runs", needs: 2, done: 0, total: 0 }, groups: groupRoster(workstreams, sessions) };
  const rail = (more: object = {}) =>
    text(
      renderToStaticMarkup(
        createElement(TeamRail, {
          roster: team,
          place: { stream: null, session: null, seen: 0 },
          onPlace() {},
          project: { id: "p", name: "p" },
          projects: [],
          onProject() {},
          agentName: (agent: string) => (agent === "codex" ? "Codex" : "Claude Code"),
          ...more,
        }),
      ),
    );
  const html = rail({ coordinator: "claude:c" });
  // A workstream's row is its name alone. How it stands is at the line's end, in short, and whole in the tooltip.
  assert.match(
    html,
    /<button type="button" class="ui-list-row-main"[^>]*title="1 of 3 done, 1 blocked · archived\nTaxes"[^>]*>.*?<span class="ui-list-row-label"><span>Checkout<\/span><\/span><\/span><\/button>/,
  );
  assert.match(html, /<span class="team-rail-state" title="1 of 3 done, 1 blocked · archived">1\/3, 1 blocked · archived<\/span>/);
  assert.match(html, /<span class="team-rail-state" title="Paused">Paused<\/span>/);
  assert.doesNotMatch(html, />No tasks in this run</, "no tasks is said by no count");
  assert.match(html, /<span class="team-rail-state" title="3 open runs">3 open runs<\/span>/);
  // Two sessions of one agent: its row counts them, and under it each is named without it. The whole name is still
  // the row's own text, for a screen reader and for whoever looks a row up by its name.
  assert.match(html, /<span>Codex<\/span>.*?<span class="team-rail-state" title="2 sessions">2<span class="sr-only"> sessions<\/span><\/span>/);
  assert.match(html, /<span class="team-name-label"><span class="sr-only">Codex · <\/span>Auth<\/span>/);
  assert.match(html, /<span class="team-name-label"><span class="sr-only">Codex · <\/span>Mobile<\/span>/);
  // A singleton has the same provider heading and accessible name, with no redundant count or fold.
  assert.match(html, /<span>Claude Code<\/span>.*?<span class="team-name-label"><span class="sr-only">Claude Code · <\/span>Docs and reviews<\/span>/s);
  assert.doesNotMatch(html, /Hide Claude Code sessions|title="1 sessions?"/);
  // The coordinator is called that, whatever its role is named, and only where the page says who it is.
  assert.match(html, />Coordinator · Available</);
  assert.doesNotMatch(html, /with authority · Available/);
  assert.match(rail(), />Project coordinator with authority · Available</);
  // The project stands over what scrolls. The button that closes the column is there only where the page asks for it.
  assert.ok(html.indexOf('class="team-rail-head"') < html.indexOf('class="team-rail-body"'));
  assert.ok(html.indexOf('class="team-rail-project"') < html.indexOf('class="team-rail-body"'));
  assert.doesNotMatch(html, /aria-label="Close"/);
  assert.match(rail({ onClose() {} }), /<div class="team-rail-top">.*?aria-label="Close"/);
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

test("Project details opens Team directly and shows its saved policy only when supported", async () => {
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
  assert.match(off, /Team.*Off/);
  assert.doesNotMatch(off, /Edit policies|<select|automatic/i);
  assert.match(on, /Team.*Ask/);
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
  const { LimitDialog } = await vite.ssrLoadModule("/src/TeamTurns.tsx");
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
  // The turn limit has a dialog of its own. Its number keeps the keyboard while it is saved, and takes nothing.
  const dialog = (busy: string | null, run = data.run) =>
    text(renderToStaticMarkup(createElement(LimitDialog, { ...given(data, busy), run, close() {}, opener: { current: null } })));
  const limit = (busy: string | null) => dialog(busy).match(/<input[^>]*type="number"[^>]*>/)?.[0] ?? "";
  assert.ok(limit(null) && !/readonly/i.test(limit(null)));
  assert.match(limit("limit"), /readonly=""/i);
  // What was sent can't be taken back: "Cancel" isn't offered for it.
  const cancel = (busy: string | null) => dialog(busy).match(/<button[^>]*>Cancel/)?.[0] ?? "";
  assert.ok(cancel(null) && !cancel(null).includes("disabled"));
  assert.match(cancel("limit"), / disabled=""/);
  // Once the run has ended, that is said aloud in place of the number.
  assert.match(dialog(null, null), /role="alert"[\s\S]*This run has ended/);
  assert.doesNotMatch(dialog(null, null), /type="number"|Save limit/);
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
  assert.match(
    app,
    /\n {6}<PausedNotice changes=\{changes\}>.*<\/PausedNotice>\n {6}<UpdateNotice \/>\n\n {6}\{view === "claude-agent" \? \(\n {8}<ClaudePage .*\n {6}\) : inWorkspace \? \(/,
  );
});

// ---- each thing the page must show, on the page and not only in the data behind it ----

/** What is written in drawn HTML, piece by piece, without the pictures. */
const written = (html: string) =>
  text(html)
    .replace(/<svg.*?<\/svg>/gs, "")
    .replace(/<[^>]+>/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" | ");
/** One of the page's parts, drawn with this data. */
async function part(name: string, data: TeamPageData, more: object = {}): Promise<string> {
  const parts = { ...(await vite.ssrLoadModule("/src/TeamPage.tsx")), ...(await vite.ssrLoadModule("/src/TeamPlan.tsx")) };
  const links = { openTask() {}, inPlan: () => true, seeTask() {}, openSession() {}, openMessaging() {}, filter: null, open: null, edit: null };
  return renderToStaticMarkup(createElement(parts[name], { ...given(data), ...links, setEdit() {}, savedEdit() {}, section: { current: null }, ...more }));
}

test("the plan card shows the whole plan before it is approved: where it goes, and each task with its objective, criteria, order, sessions and mark", async () => {
  const data = teamSample("run");
  const card = data.card!;
  const drawn = written(await part("PlanView", data));
  assert.match(
    drawn,
    /^Approve revision 2 of the plan\? \| Waits for you \| Proposed by Claude Code · Lead the login work at [^|]* · Revision 2 · In Login fixes \| /,
  );
  // As its author wrote it, and nothing between that the owner wouldn't see.
  const [first, second] = card.plan.proposal.tasks;
  const done = (t: typeof first) => t.acceptance.join(" | ");
  const by = "Worker: | Codex · Auth | · Reviewer: | Claude Code · Docs and reviews";
  assert.ok(first.acceptance.length > 1 && second.dependencies.length === 1 && second.ownerOnly);
  assert.ok(
    drawn.includes(
      `${first.title} | ${by} | ${first.objective} | ${done(first)} | Would be created as rsample-signup | ` +
        `${second.title} | Yours to confirm | ${by} | · After: “${first.title}” | ${second.objective} | ${done(second)} | Would be created as rsample-signup-migration | `,
    ),
    drawn,
  );
  // A workstream it would create is named with the purpose it gives, as the leader's words.
  const create = { name: "Accounts", purpose: "Everything about an account." };
  const creates = {
    ...card,
    workstream: { kind: "create" as const, ...create },
    plan: { ...card.plan, proposal: { ...card.plan.proposal, workstream: { create } } },
  };
  const made = written(await part("PlanView", { ...data, card: creates }));
  assert.match(made, /Revision 2 · In a new workstream, “Accounts” \| The leader wrote \| Everything about an account\. \| /);
  // Three decisions, and nothing that is decided is left out of the revisions under it.
  assert.match(drawn, /Approve \| Edit \| Decline \| Earlier revisions \| Revision 1 · Approved \| Proposed by Claude Code · Lead the login work · /);
});

test("the plan card says of each session it names what it would do and review, how well its identity is known, and whether its verdict would count", async () => {
  const data = teamSample("run");
  const [first, second] = data.card!.plan.proposal.tasks;
  const drawn = written(await part("PlanView", data));
  assert.match(
    drawn,
    new RegExp(
      `Codex · Auth \\| Does: “${first.title}”, “${second.title}”\\. \\| Listed by its agent · In this project · Identity by session id only, last seen `,
    ),
  );
  assert.match(
    drawn,
    new RegExp(
      `Claude Code · Docs and reviews \\| Reviews: “${first.title}”, “${second.title}”\\. \\| Listed by its agent · In this project · Corroborated identity, by the connection it holds now · May review here · Its verdict would count`,
    ),
  );
  const advice = { ...data.card!, sessions: data.card!.sessions.map((s) => ({ ...s, verdictWouldCount: false })) };
  assert.match(written(await part("PlanView", { ...data, card: advice })), /Its verdict would be advice only/);
});

test("the conversation says who said each thing, marks where the leader changed, and opens an update's short text to the original", async () => {
  const drawn = written(await part("Conversation", teamSample("run")));
  const at = "[^|]*";
  for (const line of [
    // The words first, then one line under them that says when.
    `You wrote \\| Get login stable by Friday, and keep the mobile build moving\\. \\|${at} \\| · Run goal`,
    `Leader changed to Claude Code · Lead the login work\\. What came before stays here\\.${at}`,
    // Who, in which part, when, then what it said.
    `Claude Code · Lead the login work \\| Leader \\|${at} \\| Login comes first\\.`,
    // Who, its part, the workstream and what Agent Connector recorded. Short, then its report; short, then the whole note word for word, as the session's own words.
    `Codex · Auth \\| Worker \\| Login fixes \\| Ready for review \\|${at} \\| Reset email bug fixed\\. Ready for review\\. \\| View rubric \\| Full report \\| `,
    `Codex · Mobile \\| Worker \\| Mobile app \\| Blocked \\| Needs you \\|${at} \\| The photo upload screen is done except for taking a new picture\\. That needs the camera package, and installing it requires approval\\. \\| View rubric \\| Full note \\| Codex · Mobile wrote \\| The photo upload screen is done except for taking a new picture\\. \\| That needs the camera package, and installing it requires approval\\. \\| I stopped there and made no other changes\\.`,
  ])
    assert.match(drawn, new RegExp(line));
  // A workstream omits the project goal and other workstreams' updates.
  const mobile = written(await part("Conversation", teamSample("run"), { filter: "ws-mobile" }));
  assert.doesNotMatch(mobile, /Get login stable by Friday/);
  assert.match(mobile, /Codex · Mobile \| Worker \| Mobile app \| Blocked/);
  assert.doesNotMatch(mobile, /Login fixes \| Ready for review|Docs cleanup \| Approved/);
  // A reviewer's verdict names it as the reviewer.
  assert.match(drawn, /Claude Code · Docs and reviews \| Reviewer \| Docs cleanup \| Approved \|/);
});

test("a task's rubric shows, for each criterion, what its worker says of it and what its reviewer found", async () => {
  const data = teamSample("run");
  const task = {
    ...data.tasks[0],
    criteria: data.tasks[0].criteria.slice(0, 3).map((c, i) => ({ ...c, reviewer: (["approved", "not-met", null] as const)[i] })),
  };
  assert.equal(task.criteria.length, 3);
  const drawn = written(await part("Tasks", { ...data, tasks: [task], earlier: [] }));
  const [met, unmet, none] = task.criteria.map((c) => c.text);
  assert.ok(
    drawn.includes(
      `Rubric | ${met} | Worker: says met · Reviewer: | approved the work | ${unmet} | Worker: says met · Reviewer: | not met | ${none} | Worker: says met · Reviewer: no verdict yet | `,
    ),
    drawn,
  );
});

test("the run's status shows the turns used of its limit, its pause and stop, and each turn that didn't finish", async () => {
  const data = teamSample("run");
  const drawn = written(await part("RunStatus", data));
  assert.match(drawn, /^Run status \| Agent turns \| .*Edit limit \| 14 \| \/ 30 used \| 16 left \| Pause this run \| Stop run \| /);
  assert.match(drawn, /Turns that didn't finish \| 1 \| Codex · Mobile \| was interrupted \| Started at /);
  const paused = written(await part("RunStatus", teamSample("paused")));
  assert.match(paused, /Resume this run \| Stop run/);
  assert.doesNotMatch(paused, /Pause this run/);
});

test("the leader's section says who leads, whether it is ready, and whether it assigns directly or proposes", async () => {
  const data = teamSample("run");
  const leader = async (offers: boolean | null) => written(await part("Leader", { ...data, leader: { ...data.leader!, offers } }));
  assert.match(await leader(true), /^Leader \| Claude Code · Lead the login work \| Ready \| Assigns directly\. \| Change leader \| /);
  assert.match(await leader(false), /Ready \| Proposes for approval\. \| /);
  assert.match(written(await part("Leader", teamSample("leader-closed"))), /Claude Code · Lead the login work \| Leader closed \| /);
  assert.match(written(await part("Leader", teamSample("no-leader"))), /^Leader \| Nobody leads this run \| No leader \| /);
});

test("the whole room: who is in the team, the one conversation with its composer, and the overview with what needs the owner, progress and the run, in each state", async () => {
  const { TeamPage } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  assert.equal(readFileSync(new URL("../web/src/TeamPage.tsx", import.meta.url), "utf8").split(EMPTY_AT_FIRST).length, 2, "it begins with the data given here");
  const page = async (state: Parameters<typeof teamSample>[0]) => {
    begun.load = { state: "sample", sample: state, data: teamSample(state) };
    const none = () => {};
    const props = { project: { id: "p", name: "my-app" }, context: {}, changes: new EventTarget(), hasTask: () => true };
    return written(renderToStaticMarkup(createElement(TeamPage, { ...props, openTask: none, openSession: none, openMessaging: none })));
  };
  try {
    const run = await page("run");
    for (const each of [
      // The left column: a filter over the one conversation, each workstream on one line with how many of its tasks are
      // done and how many items need the owner at the line's end (the whole note is the row's tooltip).
      // Under each workstream are its sessions, each with its part and what it does now: one tree, with a search over it.
      /^Project \| Sample project \| Search workstreams and sessions \| Workstreams \| # \| All workstreams \| 1\/7, 1 blocked \| 7 \| Login fixes \| 0\/3 \| 3 \| Hide the sessions of Login fixes \| Codex \| Codex · \| Auth \| Worker · Working on “Fix the reset email bug” \| Claude Code \| Claude Code · \| Docs and reviews \| Reviewer · Reviewing “Fix the reset email bug” · also in Mobile app \| Mobile app \| 0\/3, 1 blocked \| 4 \| Hide the sessions of Mobile app \| Codex \| Codex · \| Mobile \| Waiting \| · Worker · Working on “Retry failed uploads” \| Docs cleanup \| 1\/1 \| # \| Pricing ideas \| hidden from agents \| /,
      // Then the sessions with a part in the whole project: the leader.
      / \| Whole project \| Claude Code \| Claude Code · \| Lead the login work \| Leader · Available · also in Docs cleanup \| What leaders can read \| /,
      // The centre: the conversation, with the plan and the tasks one press away, and the leader chosen in its header.
      // How many work is said of the project, apart from how the run stands.
      // What was sent and done without the owner is one press away too.
      /Team chat \| Sample project · Working · 7 wait for you · Across the project: 4 agents, 1 working \| Made-up data \| Conversation \| Plan \| Tasks and rubrics \| Activity \| Leader · Claude Code · Lead the login work \| .*You wrote \| /,
      // The composer stays under it, names the one session a message goes to over its field, and says that writing isn't approving.
      // The overview begins with the one pause that covers every project, named so, and with who leads what is shown.
      /To \| Claude Code · Lead the login work \| · sample-l… \| Leader · Whole project \| Change \| Quick prompts \| Enter to send · Shift\+Enter for a new line \| Send \| A plan waits for your approval\. Writing here doesn't approve it\. \| Overview \| Working \| Pause all projects \| Codex · Auth is in a turn\. \| Leader \| Claude Code · Lead the login work \| Claude Code · Whole project \| Ready \| Change leader \| Needs you \(7\) \| /,
      // Every kind of item that needs the owner has its card.
      /Needs you \(7\) \| Approve revision 2 of the plan\? \| Plan \| .*A session asks permission \| Permission \| .*Build the photo upload screen \| Blocked \| .*Codex · Mobile wrote \| Taking a new picture needs the camera package.*Retry failed uploads \| Disagreement \| .*A wake-up may not have arrived \| Uncertain \| .*Progress \| /,
      // Progress for all of it and for each workstream, with its tasks on request, then the run.
      /Progress \| Tasks done \| 1 of 7 \| 1 changed after approval\.[^|]* \| Login fixes \| 0 of 3 \| Fix the reset email bug \| In review \| Open \| .*Docs cleanup \| 1 of 1 \| Check the setup guide \| Done, after its review \| Open \| Run status \| Agent turns \| /,
      /Run status \| Agent turns \| .*Edit limit \| 14 \| \/ 30 used \| 16 left \| Pause this run \| Stop run \| /,
    ])
      assert.match(run, each);
    // The states the plan names, each said at the top or in its place.
    const states = {
      // Nobody to write to: the header and the composer both lead to choosing one, and the run's card says what it waits for.
      "no-leader":
        /Working · 8 wait for you · No leader · Across the project: [^|]* \| .*Tasks and rubrics \| Activity \| Choose a leader \| .*Nobody leads yet\. Choose a leader to write to\. \| Choose a leader \| Overview \| Working \| Pause all projects \| Codex · Auth is in a turn\. \| Needs you \(8\) \| Choose who leads this run \| No leader \| /,
      "leader-closed":
        /Working · 8 wait for you · Leader closed · Across the project: [^|]* \| .*Claude Code · Lead the login work is closed\. Agent Connector doesn't open it[^|]* \| Choose a leader \| Overview/,
      "subscription-only":
        /Overview \| Waits for you \| Pause all projects \| A plan waits for your approval\. 6 more under Needs you\. \| Billing holds some agents \| .*Subscription Only/,
      paused: /Overview \| Run paused \| Pause all projects \| This run is paused \| .*Resume this run \| Stop run/,
      "paused-all": /Overview \| Everything paused \| Resume all projects \| Everything is paused \| /,
      limit: /Overview \| Turn limit reached \| Pause all projects \| The turn limit is reached \| /,
      nothing: /Overview \| Nothing to do \| Pause all projects \| Nothing to do right now \| .*Needs you \| Nothing needs you\./,
      // Before a run and after one the room is the same room: the leader can be written to, and a run is one press away.
      "no-run":
        /Team chat \| Sample project · No Team run · Across the project: 3 agents, 1 working \| .*No Team run \| · No Team assignments \| .*To \| Claude Code · Lead the login work \| · sample-l… \| Leader · Whole project \| Change \| .*Start a team run… \| Send \| A message is ordinary chat and gives nobody a task\.[^|]* \| Overview \| No Team run \| .*Run status \| Start a run…/,
      ended:
        /Run completed · Across the project: 3 agents \| .*The run ended\.[^|]* \| .*To \| Claude Code · Lead the login work \| · sample-l… \| Leader · Whole project \| Change \| .*Start a team run… \| Send \| [^|]* \| Overview \| Run completed \| Pause all projects \| This run has ended \| /,
    } as const;
    for (const [state, says] of Object.entries(states)) assert.match(await page(state as keyof typeof states), says, state);
  } finally {
    delete begun.load;
  }
});

test("a folded update opens to everything its session wrote and reported, as it did before another came after it", async () => {
  const { Conversation } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const base = teamSample("run");
  const update = { kind: "update" as const, session: base.sessions[1].session, task: "t-reset", workstream: "ws-login", did: "progress" as const };
  const note = "Checked the reset mail.\nThe link is right.\nThe third line: the token expires too early.";
  const first = { ...update, id: "a", at: 1, summary: null, original: note, report: null };
  const second = { ...update, id: "b", at: 2, summary: null, original: "Now on the token.", report: null };
  const draw = (conversation: object[]) =>
    text(renderToStaticMarkup(createElement(Conversation, { data: { ...base, conversation }, filter: null, seeTask() {} })));
  // Alone, the note opens to all three of its lines.
  const third = /The link is right\.\nThe third line: the token expires too early\./;
  assert.match(draw([first]), third);
  // Another update from the same session about the same task folds it under the newer one. It still opens to all of it.
  const folded = draw([first, second]);
  assert.match(folded, /1 earlier update on this/);
  assert.equal(folded.split("team-update").length, draw([first]).split("team-update").length, "the two are one update in the feed");
  assert.match(folded, third, "the folded update's third line can still be read");
  // And to the report it came with.
  const reported = {
    ...update,
    id: "r",
    at: 1,
    summary: "Halfway.",
    original: null,
    report: {
      task: { revision: 1, acceptance: ["It works."] },
      progress: { schema: "report/1", revision: 1, summary: "Halfway.", criteria: [{ index: 0, status: "in-progress" }], next: "Write the tests." },
    },
  };
  const both = draw([reported, second]);
  assert.match(both, /1 earlier update on this/);
  assert.match(both, /Full report/);
  assert.match(both, /Next, the agent says: Write the tests\./);
});

test("a run's goal that the project's coordinator wrote is drawn as that session's, and never as the owner's message", async () => {
  const { Conversation } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const base = teamSample("run");
  const goal = { kind: "owner" as const, id: "goal", at: 1, text: "Make search fast." };
  const draw = (conversation: object[]) =>
    text(renderToStaticMarkup(createElement(Conversation, { data: { ...base, conversation }, filter: null, seeTask() {} })));
  // The owner's own goal, as before: theirs, with what a message of theirs offers.
  const own = draw([goal]);
  assert.match(own, /Make search fast\./);
  assert.match(own, /Run goal/);
  assert.doesNotMatch(own, /under its authority/);
  // The coordinator's: named with its session where the record of the start is still listed, and without it too.
  const by = base.sessions[2];
  const theirs = draw([{ ...goal, delegated: { session: by.session } }]);
  const { sessionName } = await vite.ssrLoadModule("/src/team-view.ts");
  assert.ok(theirs.includes(`Run goal · written by ${sessionName(base, by.session)} under its authority, not by you`), theirs);
  assert.match(theirs, /Make search fast\./);
  const unnamed = draw([{ ...goal, delegated: { session: null } }]);
  assert.ok(unnamed.includes("Run goal · written by the project's coordinator under its authority, not by you"), unnamed);
  for (const drawn of [theirs, unnamed]) {
    assert.doesNotMatch(drawn, /team-line--owner/);
    assert.doesNotMatch(drawn, /Use as run goal|Copy message|Delivery receipt/);
  }
});

test("a message that wasn't delivered says where sending it again goes, and is never offered to a session that no longer leads", async () => {
  const { Conversation } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const { feed, NO_FILTER } = await vite.ssrLoadModule("/src/team-room.ts");
  const base = teamSample("run");
  const lead = base.leader!.session;
  const docs = "claude:sample-docs";
  const refused = {
    id: "m1",
    session: lead,
    text: "Please go ahead",
    at: base.conversation.at(-1)!.at + 1000,
    state: "refused",
    reason: "The session closed.",
    // What it said of itself when it was written, as its record keeps: it is sent again only as that.
    leading: { project: base.project, run: base.run!.id, designation: base.leader!.designation },
  };
  const draw = (data: TeamPageData) =>
    written(
      renderToStaticMarkup(
        createElement(Conversation, { data, filter: null, items: feed(data, NO_FILTER, [refused]), seeTask() {}, again() {}, takeBack() {} }),
      ),
    );
  // The session it was written to still leads: the button names it.
  assert.match(
    draw(base),
    /You wrote \| Please go ahead \|[^|]*\| · Not delivered \| .*Not delivered: \| The session closed\. \| Send again to Claude Code · Lead the login work \| Edit it$/,
  );
  // Another session leads now. The message says who it was for, and only taking it back is offered.
  const changed = draw({ ...base, leader: { ...base.leader!, session: docs } });
  assert.doesNotMatch(changed, /Send again/);
  assert.match(
    changed,
    /You wrote \| Please go ahead \|[^|]*\| · to Claude Code · Lead the login work \| · Not delivered \| .*Not delivered: \| The session closed\. \| It was written to Claude Code · Lead the login work, which doesn't lead now\. Edit it to send it to Claude Code · Docs and reviews\. \| Edit it$/,
  );
});

// ---- what the second review of the Team room found, as it is drawn (the rules: test/team-room-round2.test.ts) ----

test("on data that isn't current the composer keeps what is typed and sends nothing, and a message isn't offered to be sent again", async () => {
  const { TeamComposer } = await vite.ssrLoadModule("/src/TeamComposer.tsx");
  const { Conversation } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const { feed, NO_FILTER, recipient } = await vite.ssrLoadModule("/src/team-room.ts");
  const data = teamSample("run");
  const composer = (fresh: string) =>
    renderToStaticMarkup(
      createElement(TeamComposer, {
        data,
        to: recipient(data, fresh),
        toNow: () => recipient(data, fresh),
        sent: [],
        send: async () => true,
        draft: "Go ahead with the merge.",
        setDraft() {},
        note: "It goes into the leader's own conversation.",
        onFix() {},
        field: { current: null },
      }),
    );
  const send = (html: string) => html.match(/<button[^>]*>(?:(?!<\/button>).)*Send<\/button>/)?.[0].match(/^<button[^>]*>/)?.[0] ?? "";
  const field = (html: string) => html.match(/<textarea[^>]*>/)?.[0] ?? "";
  // Current: the text can be sent.
  const current = composer("current");
  assert.ok(send(current) && !/aria-disabled="true"/.test(send(current)), "on current data Send is ready");
  assert.match(written(current), /It goes into the leader's own conversation\.$/);
  // The owner changed the leader, and the read after it wasn't answered: the page still shows the former leader.
  const stale = composer("stale");
  assert.match(send(stale), /aria-disabled="true"/, "Send sends nothing");
  assert.ok(field(stale) && !/\sdisabled/.test(field(stale)), "the field still takes text: what is typed isn't lost to a read that failed");
  assert.match(stale, />Go ahead with the merge\.<\/textarea>/);
  assert.match(
    written(stale),
    /Agent Connector didn't answer, so who leads may have changed\. Nothing is sent until the team has been read again\. \| Try again$/,
  );
  // Between the page's own change and the read after it: the same, without a way to ask again, which is under way.
  const reading = composer("reading");
  assert.match(send(reading), /aria-disabled="true"/);
  assert.match(written(reading), /Reading the team again…$/);
  assert.doesNotMatch(written(reading), /Try again/);

  // A message that wasn't delivered: sending it again is offered on current data only.
  const refused = {
    id: "m1",
    session: data.leader!.session,
    text: "Please go ahead",
    at: data.conversation.at(-1)!.at + 1000,
    state: "refused",
    reason: "The session closed.",
    leading: { project: data.project, run: data.run!.id, designation: data.leader!.designation },
  };
  const talk = (fresh: string) =>
    written(
      renderToStaticMarkup(
        createElement(Conversation, { data, filter: null, items: feed(data, NO_FILTER, [refused]), seeTask() {}, again() {}, takeBack() {}, fresh }),
      ),
    );
  assert.match(talk("current"), /\| Send again to Claude Code · Lead the login work \| Edit it$/);
  assert.doesNotMatch(talk("stale"), /Send again/);
  assert.match(talk("stale"), /Not delivered: \| The session closed\. \| Agent Connector didn't answer, so who leads may have changed\.[^|]* \| Edit it$/);
});

test("a long name shared by two sessions is drawn with what tells them apart outside the part that is cut, and with the whole name to hover", async () => {
  const { TeamRail } = await vite.ssrLoadModule("/src/TeamRail.tsx");
  const { TeamComposer } = await vite.ssrLoadModule("/src/TeamComposer.tsx");
  const { TeamPage, Leader } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const { recipient, roster } = await vite.ssrLoadModule("/src/team-room.ts");
  const base = teamSample("same-names" as Parameters<typeof teamSample>[0]);
  const title = "Codex · Review the changes to the login screen and verify the mobile regression tests";
  const twin = "codex:7f3a9c21-sample-review";
  const led = { ...base, leader: { ...base.leader!, session: twin } };
  // The name in two elements: the label, which is cut where it doesn't fit, and the mark, which never is.
  const name = (before: string, mark: string) =>
    `<span class="team-name" title="${title} · ${mark}"><span class="team-name-label">${before}${title}</span><span class="team-name-mark"> · ${mark}</span></span>`;
  // The left column.
  const rail = text(
    renderToStaticMarkup(
      createElement(TeamRail, {
        roster: roster(base),
        place: { stream: null, session: null, seen: 0 },
        onPlace() {},
        project: { id: "p", name: "my-app" },
        projects: [],
        onProject() {},
      }),
    ),
  );
  for (const mark of ["7f3a9c21…", "b84e0d56…"]) assert.ok(rail.includes(name("", mark)), `the left column, ${mark}`);
  // The composer's line that says who a message goes to.
  const to = text(
    renderToStaticMarkup(
      createElement(TeamComposer, {
        data: led,
        to: recipient(led),
        toNow: () => recipient(led),
        sent: [],
        send: async () => true,
        draft: "",
        setDraft() {},
        note: "",
        onFix() {},
        field: { current: null },
      }),
    ),
  );
  // The row over the field: the name in its two parts, and the whole key to hover, so two sessions of one name are never one.
  const row = to.slice(to.indexOf('<span class="team-compose-to"'), to.indexOf("<textarea"));
  assert.ok(row.startsWith(`<span class="team-compose-to" title="${title} · 7f3a9c21…\n${twin}">`), "the composer's recipient, with its key");
  assert.ok(row.includes(name("", "7f3a9c21…")), "the composer's recipient");
  // The header's leader button.
  begun.load = { state: "sample", sample: "same-names", data: led };
  try {
    const none = () => {};
    const page = text(
      renderToStaticMarkup(
        createElement(TeamPage, {
          project: { id: "p", name: "my-app" },
          context: {},
          changes: new EventTarget(),
          hasTask: () => true,
          openTask: none,
          openSession: none,
          openMessaging: none,
        }),
      ),
    );
    assert.ok(page.includes(`<span class="team-leader-name">${name("Leader · ", "7f3a9c21…")}</span>`), "the header's leader button");
  } finally {
    delete begun.load;
  }
  // A closed select shows one line: a long choice is written out under it as well.
  const dialog = written(
    renderToStaticMarkup(
      createElement(Leader, {
        data: led,
        send: async () => true,
        control: () => ({ busy: false, disabled: false }),
        outcome: () => null,
        section: { current: null },
      }),
    ),
  );
  assert.ok(dialog.includes(`Chosen: ${title} · 7f3a9c21…`), "the leader's select says its long choice in full");
  // The stylesheets keep the mark whole: it never shrinks and never wraps, and the label beside it is what is cut.
  const css = (file: string) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
  assert.match(css("team.css"), /\.team-name-label \{[^}]*min-width: 0;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*\}/);
  assert.match(css("team.css"), /\.team-name-mark \{[^}]*flex: none;[^}]*\}/);
  assert.match(css("ui/ui.css"), /\.ui-menu-label-text \{[^}]*min-width: 0;[^}]*overflow: hidden;[^}]*\}/);
  assert.match(css("ui/ui.css"), /\.ui-menu-tail \{[^}]*flex: none;[^}]*white-space: nowrap;[^}]*\}/);
});

test("the form that makes a workstream is drawn with what was typed while it saves, after a save failed, and while nothing can be created", async () => {
  const { NewStream } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const draw = (more: object) =>
    renderToStaticMarkup(
      createElement(NewStream, { project: { id: "p", name: "my-app" }, name: "Login fixes", setName() {}, busy: false, why: null, create() {}, ...more }),
    );
  const field = (html: string) => html.match(/<input[^>]*>/)?.[0] ?? "";
  const create = (html: string) => html.match(/<button[^>]*>(?:<span[^>]*><\/span>)?Create workstream<\/button>/)?.[0] ?? "";
  // While it is being saved: the form is there, with the name. The workbench takes no other change of the grouping
  // meanwhile and withdraws the way to create one, which once took the whole form away.
  const saving = draw({ busy: true, create: undefined });
  assert.match(field(saving), /value="Login fixes"/);
  assert.match(field(saving), /\sdisabled/);
  assert.match(create(saving), /aria-busy="true"/);
  // After the engine refused it: the name, and why.
  const failed = draw({ why: "A workstream with this name exists." });
  assert.match(field(failed), /value="Login fixes"/);
  assert.match(field(failed), /aria-invalid="true"/);
  assert.match(written(failed), /A workstream with this name exists\./);
  assert.ok(create(failed) && !/\sdisabled|aria-busy/.test(create(failed).replace(/class="[^"]*"/, "")), "it can be tried again");
  // Where none can be created just now, what was typed stays and the form says why it waits.
  const waits = draw({ create: undefined });
  assert.match(field(waits), /value="Login fixes"/);
  assert.match(written(waits), /A workstream can't be created just now[^|]*What you typed stays here\./);
  assert.match(create(waits).replace(/class="[^"]*"/, ""), /\sdisabled/);
});

test("a message that may have arrived says so, is never called not sent, and can be taken out of the feed once the owner saw that it arrived", async () => {
  const { Conversation } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const { feed, NO_FILTER, LOST_ANSWER } = await vite.ssrLoadModule("/src/team-room.ts");
  const data = teamSample("run");
  const lost = {
    id: "local:1:1",
    session: data.leader!.session,
    text: "Merge it when the checks pass.",
    at: data.conversation.at(-1)!.at + 1000,
    state: "unknown",
    reason: LOST_ANSWER,
    leading: { project: data.project, run: data.run!.id, designation: data.leader!.designation },
  };
  const html = renderToStaticMarkup(
    createElement(Conversation, { data, filter: null, items: feed(data, NO_FILTER, [lost]), seeTask() {}, again() {}, takeBack() {}, dismiss() {} }),
  );
  assert.match(html, /<li class="team-line team-line--owner team-line--newest" data-state="unknown">/);
  const said = written(html);
  assert.doesNotMatch(said, /Not sent/);
  assert.match(
    said,
    /Merge it when the checks pass\. \| .*Delivery not known \| .*Not known whether it was delivered: Agent Connector's answer didn't arrive, so the message may have been sent all the same\. Look in the session's conversation before you send it again\. \| Send again to Claude Code · Lead the login work \| It arrived: remove this \| Edit it$/,
  );
});

test("where a filter leaves nothing of the updates that were read, the earlier ones can still be asked for", async () => {
  const { Conversation } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const data = { ...teamSample("run"), moreUpdates: 46 };
  const draw = (more: object) =>
    written(renderToStaticMarkup(createElement(Conversation, { data, filter: null, items: [], seeTask() {}, seeEarlier() {}, ...more })));
  // An agent's filter with no update of its own among the newest ones: what it wrote may be further back.
  assert.equal(draw({ narrowed: true }), "46 earlier updates from agents aren't shown. | Show earlier updates | Nothing in the updates read so far matches.");
  // With nothing more to read, nothing is offered.
  assert.equal(
    written(renderToStaticMarkup(createElement(Conversation, { data: { ...data, moreUpdates: 0 }, filter: null, items: [], narrowed: true, seeTask() {} }))),
    "Nothing in the conversation matches.",
  );
});

// ---- what the third review of the Team room found beside its blocking finding ----

test("with Team on nowhere, the room's address reads nothing that this browser kept of the room", async () => {
  const { TeamRoom } = await vite.ssrLoadModule("/src/TeamRoom.tsx");
  const { ROOM_KEY } = await vite.ssrLoadModule("/src/team-room.ts");
  // A browser in which Team was on once: the room it kept is still in its storage.
  const read: string[] = [];
  const storage = {
    getItem(key: string) {
      read.push(key);
      return key === ROOM_KEY ? JSON.stringify({ project: "b", side: false, places: {} }) : null;
    },
    setItem() {},
    removeItem() {},
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  const none = () => {};
  const board = { projects: [{ project: "a", mode: "off", team: "off" }], tasks: [] };
  const page = { context: {}, changes: new EventTarget(), hasTask: () => true, openTask: none, openSession: none, openMessaging: none, board };
  try {
    // `?view=team` while no project has Team on: the room shows a project's setup, and nothing of Team was read from
    // the browser, also where it kept the room of a project that had Team on once.
    const off = written(
      renderToStaticMarkup(
        createElement(TeamRoom, {
          ...page,
          projects: [
            { id: "a", name: "First", on: false },
            { id: "b", name: "Second", on: false },
          ],
        }),
      ),
    );
    assert.match(off, /^Team \| Project \| First · Team off \| Second · Team off \| a \| Set up Team for this project \|/);
    assert.deepEqual(
      read.filter((key) => key.includes("team")),
      [],
      "nothing the room kept is read while Team is on nowhere",
    );
    // Where a project has Team on, what was kept is read, and the room opens on the project chosen last.
    begun.load = { state: "failed" };
    const on = renderToStaticMarkup(
      createElement(TeamRoom, {
        ...page,
        projects: [
          { id: "a", name: "First", on: true },
          { id: "b", name: "Second", on: true },
        ],
      }),
    );
    assert.ok(read.includes(ROOM_KEY), "with Team on, the room reads what it kept");
    assert.ok(on.includes("Second") && !on.includes("First"), "and opens on the project it was left on");
  } finally {
    delete begun.load;
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

test("the strip over the composer is there once somebody leads or a run is open, and says nothing where neither is so", async () => {
  const { TeamNow } = await vite.ssrLoadModule("/src/TeamNow.tsx");
  const strip = (data: TeamPageData) =>
    written(
      renderToStaticMarkup(
        createElement(TeamNow, {
          data,
          sent: [],
          current: true,
          fixed: data.at,
          list: "open",
          narrow: false,
          seePlan() {},
          seeNeed() {},
          seeTask() {},
          seeTasks() {},
        }),
      ),
    );
  const quiet = teamSample("no-run");
  assert.match(strip(quiet), /No activity details available/);
  assert.match(strip(quiet), /No Team run \| · No Team assignments/);
  assert.equal(strip({ ...quiet, leader: null }), "");
  // Nobody leads an open run: that is the owner's to settle, and is said.
  assert.match(strip(teamSample("no-leader")), /Needs you: /);
});

test("a blocked session's reason in the strip is drawn as its writer formatted it, by the page's one renderer", async () => {
  const { TeamNow } = await vite.ssrLoadModule("/src/TeamNow.tsx");
  const base = teamSample("run");
  const data = {
    ...base,
    tasks: base.tasks.map((t) => (t.column === "blocked" ? { ...t, blocker: "I need **one key** for `mail.ts`. <b>Not a tag</b>" } : t)),
  };
  const html = renderToStaticMarkup(
    createElement(TeamNow, {
      data,
      sent: [],
      current: true,
      fixed: data.at,
      list: "open",
      narrow: false,
      seePlan() {},
      seeNeed() {},
      seeTask() {},
      seeTasks() {},
    }),
  );
  const said = /<q class="team-now-said">(.*?)<\/q>/.exec(html)?.[1] ?? "";
  assert.match(said, /<strong>one key<\/strong>/);
  assert.match(said, /<code[^>]*>mail\.ts<\/code>/);
  assert.match(said, /&lt;b&gt;Not a tag&lt;\/b&gt;/);
});

test("in a short room the strip is one line that keeps how the leader stands, what waits for the owner, and the way to all of it", async () => {
  const { TeamNow } = await vite.ssrLoadModule("/src/TeamNow.tsx");
  const { TeamComposer } = await vite.ssrLoadModule("/src/TeamComposer.tsx");
  const { activityLine, assignments } = await vite.ssrLoadModule("/src/team-activity.ts");
  const { briefly, recipient } = await vite.ssrLoadModule("/src/team-room.ts");
  const strip = (data: ReturnType<typeof teamSample>, short: boolean, whole = false) =>
    renderToStaticMarkup(
      createElement(TeamNow, {
        data,
        sent: [],
        current: true,
        fixed: data.at,
        list: "open",
        narrow: true,
        short,
        whole,
        seePlan() {},
        seeNeed() {},
        seeTask() {},
        seeTasks() {},
      }),
    );
  for (const state of ["run", "no-run", "no-leader", "paused"] as const) {
    const data = teamSample(state);
    const [line, all] = [strip(data, true), strip(data, false)];
    const doing = activityLine(data, [], data.at);
    const { decision, says } = assignments(data, []);
    assert.match(line, /class="team-now team-now--line"/, state);
    assert.doesNotMatch(all, /team-now--line|Show all of it/, state);
    // The words are the strip's own. The leader's state and what waits come before what may be cut.
    const words = /<p class="team-now-text">(.*?)<\/p>/.exec(line)?.[1].replace(/&quot;|“|”/g, "") ?? "";
    const waits = decision && (decision.plan ? says : `Needs you: ${decision.text}`).replace(/[“”]/g, "");
    const first = [doing?.state, waits ?? undefined].filter(Boolean).join("\u00a0· ");
    assert.ok(words.startsWith(first), `${state}: ${words}`);
    if (!waits) assert.ok(words.endsWith(says), `${state}: ${words}`);
    // Whose message the activity belongs to comes before the activity: the end may be cut, and then neither is shown.
    if (doing) assert.ok(words.indexOf(doing.brief) > 0 && words.indexOf(doing.brief) < words.indexOf(doing.seen[0]), `${state}: ${words}`);
    // The button that goes to the decision is whole beside it, and another opens the strip.
    assert.equal(/>(Review the plan|See it)<\/button>/.test(line), decision !== null, state);
    assert.match(line, /<button[^>]*aria-label="Show all of it"[^>]*>/, state);
    assert.match(line, /aria-expanded="false"/, state);
    // The last of the section either way, so a press leaves the button where it was and the keyboard on it.
    const opened = strip(data, true, true);
    assert.match(opened, /<button[^>]*aria-label="Show one line of it"[^>]*aria-expanded="true"/, state);
    assert.doesNotMatch(opened, /team-now--line/, state);
    for (const html of [line, opened, all]) assert.equal(/aria-expanded="[^"]+"(?:(?!<button).)*<\/section>$/.test(html), html !== all, state);
  }
  // Under the field, the hint is only read aloud. Why nothing can be sent is shown, in the one line there is for it.
  const composer = (state: "run" | "no-leader", shortRoom: boolean) => {
    const data = teamSample(state);
    const to = recipient(data);
    return renderToStaticMarkup(
      createElement(TeamComposer, {
        data,
        to,
        toNow: () => to,
        sent: [],
        send: async () => true,
        draft: "",
        setDraft() {},
        note: "The hint.",
        shortRoom,
        onFix() {},
        field: { current: null },
      }),
    );
  };
  assert.match(composer("run", true), /<span class="sr-only">The hint\.<\/span>/);
  assert.match(composer("run", false), /<span class="team-compose-note">The hint\.<\/span>/);
  assert.match(composer("no-leader", true), /<span class="team-compose-note" role="status">Nobody leads yet\.<button/);
  assert.match(composer("no-leader", false), /<span class="team-compose-note" role="status">Nobody leads yet\. Choose a leader to write to\.<button/);
  const led = teamSample("run");
  const as = (its: { open?: boolean; replies?: boolean }) =>
    recipient({ ...led, sessions: led.sessions.map((s) => (s.session === led.leader?.session ? { ...s, ...its } : s)) });
  assert.equal(briefly(recipient(led)), null);
  for (const [to, says] of [
    [recipient(teamSample("no-leader")), /^Nobody leads yet\.$/],
    [as({ open: false }), /session is closed\. Open it in its own app\.$/],
    [as({ replies: false }), /^Nothing can be sent to this leader from here\.$/],
    [recipient(led, "stale"), /^Nothing is sent until the team is read again\.$/],
    [recipient(led, "reading"), /^Reading the team again…$/],
  ] as const) {
    assert.match(briefly(to), says);
    assert.ok(briefly(to).length < 60, briefly(to));
  }
});

test("a project of hundreds of sessions is drawn as a column of workstreams: sessions are drawn where the owner is, and nowhere else", async () => {
  const { TeamRail } = await vite.ssrLoadModule("/src/TeamRail.tsx");
  const { roster } = await vite.ssrLoadModule("/src/team-room.ts");
  const { groupRoster } = await vite.ssrLoadModule("/src/team-roster.ts");
  // Forty workstreams of fifteen sessions each, two agents by turns, every name shared by two sessions of one agent in
  // each workstream, and two sessions in no workstream: 602 sessions.
  const small = roster(teamSample("run"));
  const [one] = small.sessions;
  const workstreams = Array.from({ length: 40 }, (_, w) => ({
    id: `w${w}`,
    name: `Stream ${String(w).padStart(2, "0")}`,
    purpose: "",
    hiddenFromAgents: false,
    tasks: { total: 0, done: 0, blocked: 0, review: 0 },
    note: "",
    needs: 0,
  }));
  const session = (id: string, agent: string, name: string, workstream: string | null) => ({
    ...one,
    session: `${agent}:${id}`,
    agent,
    name,
    label: undefined,
    state: "open",
    leader: false,
    role: "Worker",
    activity: "Available",
    place: { workstream },
    whole: false,
    also: [],
  });
  const sessions = workstreams.flatMap((w, at) =>
    Array.from({ length: 15 }, (_, n) => session(`s-${at}-${n}`, n % 2 ? "codex" : "claude", `Review part ${at}-${n >> 1}`, w.id)),
  );
  sessions.push(session("loose-1", "codex", "Loose one", null), session("loose-2", "codex", "Loose two", null));
  const large = { ...small, workstreams, sessions, groups: groupRoster(workstreams, sessions) };
  assert.equal(large.sessions.length, 602);
  const rail = (place: object, headed = false, waiting = new Set<string>()) => {
    const began = performance.now();
    const html = renderToStaticMarkup(
      createElement(TeamRail, {
        roster: large,
        waiting,
        place: { stream: null, session: null, seen: 0, ...place },
        onPlace() {},
        openSession() {},
        project: { id: "p", name: "p" },
        projects: [],
        onProject() {},
        headed,
      }),
    );
    return { html, ms: performance.now() - began, rows: (html.match(/aria-label="Open the conversation of /g) ?? []).length };
  };
  // Nothing selected: every workstream is a row that says how many sessions it has, a search is offered, and the only
  // sessions drawn are the two that are in no workstream.
  const all = rail({});
  assert.equal((all.html.match(/aria-label="Show the 15 sessions of Stream \d\d"/g) ?? []).length, 40);
  assert.equal(all.rows, 2);
  const folded = rail({}, true, new Set(["claude:s-7-14", "codex:s-7-13", "codex:s-8-13", "absent:other"]));
  assert.equal(folded.rows, 2);
  assert.deepEqual(text(folded.html).match(/Waiting · \d+/g), ["Waiting · 2", "Waiting · 1"]);
  assert.match(all.html, /type="search"/);
  // Two loose sessions and five from each provider in the selected workstream, in either organization mode.
  const picked = rail({ stream: "w7" });
  assert.equal(picked.rows, 12);
  assert.match(picked.html, /aria-label="Hide the sessions of Stream 07"/);
  assert.equal((picked.html.match(/aria-label="Show the 15 sessions of Stream \d\d"/g) ?? []).length, 39);
  const headed = rail({ stream: "w7" }, true);
  assert.equal(headed.rows, 12);
  assert.match(text(headed.html), /Show 3 more/);
  assert.match(text(headed.html), /Show 2 more/);
  // Selection and waiting retain their position beyond the limit. No double count, even for a selected waiting session.
  const late = rail({ session: "codex:s-7-13" }, true, new Set(["claude:s-7-14", "codex:s-7-13", "unlisted:other"]));
  assert.equal(late.rows, 14);
  assert.equal((late.html.match(/ui-dot--warning/g) ?? []).length, 2);
  assert.equal((late.html.match(/Waiting · Worker"/g) ?? []).length, 2);
  assert.doesNotMatch(late.html, /Waiting · Worker · Available/);
  assert.equal((late.html.match(/aria-pressed="true"/g) ?? []).length, 1);
  assert.match(text(late.html), /Show 1 more/);
  assert.match(text(late.html), /Show 2 more/);
  assert.equal(rail({ session: "codex:s-7-13" }, true).rows, 13);
  // A session selected: its workstream is the one that is open, and the session is the row that is marked.
  const within = rail({ session: "codex:s-31-5" });
  assert.equal(within.rows, 12);
  assert.match(within.html, /aria-label="Hide the sessions of Stream 31"/);
  assert.equal((within.html.match(/aria-pressed="true"/g) ?? []).length, 1);
  // Its size doesn't grow with the project's sessions: the folded column is a fraction of all of it drawn open.
  const open = (sessions.length * (picked.html.length - all.html.length)) / 15;
  assert.ok(all.html.length < open / 8, `${all.html.length} of ${Math.round(open)}`);
  // Told, not asserted: how long the column takes to draw here.
  console.log(`602 sessions in 40 workstreams: folded ${all.ms.toFixed(1)} ms, one open ${picked.ms.toFixed(1)} ms, ${all.html.length} characters folded.`);
});
