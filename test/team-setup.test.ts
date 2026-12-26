// Setting Team up from the Team destination (web/src/TeamSetup.tsx, web/src/team-setup.ts; docs/team.md, "Setting Team
// up"): which projects it lists and which one it opens on, what the setup of a project with Team off says and offers,
// that nothing is saved by opening it, and that a confirmed save is made only while what is saved is what was shown.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { Board } from "../src/api-types.ts";
import {
  CLAIMS_NEEDED,
  CLAIMS_OFF_IN_ROOM,
  chosenAfterEnabling,
  claimsStepRefused,
  saveIfStill,
  setupState,
  type TeamProject,
  teamKept,
  teamProject,
  teamProjects,
} from "../web/src/team-setup.ts";
import { roster as buildRoster } from "../web/src/team-room.ts";
import { teamSample } from "../web/src/team-sample.ts";

const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
const written = (html: string) =>
  html
    .replaceAll("<!-- -->", "")
    .replaceAll("&#x27;", "'")
    .replaceAll("&quot;", '"')
    .replace(/<svg.*?<\/svg>/gs, "")
    .replace(/<[^>]+>/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" | ");

const settings = (project: string, more: object) => ({ project, mode: "off", offers: "owner", team: "off", organize: "off", ...more });
const boardOf = (...projects: object[]) => ({ projects, tasks: [], designations: [] }) as unknown as Board;

test("every project is listed with whether Team is on, and the tasks without a project are not one", () => {
  const board = boardOf(settings("a", { team: "ask" }), settings("b", {}), settings("c", { team: "auto" }), settings("e", { team: "later-mode" }));
  assert.deepEqual(
    teamProjects(
      [
        { id: "a", name: "A" },
        { id: "", name: "No project" },
        { id: "b", name: "B" },
        { id: "c", name: "C" },
        // A project the board has no settings for, and one whose setting this page doesn't know: neither is on.
        { id: "d", name: "D" },
        { id: "e", name: "E" },
      ],
      board,
    ),
    [
      { id: "a", name: "A", on: true },
      { id: "b", name: "B", on: false },
      { id: "c", name: "C", on: true },
      { id: "d", name: "D", on: false },
      { id: "e", name: "E", on: false },
    ],
  );
});

test("Team opens on what the owner chose, else on the workspace's current project, else on a room", () => {
  const p = (id: string, on: boolean): TeamProject => ({ id, name: id.toUpperCase(), on });
  const none = { chosen: null, kept: null, current: null };
  const mixed = [p("a", false), p("b", true), p("c", true), p("d", false)];
  // The workspace's current project, before the room the owner was in last: its room where Team is on.
  assert.equal(teamProject(mixed, { ...none, kept: "c", current: "b" }), "b");
  assert.equal(teamProject(mixed, { ...none, kept: "a", current: "c" }), "c");
  // And its setup where Team is off, also while another project has a room.
  assert.equal(teamProject(mixed, { ...none, current: "d" }), "d");
  assert.equal(teamProject(mixed, { ...none, kept: "c", current: "a" }), "a");
  // The workspace has no project, or one that isn't listed: the room the owner was in last, while it still is one.
  assert.equal(teamProject(mixed, { ...none, kept: "c" }), "c");
  assert.equal(teamProject(mixed, { ...none, kept: "c", current: "" }), "c");
  assert.equal(teamProject(mixed, { ...none, kept: "c", current: "gone" }), "c");
  // A remembered project that has Team off now, or is gone, isn't a room: the first project that has one.
  assert.equal(teamProject(mixed, { ...none, kept: "a" }), "b");
  assert.equal(teamProject(mixed, { ...none, kept: "gone" }), "b");
  // Nothing chosen, current or remembered: the first project that has a room, not the first project.
  assert.equal(teamProject(mixed, none), "b");
  // What the owner chose in this visit is shown whatever its setting, and before the current project.
  assert.equal(teamProject(mixed, { chosen: "d", kept: "c", current: "b" }), "d");
  assert.equal(teamProject(mixed, { chosen: "b", kept: "c", current: "a" }), "b");
  // A choice that is no longer listed counts for nothing.
  assert.equal(teamProject(mixed, { chosen: "gone", kept: "c", current: null }), "c");
  assert.equal(teamProject(mixed, { chosen: "gone", kept: "c", current: "d" }), "d");
  // With Team on nowhere: the current project, else the first. What the browser kept is not asked about at all.
  const off = [p("a", false), p("b", false)];
  assert.equal(teamProject(off, { ...none, current: "b" }), "b");
  assert.equal(teamProject(off, { ...none, kept: "b" }), "a");
  assert.equal(teamProject(off, { ...none, current: "" }), "a");
  assert.equal(teamProject(off, none), "a");
  assert.equal(teamProject([], { chosen: "a", kept: "a", current: "a" }), null);
  // Team saved on for a project: its room is the one shown, unless the owner chose another project meanwhile.
  assert.equal(chosenAfterEnabling(null, "a"), "a");
  assert.equal(chosenAfterEnabling("a", "a"), "a");
  assert.equal(chosenAfterEnabling("b", "a"), "b");
});

