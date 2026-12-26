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
import { CLAIMS_NEEDED, chosenAfterEnabling, saveIfStill, setupState, type TeamProject, teamProject, teamProjects } from "../web/src/team-setup.ts";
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

test("Team opens on what the owner chose, else on a room, else on the current project's setup", () => {
  const p = (id: string, on: boolean): TeamProject => ({ id, name: id.toUpperCase(), on });
  const none = { chosen: null, kept: null, current: null };
  const mixed = [p("a", false), p("b", true), p("c", true), p("d", false)];
  // Nothing chosen or remembered: the first project that has a room, not the first project.
  assert.equal(teamProject(mixed, none), "b");
  // The room the owner was in last, while it still is one.
  assert.equal(teamProject(mixed, { ...none, kept: "c" }), "c");
  assert.equal(teamProject(mixed, { ...none, kept: "c", current: "b" }), "c");
  // A remembered project that has Team off now, or is gone, isn't a room: the current project's room, else the first.
  assert.equal(teamProject(mixed, { ...none, kept: "a", current: "c" }), "c");
  assert.equal(teamProject(mixed, { ...none, kept: "gone" }), "b");
  // The current project with Team off doesn't take the owner away from a room that exists.
  assert.equal(teamProject(mixed, { ...none, current: "d" }), "b");
  // What the owner chose in this visit is shown whatever its setting: a project with Team off is set up, not skipped.
  assert.equal(teamProject(mixed, { chosen: "d", kept: "c", current: "b" }), "d");
  assert.equal(teamProject(mixed, { chosen: "b", kept: "c", current: "a" }), "b");
  // A choice that is no longer listed counts for nothing.
  assert.equal(teamProject(mixed, { chosen: "gone", kept: "c", current: null }), "c");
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
  assert.deepEqual(setupState(board, "a"), { mode: "allow", team: "ask" });
  assert.deepEqual(setupState(board, "old"), { mode: "ask", team: undefined });
  assert.deepEqual(setupState(board, "unknown"), { mode: "off", team: undefined });
});

test("a confirmed step is saved only while what is saved is still what the owner was shown", async () => {
  const writes: string[] = [];
  const write = (what: string) => async () => void writes.push(what);
  const now = (more: object) => async () => boardOf(settings("a", more));
  // Unchanged since it was shown: saved.
  assert.deepEqual(await saveIfStill(now({}), "a", { mode: "off" }, write("claims")), { saved: true });
  assert.deepEqual(await saveIfStill(now({ mode: "ask" }), "a", { team: "off" }, write("team")), { saved: true });
  assert.deepEqual(writes, ["claims", "team"]);
  // Claims were set to Allow in another window since: confirming "Off to Ask" here must not turn that back.
  assert.deepEqual(await saveIfStill(now({ mode: "allow" }), "a", { mode: "off" }, write("claims")), { saved: false, now: { mode: "allow", team: "off" } });
  // Team was turned on elsewhere, or the engine stopped keeping it: nothing to write.
  assert.deepEqual(await saveIfStill(now({ team: "ask" }), "a", { team: "off" }, write("team")), { saved: false, now: { mode: "off", team: "ask" } });
  assert.deepEqual(await saveIfStill(async () => boardOf({ project: "a", mode: "off" }), "a", { team: "off" }, write("team")), {
    saved: false,
    now: { mode: "off", team: undefined },
  });
  assert.deepEqual(writes, ["claims", "team"], "nothing was written where what is saved had changed");
  // A step checks only its own setting: Team is saved whatever the claims have become.
  assert.deepEqual(await saveIfStill(now({ mode: "allow" }), "a", { team: "off" }, write("team again")), { saved: true });
  // Where the board can't be read, or the save fails, the failure is the caller's to show, and nothing more is written.
  await assert.rejects(
    saveIfStill(
      async () => {
        throw new Error("unreachable");
      },
      "a",
      { mode: "off" },
      write("never"),
    ),
    /unreachable/,
  );
  await assert.rejects(
    saveIfStill(now({}), "a", { mode: "off" }, async () => {
      throw new Error("refused");
    }),
    /refused/,
  );
  assert.deepEqual(writes, ["claims", "team", "team again"]);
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
