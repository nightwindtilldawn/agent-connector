// A press on a shared button that names its subject (web/src/ui/press-state.ts): it acts only when the button means the
// same at the release as it did at the start, by mouse, touch, Space and Enter alike.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type Recipient, sendOn } from "../web/src/team-room.ts";
import { type Press, type PressEvent, pressStep } from "../web/src/ui/press-state.ts";

/** How often the button acts over these events, each with what it means at that moment. */
function presses(...events: Array<[PressEvent, string]>): number {
  let [press, acted]: [Press | null, number] = [null, 0];
  for (const [event, subject] of events) {
    const next = pressStep(press, event, subject);
    press = next.press;
    if (next.acts) acted++;
  }
  return acted;
}
const down: PressEvent = { type: "key", repeat: false };
const held: PressEvent = { type: "key", repeat: true };
const byKey: PressEvent = { type: "click", detail: 0 };
const pointer: PressEvent = { type: "pointer" };
const tap: PressEvent = { type: "click", detail: 1 };
const enterUp: PressEvent = { type: "enter-up" };

test("a press acts when the button means the same at its release, and not when that changed under it", () => {
  // A mouse, a finger and a pen all begin with a pointer going down. Space presses at its release, Enter at once.
  for (const [start, end] of [
    [pointer, tap],
    [down, byKey],
  ]) {
    assert.equal(presses([start, "pause"], [end, "pause"]), 1);
    assert.equal(presses([start, "pause"], [end, "resume"]), 0, "another window paused everything meanwhile");
    assert.equal(presses([start, "pause"], [end, "resume"], [start, "resume"], [end, "resume"]), 1, "the next press is its own");
  }
});

test("a key that is held down presses once, also when what it did changed the button, and never the next button", () => {
  assert.equal(presses([down, "pause"], [byKey, "pause"], [held, "pause"], [byKey, "pause"], [held, "resume"], [byKey, "resume"], [enterUp, "resume"]), 1);
  // Enter pressed one button, and the focus moved to this one with the key still down.
  assert.equal(presses([held, "cancel"], [byKey, "cancel"], [held, "cancel"], [byKey, "cancel"]), 0);
  assert.equal(presses([held, "cancel"], [byKey, "cancel"], [enterUp, "cancel"], [down, "cancel"], [byKey, "cancel"]), 1);
  // Left with the key down, and come back to: a press of its own.
  assert.equal(presses([down, "pause"], [{ type: "blur" }, "pause"], [byKey, "resume"]), 1);
});

test("a screen reader's press begins and ends at once, whatever was begun before it", () => {
  assert.equal(presses([byKey, "resume"]), 1);
  assert.equal(presses([pointer, "pause"], [byKey, "resume"]), 1);
  // A click whose start was somewhere else isn't a press on this button.
  assert.equal(presses([tap, "resume"]), 0);
});