test("what is saved is read from the board, and an engine that keeps no Team setting is told apart from Team off", () => {
  const board = boardOf(settings("a", { mode: "allow", team: "ask" }), { project: "old", mode: "ask" });
  assert.deepEqual(setupState(board, "a", true), { mode: "allow", team: "ask" });
  assert.deepEqual(setupState(board, "old", true), { mode: "ask", team: undefined });
});

test("a project whose settings were never saved is Off in both, and is not taken for an older engine", () => {
  // The board lists only the projects with saved settings (src/working-claims.ts: every other project is Off).
  // Another project's saved settings say the engine keeps Team: the project without a row is Off, and can be set up.
  const some = boardOf(settings("a", { mode: "allow", team: "ask" }));
  assert.equal(teamKept(some, null), true);
  assert.equal(teamKept(some, false), true, "what a saved project says stands over what the engine was heard to say");
  assert.deepEqual(setupState(some, "fresh", teamKept(some, null)), { mode: "off", team: "off" });
  // Nothing saved anywhere, as on a first launch: the board can't say, and the engine's own Team route does.
  const none = boardOf();
  assert.equal(teamKept(none, null), null);
  assert.equal(teamKept(none, true), true);
  assert.equal(teamKept(none, false), false);
  assert.deepEqual(setupState(none, "fresh", true), { mode: "off", team: "off" });
  // An engine without Team, or one not heard from yet: no Team setting to show or save.
  assert.deepEqual(setupState(none, "fresh", false), { mode: "off", team: undefined });
  assert.deepEqual(setupState(none, "fresh", null), { mode: "off", team: undefined });
  // Saved settings that carry no Team are an older engine's, whatever else was heard.
  const old = boardOf({ project: "old", mode: "ask" });
  assert.equal(teamKept(old, true), false);
  assert.deepEqual(setupState(old, "fresh", teamKept(old, true)), { mode: "off", team: undefined });
});

