// What the fifth independent review of the Team room found (docs/team.md, "The Team room"), each as the rule it is a
// case of, played as the review played it.
//
// B1. What a press, an open question or a menu's row will write is fixed when it begins. Its subject carries
//     everything the request carries: the project, the run that is open or none, the session, and the thing itself.
//     The review held Space on Send in a run, ended the run in another window under the same leader, and released: the
//     message went out naming no run. Here the page's own components are drawn before and after such a change, and a
//     press is carried from one drawing to the next by the rule every button follows (web/src/ui/press-state.ts), with
//     the subject and the handler each drawing gave its button.
// B2. Nothing inside a dialog opens another surface behind it. The dialog closes first, and what was entered in it is
//     the window's, so it is there when the dialog is opened again. (The press itself, in a browser: the capture's
//     room mode, experiments/team-page/room.cjs.)
// B3. A window never writes back a list it read earlier. Two windows share the browser's record of what was sent:
//     each thing that happens to a message is put into what the browser holds at that moment, by the message's id.
//
// The tests that play the review's steps use only what the page had before, so that on the sources the review read
// they run and fail on what they assert. The rules' own functions are new, and are asked for inside the tests that
// are about them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { TeamAction, TeamPageData } from "../web/src/team-contract.ts";
import { feed, type Leading, NO_FILTER, readRoom, readSent, recipient, type SentMessage, withPlace } from "../web/src/team-room.ts";
import { teamSample } from "../web/src/team-sample.ts";
import { sentStore } from "../web/src/team-sent.ts";
import { confirmStep, RESTING } from "../web/src/ui/confirm-state.ts";
import { type Press, pressStep } from "../web/src/ui/press-state.ts";

// ---- the page's own buttons, drawn ----

/** What each button that follows its press was drawn with: what a press on it is a press on, and what it then does. */
interface Drawn {
  subject: string | undefined;
  own: { onClick?: (e: object) => unknown };
}
const seen: Drawn[] = [];
let watched = false;
const USES_PRESS = "const press = useRef<Press | null>(null);";
const vite = await createServer({
  configFile: "web/vite.config.ts",
  appType: "custom",
  server: { middlewareMode: true, ws: false, watch: null },
  plugins: [
    {
      // Every shared button asks `usePress` what a press on it does. It is told here what each was asked with, and
      // nothing of it is changed.
      name: "team-room-presses",
      enforce: "pre",
      transform(code, id) {
        if (!id.endsWith("/ui/Button.tsx")) return null;
        watched = code.includes(USES_PRESS);
        return code.replace(USES_PRESS, `${USES_PRESS}\n  globalThis.teamPressesSeen?.push({ subject, own });`);
      },
    },
  ],
});
Object.assign(globalThis, { teamPressesSeen: seen });
after(() => vite.close());

/** Draws one of the page's components, and answers the buttons it drew that follow a press. */
async function draw(module: string, name: string, props: object): Promise<{ html: string; buttons: Drawn[] }> {
  const component = (await vite.ssrLoadModule(module))[name];
  seen.length = 0;
  const html = renderToStaticMarkup(createElement(component, props));
  assert.ok(watched, "the shared button is watched");
  return { html, buttons: seen.filter((b) => b.subject !== undefined) };
}

type By = "key" | "pointer";
/** A press goes down on a button as it was drawn then: Space, or a mouse button. */
const down = (on: Drawn, by: By): Press | null =>
  pressStep(null, by === "key" ? { type: "key", repeat: false } : { type: "pointer" }, on.subject as string).press;
/** And comes up on the button as it is drawn now, which does what a shared button does with it (ui/Button.tsx, usePress). */
async function up(press: Press | null, on: Drawn, by: By): Promise<boolean> {
  const { acts } = pressStep(press, { type: "click", detail: by === "key" ? 0 : 1 }, on.subject as string);
  if (acts) await on.own.onClick?.({ detail: by === "key" ? 0 : 1, preventDefault() {} });
  return acts;
}

const LEAD = "claude:sample-lead";
const DOCS = "claude:sample-docs";
/** The sample's run, and what another window can make of it while this one is drawn: every one under the same leader. */
const inRun = teamSample("run");
const runEnded: TeamPageData = { ...inRun, run: { ...inRun.run!, state: "ended" } };
const otherRun: TeamPageData = { ...inRun, run: { ...inRun.run!, id: "run-next" } };
const CHANGES: Array<[string, TeamPageData, TeamPageData]> = [
  ["the run ended", inRun, runEnded],
  ["a run began", runEnded, inRun],
  ["another run replaced it", inRun, otherRun],
];
const BY: By[] = ["key", "pointer"];

