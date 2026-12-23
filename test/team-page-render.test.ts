// What the owner reads on the Team page's plan card and in Project details, rendered by the page's own components:
// everything the engine says about a plan is on the card, and a project with Team off looks as it did before Team.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { PlanCard, TeamPageData } from "../web/src/team-contract.ts";
import { draftOf } from "../web/src/team-plan-edit.ts";
import { teamSample } from "../web/src/team-sample.ts";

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