test("a confirmed step is saved only while what is saved is still what the owner was shown", async () => {
  const writes: string[] = [];
  const write = (what: string) => async () => void writes.push(what);
  const now = (more: object) => async () => boardOf(settings("a", more));
  // Unchanged since it was shown: saved.
  assert.deepEqual(await saveIfStill(now({}), "a", { mode: "off" }, write("claims"), true), { saved: true });
  assert.deepEqual(await saveIfStill(now({ mode: "ask" }), "a", { team: "off" }, write("team"), true), { saved: true });
  assert.deepEqual(writes, ["claims", "team"]);
  // Claims were set to Allow in another window since: confirming "Off to Ask" here must not turn that back.
  assert.deepEqual(await saveIfStill(now({ mode: "allow" }), "a", { mode: "off" }, write("claims"), true), {
    saved: false,
    now: { mode: "allow", team: "off" },
  });
  // Team was turned on elsewhere, or the engine stopped keeping it: nothing to write.
  assert.deepEqual(await saveIfStill(now({ team: "ask" }), "a", { team: "off" }, write("team"), true), { saved: false, now: { mode: "off", team: "ask" } });
  assert.deepEqual(await saveIfStill(async () => boardOf({ project: "a", mode: "off" }), "a", { team: "off" }, write("team"), true), {
    saved: false,
    now: { mode: "off", team: undefined },
  });
  assert.deepEqual(writes, ["claims", "team"], "nothing was written where what is saved had changed");
  // A step checks only its own setting: Team is saved whatever the claims have become.
  assert.deepEqual(await saveIfStill(now({ mode: "allow" }), "a", { team: "off" }, write("team again"), true), { saved: true });
  // Where the board can't be read, or the save fails, the failure is the caller's to show, and nothing more is written.
  await assert.rejects(
    saveIfStill(
      async () => {
        throw new Error("unreachable");
      },
      "a",
      { mode: "off" },
      write("never"),
      true,
    ),
    /unreachable/,
  );
  await assert.rejects(
    saveIfStill(
      now({}),
      "a",
      { mode: "off" },
      async () => {
        throw new Error("refused");
      },
      true,
    ),
    /refused/,
  );
  assert.deepEqual(writes, ["claims", "team", "team again"]);

  // A project without saved settings is read before the save as it was shown: Off in both. Either step can be saved
  // first, with nothing saved anywhere or with another project's settings saved.
  const fresh: string[] = [];
  const first = (what: string) => async () => void fresh.push(what);
  for (const board of [boardOf(), boardOf(settings("other", { team: "ask" }))]) {
    const read = async () => board;
    assert.deepEqual(await saveIfStill(read, "fresh", { mode: "off" }, first("claims"), true), { saved: true });
    assert.deepEqual(await saveIfStill(read, "fresh", { team: "off" }, first("team"), true), { saved: true });
  }
  assert.deepEqual(fresh, ["claims", "team", "claims", "team"]);
  // The engine stopped keeping Team since (nothing saved, and its Team route gone): Team isn't written.
  assert.deepEqual(await saveIfStill(async () => boardOf(), "fresh", { team: "off" }, first("never"), false), {
    saved: false,
    now: { mode: "off", team: undefined },
  });
  assert.deepEqual(fresh.length, 4);
});