test("B1, the review's steps: Send is held in a run, the run ends, begins or is replaced under the same leader, and the release sends nothing", async () => {
  const sent: object[] = [];
  const composer = async (data: TeamPageData, draft = "Continue the current plan.") => {
    const to = recipient(data, "current");
    const { buttons } = await draw("/src/TeamComposer.tsx", "TeamComposer", {
      data,
      to,
      toNow: () => recipient(data, "current"),
      sent: [],
      send: async (message: object) => {
        sent.push(message);
        return true;
      },
      draft,
      setDraft() {},
      note: "",
      onFix() {},
      field: { current: null },
    });
    // While a message can be written, the composer has two buttons that follow a press: the one that opens the choice
    // of who it goes to, which writes nothing, and Send.
    const writes = buttons.filter((b) => !String(b.subject).startsWith("recipient:"));
    assert.equal(buttons.length, 2, "Change and Send");
    assert.equal(writes.length, 1, "Send, and no other that writes");
    return writes[0];
  };
  assert.equal(recipient(inRun).session, LEAD);
  for (const [what, before, since] of CHANGES) {
    // The same leader before and after: the session a message goes to never changed.
    assert.equal(recipient(since).session, recipient(before).session, what);
    assert.notEqual(recipient(since).leading.run, recipient(before).leading.run, what);
    for (const by of BY) {
      sent.length = 0;
      const press = down(await composer(before), by);
      // Another window changes the run, and the room is read and drawn again under the press.
      const acted = await up(press, await composer(since), by);
      assert.deepEqual(sent, [], `${what} under a held ${by}: a message written in one run was sent in another, or outside it`);
      assert.equal(acted, false, `${what}, ${by}`);
      // A whole press on what is drawn now sends, as leader in the run that is shown now.
      const now = await composer(since);
      assert.equal(await up(down(now, by), now, by), true);
      assert.deepEqual(sent, [{ session: LEAD, text: "Continue the current plan.", leading: recipient(since).leading }], `${what}, a whole ${by} press`);
    }
  }
  // Other words under the press are another message: one put into the field by another control while Send is held.
  sent.length = 0;
  const press = down(await composer(inRun, "Continue the current plan."), "key");
  assert.equal(await up(press, await composer(inRun, "Continue the current plan.\nStop after the first task."), "key"), false);
  assert.deepEqual(sent, []);
});

/**
 * The sample's run with one message of the owner's in the feed that didn't go through. `written`: the room it was
 * written in. The record of it keeps what it said of itself then (the run that was open or none, and the leader's
 * designation), and it is sent again only as that.
 */
const failedMessage = (state: SentMessage["state"], written: TeamPageData = inRun): SentMessage => ({
  id: "local:1:w:1",
  session: LEAD,
  text: "Merge it when the checks pass.",
  at: inRun.conversation.at(-1)!.at + 1000,
  state,
  reason: "The session is closed.",
  ...said(recipient(written).leading),
});
/** As the page's own record keeps it (web/src/team-sent.ts): a workstream's leader by the whole target, a project's by run and designation. */
const said = (leading: Leading) => ("epoch" in leading ? { target: leading } : { leading });
/** The feed with that message, and the buttons of it that send the message again: by itself, or by the question it asks first. */
async function conversation(data: TeamPageData, m: SentMessage, again: (...told: unknown[]) => void) {
  const { html, buttons } = await draw("/src/TeamPage.tsx", "Conversation", {
    data,
    filter: null,
    items: feed(data, NO_FILTER, [m]),
    seeTask() {},
    again,
    takeBack() {},
    dismiss() {},
  });
  return { html, resend: buttons.filter((b) => /again/.test(b.subject as string)), edits: buttons.filter((b) => /"back"/.test(b.subject as string)) };
}
/** As it is drawn in the room the message was written in: one button names where it goes again. */
async function offered(data: TeamPageData, m: SentMessage, again: (...told: unknown[]) => void) {
  const { html, resend } = await conversation(data, m, again);
  assert.match(html, /Send again to Claude Code · Lead the login work/);
  assert.equal(resend.length, 1, "Send again");
  return resend[0];
}

