// Where a control of the Team page takes the owner (web/src/team-jump.ts). The walk in experiments/team-page presses
// them with the keyboard, in a window as narrow as a phone.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { arriveAt, onceOnSummary } from "../web/src/team-jump.ts";

/** An element, as far as arriving at it goes, with what was done to it in order. */
function element(tagName: string, tabIndex: number, details?: { open: boolean }) {
  const did: unknown[] = [];
  let place = tabIndex;
  const target = {
    tagName,
    closest: () => details ?? null,
    get tabIndex() {
      return place;
    },
    set tabIndex(to: number) {
      place = to;
      did.push(["tabIndex", to]);
    },
    focus: (how: unknown) => did.push(["focus", how]),
    scrollIntoView: (how: unknown) => did.push(["scroll", how]),
  };
  return { did, target: target as unknown as HTMLElement };
}
// At once, so nobody who asks for less motion sees any.
const arrived = [
  ["focus", { preventScroll: true }],
  ["scroll", { block: "start", behavior: "instant" }],
];

test("a heading can take the focus once a control goes there, and is scrolled to without motion", () => {
  const { did, target } = element("H2", -1);
  arriveAt(target);
  assert.deepEqual(did, [["tabIndex", -1], ...arrived]);
});

test("continuing in a longer session list moves focus without scrolling past its heading unnecessarily", () => {
  const { did, target } = element("BUTTON", 0);
  arriveAt(target, "nearest");
  assert.deepEqual(did, [
    ["focus", { preventScroll: true }],
    ["scroll", { block: "nearest", behavior: "instant" }],
  ]);
});

test("a task's title keeps its place in the Tab order, and a task that was folded again is opened", () => {
  const details = { open: false };
  const { did, target } = element("SUMMARY", 0, details);
  arriveAt(target);
  assert.deepEqual(did, arrived);
  assert.equal(details.open, true);
});

test("a control inside a closed part is arrived at without opening anything, and nothing to arrive at is no error", () => {
  const details = { open: false };
  arriveAt(element("SELECT", 0, details).target);
  assert.equal(details.open, false);
  arriveAt(null);
  arriveAt(undefined);
});

test("the key that jumped to a task doesn't fold it while it is still held", () => {
  const stopped = (event: { repeat: boolean; key: string }, tagName: string) => {
    let stops = 0;
    onceOnSummary({ ...event, target: { tagName }, preventDefault: () => stops++ });
    return stops === 1;
  };
  assert.equal(stopped({ repeat: true, key: "Enter" }, "SUMMARY"), true);
  assert.equal(stopped({ repeat: true, key: " " }, "SUMMARY"), true);
  // A press of its own folds it, other keys go on repeating, and a held key writes in a field.
  assert.equal(stopped({ repeat: false, key: "Enter" }, "SUMMARY"), false);
  assert.equal(stopped({ repeat: true, key: "Tab" }, "SUMMARY"), false);
  assert.equal(stopped({ repeat: true, key: "Enter" }, "TEXTAREA"), false);
});

test("every control of the Team page that jumps goes through the one helper", () => {
  const read = (file: string) => readFileSync(new URL(`../web/src/${file}`, import.meta.url), "utf8");
  const page = read("TeamPage.tsx");
  // The room's other parts as well: none moves the focus or the page by itself.
  for (const file of ["TeamPage.tsx", "TeamComposer.tsx", "TeamNow.tsx", "TeamRail.tsx", "TeamRoom.tsx"])
    assert.doesNotMatch(read(file), /\.focus\(|scrollIntoView/, file);
  assert.match(page, /seePlan=\{seePlan\}/);
  assert.match(page, /seeLeader=\{seeLeader\}/);
  // The plan, a task, the leader's choice in its dialog, and what waits for the owner in the overview: each is a jump,
  // and the one place that makes a jump goes through the helper for every one of them.
  for (const to of ["plan", "task", "who-leads"]) assert.match(page, new RegExp(`setJump\\(\\{ to: "${to}" \\}\\)`));
  assert.match(page, /setJump\(\{ to: "need", task \}\)/);
  const jump = page.slice(page.indexOf("if (!jump) return;"), page.indexOf("}, [jump]);"));
  assert.equal(jump.match(/arriveAt\(/g)?.length, 3);
  assert.match(jump, /if \(jump\.to === "need"\) arriveAt\(.*\);\s+else if \(jump\.to === "who-leads"\) arriveAt\(.*\);\s+else arriveAt\(/);
  // A text put back into the composer takes the owner to the composer.
  assert.match(read("TeamComposer.tsx"), /arriveAt\(field\.current\)/);
  assert.match(read("Workbench.tsx"), /if \(revealFocused\.current\) arriveAt\(taskHeading\.current\)/);
});