test("the setup says what Team is and what is saved, and offers each step with nothing saved before it is confirmed", async () => {
  const { TeamSetup, SETUP_TITLE, SETUP_SAYS, TEAM_NEEDS_RESTART } = await vite.ssrLoadModule("/src/TeamSetup.tsx");
  const none = () => {};
  const two: TeamProject[] = [
    { id: "C:\\work\\shop", name: "shop", on: false },
    { id: "C:\\work\\site", name: "site", on: true },
  ];
  const draw = (board: Board, projects: TeamProject[] = two, project: TeamProject | undefined = projects[0]) =>
    renderToStaticMarkup(createElement(TeamSetup, { project, projects, onProject: none, board, changes: new EventTarget(), addProject: none }));
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*class="([^"]*)"[^>]*>(.*?)<\/button>/gs)].map((m) => [written(m[2]), m[1]]);

  // Agent claims Off: why a run needs them, the step that sets them to Ask first, and Team as the step after it.
  const off = draw(boardOf(settings(two[0].id, {}), settings(two[1].id, { team: "ask", mode: "ask" })));
  const said = written(off);
  assert.ok(said.startsWith("Team | Project | shop · Team off | site | C:\\work\\shop | "), said);
  assert.ok(said.includes(`${SETUP_TITLE} | ${SETUP_SAYS}`));
  assert.ok(said.includes(`Agent claims | Off | ${CLAIMS_NEEDED}`));
  assert.ok(said.includes("Team | Off | Off until you turn it on here."));
  assert.deepEqual(buttons(off), [
    ["Set agent claims to Ask", "ui-button ui-button--primary"],
    ["Enable Team", "ui-button"],
  ]);
  // The project that has a room is listed beside this one, and only the one shown is selected.
  assert.match(off, /<option value="C:\\work\\shop" selected="">shop · Team off<\/option><option value="C:\\work\\site">site<\/option>/);
  // Nothing is "not changed yet" before a step is pressed, and nothing says it was saved.
  assert.doesNotMatch(said, /Not changed yet|Change to|saved/i);
  assert.match(said, /Your other policies and session organization stay as they are\./);

  // Agent claims already on: they are left as they are, and Team is the one step.
  for (const [mode, label] of [
    ["ask", "Ask"],
    ["allow", "Allow"],
  ]) {
    const on = draw(boardOf(settings(two[0].id, { mode }), settings(two[1].id, { team: "ask" })));
    assert.deepEqual(buttons(on), [["Enable Team", "ui-button ui-button--primary"]], mode);
    assert.ok(written(on).includes(`Agent claims | ${label} | `) && !written(on).includes(CLAIMS_NEEDED), mode);
  }

  // One project: it is named, with no choice to make.
  const one = draw(boardOf(settings("C:\\work\\shop", { mode: "ask" })), [two[0]]);
  assert.doesNotMatch(one, /<select/);
  assert.ok(written(one).startsWith("Team | Project | shop | C:\\work\\shop | "));

  // A project whose settings were never saved, beside one that has them: both steps, as for any project that is Off.
  const fresh = draw(boardOf(settings(two[1].id, { team: "ask", mode: "ask" })));
  assert.ok(written(fresh).includes(`Agent claims | Off | ${CLAIMS_NEEDED}`) && written(fresh).includes("Team | Off | "), written(fresh));
  assert.ok(!written(fresh).includes(TEAM_NEEDS_RESTART));
  assert.deepEqual(buttons(fresh), [
    ["Set agent claims to Ask", "ui-button ui-button--primary"],
    ["Enable Team", "ui-button"],
  ]);
  // Nothing saved anywhere, and the engine not asked yet (nothing is asked while drawing): no step is offered that it
  // might not save, and nothing says Team isn't available.
  const unknown = draw(boardOf());
  assert.ok(written(unknown).endsWith("Reading what is saved…"), written(unknown));
  assert.ok(!written(unknown).includes(TEAM_NEEDS_RESTART));
  assert.deepEqual(buttons(unknown), []);
  // What is asked then is a Team route of the engine's own, a read, and only where the board can't say.
  const asks = read("web/src/TeamSetup.tsx");
  assert.match(asks, /if \(!ask\) return;\s+return watchQuery\(\s*changes,\s*\(signal\) => api\.teamPause\(signal\),/);
  assert.match(asks, /error instanceof ApiReadError && error\.status === 404 \? false : null/);

  // An engine from before Team keeps no such setting: nothing is offered that it couldn't save.
  const old = draw(boardOf({ project: two[0].id, mode: "ask" }));
  assert.ok(written(old).includes(TEAM_NEEDS_RESTART));
  assert.deepEqual(buttons(old), []);

  // No project at all: the app's own way to add one.
  const empty = draw(boardOf(), [], undefined);
  assert.equal(
    written(empty),
    "Team | There is no project yet. Team works inside one project: add a project folder, and set Team up for it here. | Add a project",
  );

  // The screen saves on the owner's confirmation and nowhere else: each write is inside the one function a confirming
  // button calls, behind the check that what is saved is still what was shown, and nothing runs it on opening.
  const source = read("web/src/TeamSetup.tsx");
  assert.equal(source.match(/api\.setProject\w+\(/g)?.length, 2);
  assert.equal(source.match(/saveIfStill\(/g)?.length, 2);
  for (const write of source.matchAll(/api\.setProject\w+\(/g)) {
    const before = source.slice(0, write.index);
    assert.ok(before.lastIndexOf("async function save(") > before.lastIndexOf("\n  }\n"), "a write outside the confirmed save");
  }
  assert.equal(source.match(/save\("(claims|team)"\)/g)?.length, 2);
  assert.doesNotMatch(source, /useEffect\([^)]*save\(/s);
  assert.doesNotMatch(source, /setProjectOrganize|setProjectOffers|"allow"|"auto"/, "no other policy is written, and never more than Ask");
});

test("with Team off the destination draws a project's setup, and the room's selector lists a project with Team off as one to set up", async () => {
  const { TeamRoom } = await vite.ssrLoadModule("/src/TeamRoom.tsx");
  const { TeamRail } = await vite.ssrLoadModule("/src/TeamRail.tsx");
  const none = () => {};
  const page = { context: {}, changes: new EventTarget(), hasTask: () => true, openTask: none, openSession: none, openMessaging: none };
  const projects = [
    { id: "a", name: "First", on: false },
    { id: "b", name: "Second", on: false },
  ];
  const board = boardOf(settings("a", {}), settings("b", { mode: "ask" }));
  // The current project of the task workspace is the one set up, where no project has a room.
  const second = written(renderToStaticMarkup(createElement(TeamRoom, { ...page, board, projects, current: "b" })));
  assert.match(second, /^Team \| Project \| First · Team off \| Second · Team off \| b \| Set up Team for this project \|/);
  assert.match(second, /Agent claims \| Ask \|/);
  const first = renderToStaticMarkup(createElement(TeamRoom, { ...page, board, projects, current: "" }));
  assert.match(first, /data-team-setup="a"/);
  assert.match(written(first), /Agent claims \| Off \|/);
  assert.doesNotMatch(first, /team-composer|team-rail|team-main/, "nothing of a room is drawn for a project with Team off");

  // In a room, the other projects are in its selector whatever their setting.
  const roster = buildRoster(teamSample("run"));
  const rail = renderToStaticMarkup(
    createElement(TeamRail, {
      roster,
      place: { stream: null, session: null, seen: 0 },
      onPlace: none,
      project: { id: "b", name: "Second" },
      projects: [
        { id: "a", name: "First", on: false },
        { id: "b", name: "Second", on: true },
      ],
      onProject: none,
    }),
  );
  assert.match(rail, /<option value="a">First · Team off<\/option><option value="b" selected="">Second<\/option>/);
});

test("where a project has no session to choose as leader, the leader's dialog offers the app's way to start one", async () => {
  const { Leader } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const base = { send: async () => true, control: () => ({ busy: false, disabled: false }), outcome: () => null, section: { current: null } };
  const nobody = { ...teamSample("no-leader"), candidates: [], leaders: [] };
  const draw = (data: object, more: object = {}) => written(renderToStaticMarkup(createElement(Leader, { ...base, data, ...more })));
  const offered = draw(nobody, { startSession() {} });
  assert.match(offered, /No session of this project is listed\. Open one in its agent, then choose it here\. \| Start a session \|/);
  // Without a way to start one here (a sample, an older host), the fact is still said and no button is drawn.
  const said = draw(nobody);
  assert.match(said, /No session of this project is listed\./);
  assert.doesNotMatch(said, /Start a session/);
  // Where the sessions couldn't be read, nothing is claimed about them; and with sessions to choose, nothing is offered.
  assert.doesNotMatch(draw({ ...nobody, candidates: null }, { startSession() {} }), /Start a session/);
  assert.doesNotMatch(draw(teamSample("no-leader"), { startSession() {} }), /Start a session/);
});

test("in a room, agent claims that are Off can be set to Ask there, on the owner's confirmation and never otherwise", async () => {
  const { ClaimsOff } = await vite.ssrLoadModule("/src/TeamPage.tsx");
  const { CLAIMS_IN_A_RUN, MODES } = await vite.ssrLoadModule("/src/project-settings.ts");
  const board = boardOf(settings("C:\\work\\shop", { team: "ask" }));
  const draw = (control: { busy: boolean; disabled: boolean }) =>
    renderToStaticMarkup(
      createElement(ClaimsOff, { project: "C:\\work\\shop", board, on: "press", control, outcome: null, change: () => assert.fail("changed by being drawn") }),
    );
  // Shown: why claims are needed, and the step. Nothing says a change is pending, and nothing was changed.
  const shown = written(draw({ busy: false, disabled: false }));
  assert.equal(shown, `Agent claims are Off for this project | ${CLAIMS_OFF_IN_ROOM} | Set agent claims to Ask`);
  assert.doesNotMatch(shown, /Project details|Not changed yet/);

  // The confirmation is the one the setup shows, and with Team on it says what Ask leaves to the plan in a run.
  const { ClaimsChange } = await vite.ssrLoadModule("/src/TeamSetting.tsx");
  const confirm = (team: boolean) =>
    written(renderToStaticMarkup(createElement(ClaimsChange, { project: "C:\\work\\shop", board, team, change: () => {}, keep: () => {} })));
  assert.ok(confirm(true).startsWith(`Not changed yet · Agent claims: Off to Ask | ${MODES.ask.says} ${CLAIMS_IN_A_RUN}`), confirm(true));
  assert.ok(confirm(true).endsWith("Change to Ask | Keep Off"));
  assert.ok(!confirm(false).includes(CLAIMS_IN_A_RUN));

  // The room writes agent claims in one place: the confirmed press, to Ask, by the room's own way of making a change.
  const page = read("web/src/TeamPage.tsx");
  assert.equal(page.match(/to: "claims"/g)?.length, 1);
  assert.match(page, /const claimsToAsk: TeamAction = \{ to: "claims", project: project\.id, mode: "ask" \};/);
  assert.match(page, /room\.press\(here, "claims", claimsToAsk\)/);
  // What a press on the step is a press on is the project, the open run and that request, as for every change of the room's.
  assert.match(page, /on=\{pressOn\(data, claimsToAsk\)\}/);
  assert.equal(page.match(/setClaims\(\)/g)?.length, 1, "one control sets claims");
  assert.match(page, /load\.state === "ready" && data\.mode === "off" && \(\s*<ClaimsOff/, "offered only where claims are read as Off");
  assert.doesNotMatch(page, /api\.setProjectMode/);
  assert.match(read("web/src/team-contract.ts"), /\{ to: "claims"; project: string; mode: "ask" \}/, "the room can ask for Ask and nothing more");
  assert.equal(read("web/src/team-source.ts").match(/api\.setProjectMode\(/g)?.length, 1);
  // The confirmed press is made only while what is saved is still what the confirmation said: claims Off, Team on.
  // Where claims were set elsewhere since, Ask would turn that back, and from Allow it would end claims under way.
  const on = (more: object) => boardOf(settings("p", { team: "ask", ...more }));
  assert.equal(claimsStepRefused(on({}), "p"), null);
  assert.equal(claimsStepRefused(on({ team: "auto" }), "p"), null);
  assert.match(claimsStepRefused(on({ mode: "allow" }), "p") ?? "", /^Not changed: agent claims are Allow for this project now\./);
  assert.match(claimsStepRefused(on({ mode: "ask" }), "p") ?? "", /^Not changed: agent claims are Ask for this project now\./);
  assert.match(claimsStepRefused(on({ team: "off" }), "p") ?? "", /^Not changed: Team was turned off for this project elsewhere/);
  assert.match(claimsStepRefused(boardOf(), "p") ?? "", /Team was turned off/, "a project with nothing saved has no room");
  // And the room's sender asks that before it writes, in the one place it writes claims (test/team-requests.test.ts
  // does it against an engine).
  const sender = read("web/src/team-source.ts");
  const branch = sender.slice(sender.indexOf('a.to === "claims"'), sender.indexOf("api.setProjectMode("));
  assert.match(branch, /const board = await api\.workspace\(\)\.catch\(\(\) => null\);\s+if \(!board\) return \{ ok: false,/);
  assert.match(branch, /const why = claimsStepRefused\(board, a\.project\);\s+if \(why\) return \{ ok: false, message: why \};/);
  // Starting a run with claims Off points to the step here, not to another page alone.
  assert.match(read("web/src/team-view.ts"), /Set them to Ask first, at the top of this page, or to Allow in Project details\./);
});