test("B1, the review's steps: “Send again” held over such a change sends nothing, and the question about a message that may have arrived closes", async () => {
  const told: unknown[][] = [];
  const again = (...with_: unknown[]) => void told.push(with_);
  for (const [what, before, since] of CHANGES) {
    for (const by of BY) {
      told.length = 0;
      const failed = failedMessage("failed", before);
      const drawn = await offered(before, failed, again);
      const press = down(drawn, by);
      // The run ended, began or was replaced under the press. What is drawn now offers nothing to release it on: the
      // message was written in another run than the one that stands, so it isn't sent again from here at all. It
      // says why, and the owner can edit it and pick the recipient.
      const now = await conversation(since, failed, again);
      assert.deepEqual([now.resend.length, now.edits.length], [0, 1], `${what}: no button sends it again, and it can be edited`);
      assert.doesNotMatch(now.html, /Send again to/, what);
      assert.match(now.html, /The run changed since you wrote this\. Edit the message and confirm the recipient before sending\./, what);
      assert.deepEqual(told, [], `${what} under a held ${by}: a message was sent again in another run than the button was pressed in`);
      // Without the change, a whole press sends it again, and says what the button that was pressed had drawn.
      assert.equal(await up(press, await offered(before, failed, again), by), true);
      assert.equal(told.length, 1);
      assert.equal(told[0][0], failed);
    }
    // It may have arrived, so the button asks first. The question is open when the run changes: the button it
    // belongs to is gone with it, and nothing is left to confirm.
    const unknown = failedMessage("unknown", before);
    const asked = confirmStep(RESTING, { type: "ask", subject: (await offered(before, unknown, again)).subject });
    assert.equal(asked.asking, true);
    const still = confirmStep(asked, { type: "about", subject: (await offered(before, unknown, again)).subject });
    assert.equal(still.asking, true, "the same room drawn again leaves the question open");
    assert.equal(
      (await conversation(since, unknown, again)).resend.length,
      0,
      `${what}: the question about sending it again stayed, to be confirmed in another run`,
    );
  }
});

test("B1, the rule: a message is sent as what the press began with or not at all, and never as something made anew at the release", async () => {
  const { againAs, outgoingAs, sendAgain, sendOn, READING_WHY } = await import("../web/src/team-room.ts");
  const [began, ended, replaced] = [recipient(inRun), recipient(runEnded), recipient(otherRun)];
  // Enter and Send: what the composer drew, while that still stands by data that is current.
  const asLeader = { project: inRun.project, run: "run-sample", designation: inRun.leader!.designation };
  assert.deepEqual(outgoingAs(began, began, " Go on. "), { session: LEAD, text: "Go on.", leading: asLeader });
  // The same session appointed again leads under another designation: a press that began before is not for it.
  assert.equal(outgoingAs(began, { ...began, leading: { ...asLeader, designation: "designation-again" } }, "Go on."), null);
  for (const now of [
    ended,
    replaced,
    recipient(inRun, "reading"),
    recipient(inRun, "stale"),
    { ...began, session: DOCS },
    { ...began, leading: { project: "p2", run: "run-sample" } },
  ])
    assert.equal(outgoingAs(began, now, "Go on."), null, JSON.stringify(now));
  // Drawn while the room was behind: nothing, also when it is current by the release. The next drawing sends.
  assert.equal(outgoingAs(recipient(inRun, "reading"), began, "Go on."), null);
  assert.equal(recipient(inRun, "reading").held?.why, READING_WHY);
  // The subject says all of it: every one of these is another thing to press.
  const subjects = [
    began,
    ended,
    replaced,
    recipient(inRun, "reading"),
    { ...began, session: DOCS },
    { ...began, leading: { project: "p2", run: "run-sample" } },
  ].map((to) => sendOn(to, "Go on."));
  assert.equal(new Set([...subjects, sendOn(began, "Go on, then.")]).size, 7);

  // "Send again": what the button drew, while the same stands now.
  const m = failedMessage("failed");
  const drawn = sendAgain(inRun, m);
  assert.deepEqual(againAs(drawn, sendAgain(inRun, m), m), { session: LEAD, text: m.text, leading: asLeader });
  for (const [what, now] of [
    ["the run ended", sendAgain(runEnded, m)],
    ["another run", sendAgain(otherRun, m)],
    ["the room is behind", sendAgain(inRun, m, "reading")],
    ["the read failed", sendAgain(inRun, m, "stale")],
    ["another leader", sendAgain({ ...inRun, leader: { ...inRun.leader!, session: DOCS } }, m)],
  ] as const)
    assert.equal(againAs(drawn, now, m), null, what);
  assert.equal(againAs(sendAgain(inRun, m, "reading"), sendAgain(inRun, m), m), null, "a button that offered nothing sends nothing");

  // The page and the composer send through these, and through nothing that is made at the release.
  const source = (file: string) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
  assert.match(source("TeamComposer.tsx"), /subject=\{sendOn\(to, draft\)\}/);
  assert.match(source("TeamComposer.tsx"), /const go = outgoingAs\(to, toNow\(\), draft\);/);
  const page = source("TeamPage.tsx");
  assert.match(
    page,
    /const go = againAs\(drawn, sendAgain\(data, m, room\.fresh\(\)\), m\);\s+if \(!go\) return;\s+mail\.dismiss\(m\.id\);\s+mail\.send\(go\);/,
  );
  const message = source("TeamOwnerMessage.tsx");
  assert.match(
    message,
    /pressOn\(data, \["again", sent\.id, \{ session: resend\.session, text: sent\.text, stream: sent\.stream, leading: resend\.leading \}, resend\.direct \?\? null\]\)/,
  );
  assert.equal(message.match(/subject=\{resendOn\}/g)?.length, 2, "the button, and the question it asks first");
  assert.equal(message.match(/again\(sent, resend\)/g)?.length, 2);
});