test("each control of the Plan form and the board's card that settles a proposal is the shared button, with what it settles as its subject", () => {
  const read = (file: string) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
  // The card: whatever decides a proposal.
  const card = read("TaskCard.tsx");
  const deciding = [...card.matchAll(/<(\w+)\b[^>]*?onClick=\{\(\) => act\(\(\) => api\.decideProposal\(/gs)];
  assert.equal(deciding.length, 2);
  for (const [use, tag] of deciding) assert.ok(tag === "Button" && /\bsubject=\{proposal\./.test(use), use);
  assert.equal(card.match(/api\.decideProposal\(/g)?.length, deciding.length, "none decides a proposal from anything else");
  // The form: whatever sends the task or its place. Its Action is the shared button wherever it is given a subject.
  const form = read("TaskForms.tsx");
  const sending = form.split("\n").filter((line) => /forms\.(save|place)\(/.test(line));
  assert.equal(sending.length, 2);
  for (const line of sending) assert.match(line, /<Action\b[^>]*\bsubject=\{JSON\.stringify\(/, line);
  assert.match(read("Workstreams.tsx"), /if \(subject !== undefined\)\s+return \(\s+<Button\b[^>]*\bsubject=\{subject\}/);
});

test("the shared button and every button of the Team page follow it", () => {
  const read = (file: string) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
  const button = read("ui/Button.tsx");
  for (const handler of ["onPointerDown", "onKeyDown", "onKeyUp", "onBlur", "onClick"]) assert.match(button, new RegExp(`${handler}: \\(e\\) =>`));
  // Only TeamParts makes one from the plain button, and that one can't be used without a subject.
  for (const file of ["TeamPage.tsx", "TeamPlan.tsx"]) assert.doesNotMatch(read(file), /<(Icon)?Button\b/, file);
  for (const file of ["TeamSetting.tsx", "PausedNotice.tsx"])
    for (const [use] of read(file).matchAll(/<Button\b[^\n]*/g)) assert.match(use, /\bsubject=/, `${file}: ${use}`);
});

test("a project's page has no views to switch between: one button leads to the Team room, and the room's own icon buttons follow the press too", () => {
  const read = (file: string) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
  // Team was a view of the project's page, chosen by a selector that had one place there. It is a destination of its
  // own now (docs/team.md, "The Team room"), so that selector is gone, and nothing on the page stands in for it.
  const page = read("Workbench.tsx");
  assert.doesNotMatch(page, /pageViews|Project view/);
  assert.equal(page.match(/Open Team/g)?.length, 1);
  // An icon button of the room is made in TeamParts as well, and can't be used without a subject. The shared one
  // follows a press by the same rule as the shared button.
  for (const file of ["TeamRail.tsx", "TeamComposer.tsx", "TeamNow.tsx", "TeamRoom.tsx"]) assert.doesNotMatch(read(file), /<(Icon)?Button\b/, file);
  assert.match(
    read("TeamParts.tsx"),
    /export const PressIcon = \(\{ onPress, \.\.\.button \}: Omit<IconButtonProps, "onClick" \| "subject"> & \{ subject: string; onPress: \(\) => void \}\)/,
  );
  const button = read("ui/Button.tsx");
  assert.equal(button.match(/usePress\(subject, busy, /g)?.length, 2, "the button and the icon button");
});

test("the composer's send button follows its press: a message goes to the recipient the press began with, or nowhere", () => {
  const read = (file: string) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
  // The first review of the Team room found the one button that didn't (B3): the composer drew its own, and a leader
  // that changed under the press was sent the message. It is the shared icon button now, and can't be made without
  // saying who the message goes to.
  const composer = read("ui/Composer.tsx");
  assert.doesNotMatch(composer, /<button\b/);
  assert.match(composer, /<IconButton\b[\s\S]*?label="Send"[\s\S]*?subject=\{subject\}[\s\S]*?\/>/);
  // With a name of its own it is the shared button, by the same rule.
  assert.match(composer, /<Button\b[\s\S]*?subject=\{subject\}[\s\S]*?onClick=\{\(\) => ready && onSend\(\)\}[\s\S]*?\{action\}/);
  assert.match(composer, /\n {2}subject: string;\n/, "a composer without a subject doesn't compile");
  // The fifth review found what the subject left out: it named the session, and not the project and the run the
  // message is written in, so a run that ended under a held press sent the message outside it. The subject is the
  // message as it would leave, whole (`sendOn`), and what a press sends is what the composer drew (`outgoingAs`).
  const team = read("TeamComposer.tsx");
  assert.match(team, /subject=\{sendOn\(to, draft\)\}/);
  assert.match(team, /const go = outgoingAs\(to, toNow\(\), draft\);/);
  assert.doesNotMatch(team, /outgoing\(toNow\(\)/, "nothing of the message is made anew at the release");
  const to = (session: string, run: string | null, held = false): Recipient => ({
    session,
    name: session,
    leading: { project: "p1", run },
    blocked: null,
    held: held ? { why: "Reading the team again…", retry: false } : null,
  });
  const [lead, docs] = [sendOn(to("claude:lead", "run-1"), "Go on"), sendOn(to("claude:docs", "run-1"), "Go on")];
  // A press that began for one leader and ends on another sends nothing; so does a held key that the change came under.
  const pointer = pressStep(null, { type: "pointer" }, lead);
  assert.equal(pressStep(pointer.press, { type: "click", detail: 1 }, docs).acts, false);
  const key = pressStep(null, { type: "key", repeat: false }, lead);
  assert.equal(pressStep(key.press, { type: "click", detail: 0 }, docs).acts, false);
  assert.equal(pressStep(key.press, { type: "click", detail: 0 }, lead).acts, true);
  // The same leader, and another run, no run, another project, other words, or data that isn't current: each is
  // another thing to press, and a press that began on the first acts on none of them.
  const others = [
    sendOn(to("claude:lead", null), "Go on"),
    sendOn(to("claude:lead", "run-2"), "Go on"),
    sendOn({ ...to("claude:lead", "run-1"), leading: { project: "p2", run: "run-1" } }, "Go on"),
    sendOn(to("claude:lead", "run-1"), "Go on, and stop after the first task"),
    sendOn(to("claude:lead", "run-1", true), "Go on"),
  ];
  assert.equal(new Set([lead, docs, ...others]).size, 7);
  for (const other of others) {
    assert.equal(pressStep(key.press, { type: "click", detail: 0 }, other).acts, false, other);
    assert.equal(pressStep(pointer.press, { type: "click", detail: 1 }, other).acts, false, other);
  }
  // A space at the end isn't sent, so it is no other message.
  assert.equal(sendOn(to("claude:lead", "run-1"), "Go on "), lead);
});

test("the app asks the engine nothing for Team that it didn't ask before: the top bar offers Team without knowing any project's setting", () => {
  const read = (file: string) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
  const app = read("App.tsx");
  assert.doesNotMatch(app, /api\s*\.\s*workspace\(/, "no read of the board of its own");
  assert.doesNotMatch(app, /teamShown/);
  // Team is offered from the first launch, so nothing has to tell the app whether a project has it on.
  assert.match(app, /onOpenTeam=\{\(\) => openView\("team"\)\}/);
  assert.doesNotMatch(app, /onTeamProjects|teamAnywhere/);
});