test("B1, the sweep: every control of the room that writes is a press on the project, the open run and the request it sends, whole", async () => {
  const { pressOn } = await import("../web/src/team-view.ts");
  const { leaderOptions } = await import("../web/src/team-room.ts");
  const stop: TeamAction = { to: "runs", change: { action: "stop", run: "run-sample" } };
  // The project, the run that is open or none, the request, and what else was shown with it.
  assert.equal(pressOn(inRun, stop), JSON.stringify([inRun.project, "run-sample", stop, null]));
  assert.equal(pressOn(runEnded, stop, "r3"), JSON.stringify([inRun.project, null, stop, "r3"]));
  assert.equal(new Set([inRun, runEnded, otherRun, { ...inRun, project: "p2" }].map((data) => pressOn(data, stop))).size, 4);
  assert.notEqual(pressOn(inRun, stop), pressOn(inRun, { ...stop, change: { action: "pause", run: "run-sample" } }));
  // The rows of the leader's menu: choosing a session while a run ends or another begins chooses nobody.
  const row = (data: TeamPageData) => leaderOptions({ ...data, leader: null }).find((o) => o.session === LEAD)?.subject;
  assert.ok(row(inRun)?.startsWith(JSON.stringify([inRun.project, "run-sample"]).slice(0, -1)));
  assert.equal(new Set([row(inRun), row(runEnded), row(otherRun)]).size, 3);

  // One request makes both what a press is on and what it sends (TeamParts.tsx), so the two can't come apart.
  const source = (file: string) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
  const parts = source("TeamParts.tsx");
  assert.match(
    parts,
    /export const pressSends = [^\n]+\n {2}subject: pressOn\(data, action, shown\),\n {2}onPress: async \(\) => \{\n {4}if \(\(await send\(id, action\)\) && then\) then\(\);/,
  );
  assert.match(parts, /export const confirmSends = [^\n]+\n {2}subject: pressOn\(data, action, shown\),\n {2}onConfirm: \(\) => send\(id, action\),/);

  // Every place the page or the plan sends a change from: by those two, or by a button whose subject is `pressOn`
  // of what it sends, a few lines above. The one exception is named: a menu's row, whose subject `leaderOptions`
  // makes with `pressOn` (above).
  for (const file of ["TeamPage.tsx", "TeamPlan.tsx"]) {
    const lines = source(file).split("\n");
    const sends = lines.flatMap((line, at) => (/(?<![.\w])send\((?!id: string)/.test(line) ? [at] : []));
    assert.ok(sends.length >= (file === "TeamPage.tsx" ? 5 : 1), file);
    for (const at of sends) {
      const line = lines[at];
      if (/send\("choose-leader", chosen\.action\)/.test(line)) {
        assert.match(source("TeamPage.tsx"), /subject: o\.subject,/);
        continue;
      }
      const above = lines.slice(Math.max(0, at - 6), at + 1).join("\n");
      assert.match(above, /subject=\{pressOn\(data, /, `${file}:${at + 1} sends a change from a control that doesn't say all of what it sends: ${line.trim()}`);
    }
    // No control makes a subject of its own for something it writes: a string of ids says less than the request.
    // The two that are left: a new workstream, whose request is the project and the name, and a jump inside the page.
    const own = lines.flatMap((line) => line.match(/subject=\{(JSON\.stringify\(.*?\)|`[^`]*`)\}/)?.[0] ?? []);
    assert.deepEqual(own, file === "TeamPage.tsx" ? ["subject={JSON.stringify([project.id, name])}", "subject={`need:$".concat("{e.task}`}")] : [], file);
  }
  // What the browser keeps of a sent message is changed by buttons that say which message, in which project and run.
  const message = source("TeamOwnerMessage.tsx");
  assert.match(message, /subject=\{pressOn\(data, \["dismiss", sent\.id\]\)\}/);
  assert.match(message, /subject=\{pressOn\(data, \["back", sent\.id, sent\.text\]\)\}/);
  assert.match(message, /subject=\{pressOn\(data, \["goal", i\.text\]\)\}/);
  // The turn limit: the button of its dialog is a press on the request `pressSends` made, and does what that says.
  const turns = source("TeamTurns.tsx");
  assert.doesNotMatch(turns, /(?<![.\w])send\(/, "it sends by pressSends alone");
  assert.match(turns, /const save = pressSends\(shared, "limit", \{ to: "runs", change: \{ action: "limit", run: run\.id, /);
  assert.match(turns, /subject=\{save\.subject\} onPress=\{press\}/);
  assert.match(source("TeamPlan.tsx"), /subject=\{pressOn\(data, \["discard", edit\.run, edit\.plan, edit\.revision\], saving\)\}/);
});

// ---- B2 ----

test("B2: what is entered in Start a run is the window's, so the form drawn again after its dialog closed shows the goal, the limit and the leader", async () => {
  const { unsaved } = await vite.ssrLoadModule("/src/team-unsaved.ts");
  const { leaderKey, startLeaders } = await vite.ssrLoadModule("/src/team-view.ts");
  // Messaging is off, and two sessions could lead the next run.
  const base = teamSample("no-run");
  const data: TeamPageData = { ...base, messaging: false, leaders: [...base.leaders, { ...base.leaders[0], session: DOCS, designation: "designation-docs" }] };
  const keys: string[] = startLeaders(data).leaders.map(leaderKey);
  assert.equal(keys.length, 2);
  const given = { data, send: async () => true, control: () => ({ busy: false, disabled: false }), outcome: () => null };
  const form = async () => (await draw("/src/TeamPage.tsx", "StartRun", { ...given, openMessaging() {}, done() {} })).html;
  const shows = (html: string) => ({
    goal: html.match(/<textarea[^>]*>([^<]*)<\/textarea>/)?.[1],
    limit: html.match(/<input[^>]*type="number"[^>]*>/)?.[0].match(/ value="([^"]*)"/)?.[1],
    leader: html.match(/<option value="([^"]*)" selected="">/)?.[1],
  });
  // An empty form: no goal, the usual limit, the first leader.
  const empty = shows(await form());
  assert.deepEqual([empty.goal, empty.leader], ["", keys[0]]);
  assert.ok(empty.limit && empty.limit !== "7");
  assert.match(await form(), /Open Messaging settings/);
  // The owner enters a goal, another limit and the other leader: each is kept where the form keeps it, outside itself.
  unsaved.set(`goal:${data.project}`, "Ship the importer.");
  unsaved.set(`start-limit:${data.project}`, "7");
  unsaved.set(`start-leader:${data.project}`, { about: data.project, value: keys[1], dropped: null });
  // The dialog closes (to open Messaging settings, or by the owner), and is opened again: a new form, drawn from nothing.
  assert.deepEqual(shows(await form()), { goal: "Ship the importer.", limit: "7", leader: keys[1] });
  for (const about of ["goal", "start-limit", "start-leader"]) unsaved.set(`${about}:${data.project}`, undefined);
  assert.deepEqual(shows(await form()), empty);

  // The form holds none of it itself, and a run that started forgets all three.
  const page = readFileSync(new URL("../web/src/TeamPage.tsx", import.meta.url), "utf8");
  const start = page.slice(page.indexOf("export function StartRun("));
  assert.doesNotMatch(start, /useState\(/);
  assert.match(start, /savedGoal\(goal\);\s+setLimit\(undefined\);\s+pick\.forget\(\);/);
});

test("B2, the sweep: whatever leaves the room from inside one of its dialogs closes the dialog first", () => {
  const page = readFileSync(new URL("../web/src/TeamPage.tsx", import.meta.url), "utf8");
  assert.match(
    page,
    /const leaving =\s+<A extends unknown\[\]>\(go: \(\.\.\.to: A\) => void\) =>\s+\(\.\.\.to: A\) => \{\s+setSheet\(null\);\s+go\(\.\.\.to\);\s+\};/,
  );
  const dialogs = [...page.matchAll(/<Dialog open=\{sheet === "([\w-]+)"\}[\s\S]*?<\/Dialog>/g)];
  assert.deepEqual(
    dialogs.map((d) => d[1]),
    ["start", "who-leads", "organize", "read", "new-stream"],
    "the room's five dialogs",
  );
  // What takes the owner somewhere else, or opens something that isn't drawn over a dialog. None of it is given to
  // what stands inside a dialog as it is: only wrapped, so that the dialog is closed when it is used.
  const AWAY = ["openMessaging", "openSession", "openTask", "seeTask", "seePlan", "seeNeed", "onProject", "setTab", "setDrawer", "showSide"];
  for (const [inside, name] of dialogs)
    for (const away of AWAY)
      for (const use of inside.matchAll(new RegExp(`\\b${away}\\b`, "g"))) {
        // The name of what a part is given is no use of it: `openMessaging={…}`.
        if (inside[use.index + away.length] === "=") continue;
        assert.equal(inside.slice(use.index - "leaving(".length, use.index), "leaving(", `${name}: ${away}`);
      }
  // What is entered in a dialog isn't the form's to hold: none of these four forms keeps state of its own, so closing
  // the dialog for another surface loses nothing (the forms: StartRun, Leader, WhatLeadersRead with StreamNote, NewStream).
  const form = (name: string) => {
    const from = page.indexOf(`function ${name}(`);
    assert.ok(from > 0, name);
    return page.slice(from, page.indexOf("\n}\n", from));
  };
  for (const name of ["StartRun", "Leader", "WhatLeadersRead", "StreamNote", "NewStream"]) assert.doesNotMatch(form(name), /useState[<(]/, name);
  assert.match(form("Leader"), /`leader:\$\{scopeKey\(data\)\}`,\s+\);/);
  assert.match(form("Leader"), /useUnsaved<string>\(`leader-key:\$\{scopeKey\(data\)\}`\)/);
  assert.match(dialogs[0][0], /openMessaging=\{leaving\(openMessaging\)\}/);
  assert.match(dialogs[1][0], /openSession=\{sample \? undefined : leaving\(openSession\)\}/);
  // Session organization: a placed session is opened from its dialog, and the setting chosen in it but not saved is kept.
  assert.match(dialogs[2][0], /<OrganizationPanel [^>]*\bopen=\{leaving\(openSession\)\}/);
  assert.match(dialogs[2][0], /<OrganizeSetting\s[\s\S]*?keptAs=\{`organize:\$\{project\.id\}`\}/);
  // The shared dialog is modal by the browser's own means, which is why: what is behind it can't be reached.
  assert.match(readFileSync(new URL("../web/src/ui/overlay.tsx", import.meta.url), "utf8"), /el\.showModal\(\)/);
});

// ---- B3 ----

/** One browser's storage, which every window of it shares. */
function browserStorage() {
  const kept = new Map<string, string>();
  return { kept, getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => void kept.set(key, value) };
}
const written = (text: string) => ({ session: LEAD, text, leading: { project: "p1", run: null } });
const record = (list: readonly SentMessage[]) => list.map((m) => [m.text, m.state]);

test("B3, the review's steps: two windows over one record, and one's delivery update leaves the other's unsent message where it is", async () => {
  const browser = browserStorage();
  const refusal = Object.assign(new Error("The session is closed."), { status: 409 });
  let delivery: "waiting" | "started" = "waiting";
  const status = async () => ({ state: delivery });
  // Both windows send at the same moment by their clocks.
  const a = sentStore({ storage: () => browser, reply: () => Promise.reject(refusal), status, now: () => 5000 });
  const b = sentStore({ storage: () => browser, reply: async () => ({ id: "reply-b" }), status, now: () => 5000 });
  // 1. Both windows read project P.
  assert.deepEqual([a.read("p1"), b.read("p1")], [[], []]);
  // 2. Window B sends a message that awaits delivery.
  assert.equal(await b.send("p1", written("Already queued")), true);
  assert.deepEqual(record(readSent(browser, "p1")), [["Already queued", "waiting"]]);
  // 3. Window A sends a different instruction that the engine refuses.
  assert.equal(await a.send("p1", written("My unsent instruction")), false);
  assert.deepEqual(
    record(readSent(browser, "p1")),
    [
      ["Already queued", "waiting"],
      ["My unsent instruction", "failed"],
    ],
    "after A's refusal, B's message is still in the browser's record",
  );
  // 4. Window B receives its delivery-status update.
  delivery = "started";
  assert.equal(await b.check("p1"), true);
  // 5. Reopen the project from storage.
  const kept = [
    ["Already queued", "started"],
    ["My unsent instruction", "failed"],
  ];
  assert.deepEqual(record(readSent(browser, "p1")), kept, "B's status update erased the instruction that A couldn't send");
  const reopened = sentStore({ storage: () => browser, reply: async () => ({ id: "x" }), status });
  assert.deepEqual(record(reopened.read("p1")), kept);
  assert.equal(reopened.read("p1")[1].reason, "The session is closed.", "with why it wasn't sent");
  assert.equal(new Set(readSent(browser, "p1").map((m) => m.id)).size, 2, "two messages, two ids");
  // And each window shows the other's message once it records something itself.
  assert.deepEqual(record(b.read("p1")), kept);
});

test("B3, the review's steps: a message taken out in one window stays out when the other records a delivery, and each takes out only its own", async () => {
  const browser = browserStorage();
  let lose = true;
  let id = 0;
  const reply = async () => {
    if (lose) throw new TypeError("Failed to fetch");
    return { id: `reply-${++id}` };
  };
  const delivered = new Set<string>();
  const status = async (_session: string, reply_: string) => ({ state: delivered.has(reply_) ? ("started" as const) : ("waiting" as const) });
  const a = sentStore({ storage: () => browser, reply, status });
  // Window A sends a message whose answer is lost: it may have arrived.
  assert.equal(await a.send("p1", written("Tell me when the suite is green.")), false);
  assert.deepEqual(record(a.read("p1")), [["Tell me when the suite is green.", "unknown"]]);
  // Window B opens the room, reads the record with that message in it, and sends one of its own, which waits.
  lose = false;
  const b = sentStore({ storage: () => browser, reply, status });
  assert.equal(b.read("p1").length, 1);
  assert.equal(await b.send("p1", written("Start with the reset bug.")), true);
  // In window A the owner sees that the first arrived: "It arrived: remove this".
  a.dismiss("p1", a.read("p1")[0].id);
  assert.deepEqual(record(readSent(browser, "p1")), [["Start with the reset bug.", "waiting"]]);
  // Window B's message is delivered, and B records it. What A took out isn't put back by B's copy from before.
  delivered.add("reply-1");
  assert.equal(await b.check("p1"), true);
  assert.deepEqual(
    record(readSent(browser, "p1")),
    [["Start with the reset bug.", "started"]],
    "a message the owner took out came back with another window's update",
  );
  assert.deepEqual(record(b.read("p1")), [["Start with the reset bug.", "started"]]);

  // The other way: A sends one that waits. B takes its own delivered message out while A's is updated.
  assert.equal(await a.send("p1", written("Then the sign-in form.")), true);
  b.dismiss("p1", "reply-1");
  delivered.add("reply-2");
  assert.equal(await a.check("p1"), true);
  assert.deepEqual(record(readSent(browser, "p1")), [["Then the sign-in form.", "started"]]);
  // A message that one window took out while the other was still asking about it isn't asked about again, or kept.
  assert.equal(await a.send("p1", written("And the tablet layout.")), true);
  b.dismiss("p1", "reply-3");
  assert.equal(await a.check("p1"), false);
  assert.deepEqual(record(readSent(browser, "p1")), [["Then the sign-in form.", "started"]]);
  assert.deepEqual(record(a.read("p1")), [["Then the sign-in form.", "started"]]);
});

test("B3, the rule: a window shows what another recorded when the browser tells of it, and a browser that keeps nothing loses nothing of the visit", async () => {
  const browser = browserStorage();
  const refusal = Object.assign(new Error("The session is closed."), { status: 409 });
  const status = async () => ({ state: "waiting" as const });
  const a = sentStore({ storage: () => browser, reply: () => Promise.reject(refusal), status });
  const b = sentStore({ storage: () => browser, reply: async () => ({ id: "reply-b" }), status });
  let drawn = 0;
  b.subscribe(() => drawn++);
  assert.deepEqual(b.read("p1"), []);
  await a.send("p1", written("My unsent instruction"));
  // The browser's `storage` event reaches the other windows (web/src/TeamComposer.tsx listens for it).
  assert.equal(drawn, 0);
  b.refresh();
  assert.deepEqual([record(b.read("p1")), drawn], [[["My unsent instruction", "failed"]], 1]);
  // Told again with nothing new, it draws nothing again, and the list it gives stays the same one.
  const same = b.read("p1");
  b.refresh();
  assert.deepEqual([b.read("p1") === same, drawn], [true, 1]);
  // Taken out in A: gone in B.
  a.dismiss("p1", a.read("p1")[0].id);
  b.refresh();
  assert.deepEqual([b.read("p1"), drawn], [[], 2]);
  // A message that another window is sending just now isn't this window's to follow: it is shown as of unknown
  // outcome here, and that is never what is stored. The window that sends it records its answer.
  let answer!: (reply: { id: string }) => void;
  const c = sentStore({ storage: () => browser, reply: () => new Promise((done) => (answer = done)), status });
  const sending = c.send("p1", written("On its way"));
  b.refresh();
  assert.deepEqual([record(b.read("p1")), record(readSent(browser, "p1"))], [[["On its way", "unknown"]], [["On its way", "sending"]]]);
  answer({ id: "reply-c" });
  await sending;
  b.refresh();
  assert.deepEqual([record(b.read("p1")), record(readSent(browser, "p1"))], [[["On its way", "waiting"]], [["On its way", "waiting"]]]);

  // No storage, and storage that is full: the record is the window's for the visit, whole.
  for (const none of [undefined, { getItem: () => null, setItem: () => assert.fail("full") }]) {
    const alone = sentStore({ storage: () => none, reply: () => Promise.reject(refusal), status });
    await alone.send("p1", written("First"));
    await alone.send("p1", written("Second"));
    assert.deepEqual(record(alone.read("p1")), [
      ["First", "failed"],
      ["Second", "failed"],
    ]);
    alone.refresh();
    alone.dismiss("p1", alone.read("p1")[0].id);
    assert.deepEqual(record(alone.read("p1")), [["Second", "failed"]]);
  }
  // The store has no way to write a list: one thing that happened, onto what the browser holds then.
  const source = (file: string) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
  assert.doesNotMatch(source("team-room.ts"), /export function writeSent/);
  assert.match(source("team-sent.ts"), /const kept = visitOnly\.has\(project\) \? null : changeSent\(deps\.storage\(\), project, e\);/);
  assert.equal(source("team-sent.ts").match(/\.setItem\(|writeSent|writeRoom/g), null);
  assert.match(
    source("TeamComposer.tsx"),
    /window\.addEventListener\("storage", \(e\) => \{\s+if \(e\.key === null \|\| e\.key === SENT_KEY\) store\.refresh\(\);/,
  );
});

test("B3, the sweep: what the browser keeps of the room is changed one thing at a time, onto what it holds then", async () => {
  const { changeRoom, placeOf, readTo, seenElsewhere } = await import("../web/src/team-room.ts");
  const browser = browserStorage();
  // Window A is on project P1, filtered to a workstream, and has read to 50. Window B opens then.
  changeRoom(browser, (s) => withPlace({ ...s, project: "p1" }, "p1", { stream: "ws-1", seen: 50 }));
  const [a, b] = [readRoom(browser), readRoom(browser)];
  // B: another project, read there, a wider overview.
  changeRoom(browser, (s) => ({ ...s, project: "p2" }));
  changeRoom(browser, (s) => readTo(s, "p2", 30));
  changeRoom(browser, (s) => ({ ...s, sideWidth: 400 }));
  // A, which read all of that before B changed it, hides its overview and reads on. Only that is written.
  changeRoom(browser, (s) => ({ ...s, side: false }));
  changeRoom(browser, (s) => readTo(s, "p1", 80));
  assert.deepEqual(readRoom(browser), {
    project: "p2",
    side: false,
    sideWidth: 400,
    places: { p1: { stream: "ws-1", session: null, seen: 80 }, p2: { stream: null, session: null, seen: 30 } },
  });
  // What was read is never unread again, by a window that read less.
  changeRoom(browser, (s) => readTo(s, "p1", 60));
  assert.equal(placeOf(readRoom(browser), "p1").seen, 80);
  const before = browser.kept.get("agent-connector.team-room");
  changeRoom(browser, (s) => readTo(s, "p1", 80));
  assert.equal(browser.kept.get("agent-connector.team-room"), before, "nothing to keep, nothing written");
  // A window takes from the others how far the owner read, and nothing of their view.
  const mine = withPlace({ ...a, side: true, sideWidth: 300 }, "p1", { stream: "ws-2", seen: 55 });
  assert.deepEqual(seenElsewhere(mine, readRoom(browser)), {
    project: "p1",
    side: true,
    sideWidth: 300,
    places: { p1: { stream: "ws-2", session: null, seen: 80 }, p2: { stream: null, session: null, seen: 30 } },
  });
  assert.equal(seenElsewhere(b, b), b, "nothing new, nothing drawn again");

  const source = (file: string) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
  // No component writes the room's whole copy: each change goes through `changeRoom`.
  for (const file of ["TeamPage.tsx", "TeamRoom.tsx", "TeamComposer.tsx", "TeamRail.tsx", "team-window.ts", "team-sent.ts", "team-unsaved.ts"])
    assert.doesNotMatch(source(file), /writeRoom|\.setItem\(/, file);
  const page = source("TeamPage.tsx");
  assert.match(
    page,
    /const keep = useCallback\(\(change: \(now: RoomPrefs\) => RoomPrefs\) => \{\s+setPrefs\(change\);\s+changeRoom\(browser\(\), change\);\s+\}, \[\]\);/,
  );
  assert.match(page, /if \(e\.key === null \|\| e\.key === ROOM_KEY\) setPrefs\(\(mine\) => seenElsewhere\(mine, readRoom\(browser\(\)\)\)\);/);
  // Each change says one thing, the same over this window's view and over the browser's copy: none reads `now` for
  // what it sets, other than to keep the rest.
  const changes = page.split("\n").flatMap((line) => line.match(/keep\(\(now\) => .*$/)?.[0] ?? []);
  assert.deepEqual(changes, [
    "keep((now) => withPlace(now, project.id, next));",
    'keep((now) => ({ ...now, side: true })) : setDrawer("side"));',
    "keep((now) => ({ ...now, side }));",
    "keep((now) => readTo(now, project.id, end, shown));",
    "keep((now) => ({ ...now, sideWidth: Math.min(SIDE_WIDTH.max, Math.max(SIDE_WIDTH.min, Math.round(w))) }))}",
  ]);
  assert.equal(page.match(/\bkeep\(/g)?.length, changes.length, "every change the page keeps is one of these");
  assert.match(source("TeamRoom.tsx"), /changeRoom\(browser\(\), \(stored\) => \(\{ \.\.\.stored, project \}\)\);/);
  // What is typed and not sent is in this window's memory alone (team-unsaved.ts), and the window's own state
  // (team-window.ts) too: neither is in the browser's storage, so no other window can write over it.
  for (const file of ["team-unsaved.ts", "team-window.ts"]) assert.doesNotMatch(source(file), /localStorage|sessionStorage|getItem/, file);
});
