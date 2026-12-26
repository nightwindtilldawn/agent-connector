// The Team page's choices, unsaved text and sending (web/src/team-pick.ts, team-plan-edit.ts, team-unsaved.ts,
// team-sending.ts), when the page's data or the engine's answer changes under the owner: what is saved is what is
// shown, a choice that is gone is said to be gone, nothing written during a save is lost, and one change is sent at a time.
import assert from "node:assert/strict";
import { test } from "node:test";
import { PLAN_SCHEMA, type PlanProposal } from "../src/api-types.ts";
import type { TeamAction } from "../web/src/team-contract.ts";
import { GONE, type Held, heldNow, LOST, MOVED, pickOf } from "../web/src/team-pick.ts";
import { changeTask, draftGaps, draftOf, proposalOf, withoutGone } from "../web/src/team-plan-edit.ts";
import { IDLE, oneAtATime, type Sending, STILL_SENDING } from "../web/src/team-sending.ts";
import type { TeamResult } from "../web/src/team-source.ts";
import { unsaved } from "../web/src/team-unsaved.ts";
import { overwrites, planOffers } from "../web/src/team-view.ts";

const chosen = (value: string, about = "agent:a"): Held => ({ about, value, dropped: null });

test("a choice is shown and saved while it can be made, and one that is gone is neither, until the owner chooses again", () => {
  assert.deepEqual(pickOf(null, "a"), { value: "a", dropped: null }, "with nothing chosen, what stands");
  const held = chosen("b");
  assert.equal(heldNow(held, "agent:a", "a", ["a", "b"]), held);
  assert.deepEqual(pickOf(held, "a"), { value: "b", dropped: null });
  const gone = heldNow(held, "agent:a", "a", ["a"]);
  assert.deepEqual(pickOf(gone, "a"), { value: "", dropped: "gone" }, "never the name before it, never the id that is gone");
  // It came back while the owner read that it was gone: they choose again all the same.
  assert.equal(heldNow(gone, "agent:a", "a", ["a", "b"]), gone);
  assert.match(GONE, /Choose again/);
  // Nobody can always be chosen, and so can the name that stands.
  for (const value of ["", "a"]) assert.equal(heldNow(chosen(value), "agent:a", "a", [])?.dropped, null);
  // A list that couldn't be read says nothing of a choice.
  assert.equal(heldNow(held, "agent:a", "a", null), held);
});

test("a choice over a name that was changed elsewhere is dropped, and said to be, unless that is the very change it asked for", () => {
  const moved = heldNow(chosen("b"), "agent:c", "c", ["a", "b", "c"]);
  assert.deepEqual(pickOf(moved, "c"), { value: "c", dropped: "moved" });
  assert.equal(heldNow(moved, "agent:c", "c", ["a", "b", "c"]), moved, "said until the owner chooses again");
  assert.match(MOVED, /Nothing of it was saved/);
  assert.equal(heldNow(chosen("b"), "agent:b", "b", ["a", "b"]), null, "their own save");
});

test("in an edited plan a session or a workstream that is gone is marked, and the plan isn't saved until each is chosen again", () => {
  const plan: PlanProposal = {
    schema: PLAN_SCHEMA,
    workstream: { existing: "ws-old" },
    tasks: [
      { key: "a", title: "First", objective: "Do it.", acceptance: ["Done."], dependencies: [], agent: "codex:named", reviewer: null },
      { key: "b", title: "Second", objective: "Do it.", acceptance: ["Done."], dependencies: ["a"], agent: null, reviewer: null },
    ],
  };
  const streams = (...ids: string[]) => ids.map((id) => ({ id, name: id, purpose: "", archived: id === "ws-old", hiddenFromAgents: false }));
  const offers = (candidates: string[] | null, ...ids: string[]) => planOffers({ holders: [], candidates, workstreams: streams(...ids) }, plan);
  // Whom the plan itself names stands, listed in the project now or not, and so does its workstream, archived or not.
  const now = offers(["claude:x"], "ws-old", "ws-new");
  assert.deepEqual(now, { sessions: ["codex:named", "claude:x"], workstreams: ["ws-old", "ws-new"] });
  assert.equal(withoutGone(draftOf(plan), now).tasks[0].agent, "codex:named");
  const edit = changeTask({ ...draftOf(plan), workstream: "ws-new" }, "t1", { agent: "claude:x", reviewer: "claude:x" });
  assert.equal(withoutGone(edit, now), edit, "the same draft while each can be chosen");
  assert.deepEqual(draftGaps(edit), []);

  const left = withoutGone(edit, offers([], "ws-old"));
  assert.deepEqual([left.workstream, left.tasks[1].agent, left.tasks[1].reviewer, left.tasks[0].agent], [LOST, LOST, LOST, "codex:named"]);
  const gaps = ["Choose the workstream again.", "“Second” needs its worker chosen again.", "“Second” needs its reviewer chosen again."];
  assert.deepEqual(draftGaps(left), gaps);
  assert.deepEqual(draftGaps(withoutGone(left, now)), gaps, "it stays so when they come back");
  const again = changeTask({ ...left, workstream: "", name: "New" }, "t1", { agent: "", reviewer: "codex:named" });
  assert.deepEqual(draftGaps(again), []);
  assert.ok(!JSON.stringify(proposalOf(again)).includes(LOST));
  // Sessions that couldn't be read just now aren't gone.
  assert.equal(withoutGone(edit, offers(null, "ws-old", "ws-new")), edit);
});

test("what was sent is forgotten once it is saved, and what was written meanwhile is kept", () => {
  const sent = { purpose: "One line" };
  unsaved.set("stream:a", sent);
  unsaved.saved("stream:a", sent);
  assert.equal(unsaved.get("stream:a"), undefined);
  unsaved.set("stream:a", sent);
  const later = { purpose: "One line, and more" };
  unsaved.set("stream:a", later);
  unsaved.saved("stream:a", sent);
  assert.equal(unsaved.get("stream:a"), later);
  unsaved.set("stream:a", undefined);
});

test("a line that was changed elsewhere while the owner wrote their own is said before theirs replaces it", () => {
  const stream = (purpose: string) => ({ id: "ws", name: "Login", purpose, archived: false, hiddenFromAgents: false });
  const draft = { purpose: "Sign-in and reset", over: "Sign-in" };
  assert.equal(overwrites(stream("Sign-in"), draft), null);
  assert.equal(
    overwrites(stream("Sign-in and sign-up"), draft),
    "It was changed meanwhile to “Sign-in and sign-up”. Saving replaces that with what you wrote.",
  );
  assert.equal(overwrites(stream(""), draft), "It was emptied meanwhile. Saving puts what you wrote there.");
  assert.equal(overwrites(stream("Sign-in and reset"), draft), null, "the same as theirs");
  assert.equal(overwrites(stream("Anything"), { hidden: true }), null, "they wrote none");
});

test("one change is sent at a time: another pressed meanwhile isn't sent and says so, and so does one the engine refuses", async () => {
  const sent: string[] = [];
  const waiting: Array<(r: TeamResult) => void> = [];
  let last: Sending = IDLE;
  const now = (): Sending => last;
  const sender = oneAtATime(
    (a) => {
      sent.push(a.to === "claim" ? a.claim : "");
      return new Promise((done) => void waiting.push(done));
    },
    (next) => {
      last = next;
    },
  );
  const end = (claim: string): TeamAction => ({ to: "claim", claim });
  const first = sender.press("one", end("one"));
  assert.deepEqual(now(), { busy: "one", refused: [] });
  assert.equal(await sender.press("two", end("two")), false);
  assert.equal(await sender.press("two", end("two")), false);
  waiting[0]({ ok: true });
  assert.equal(await first, true);
  assert.deepEqual(sent, ["one"]);
  // The first one's success doesn't take away that the second wasn't sent.
  assert.deepEqual(now(), { busy: null, refused: [{ id: "two", action: end("two"), message: STILL_SENDING }] });
  const again = sender.press("two", end("two"));
  assert.deepEqual(now(), { busy: "two", refused: [] });
  waiting[1]({ ok: false, message: "It has ended already." });
  assert.equal(await again, false);
  assert.deepEqual(
    now().refused.map((r) => [r.id, r.message]),
    [["two", "It has ended already."]],
  );
  sender.dismiss("two");
  assert.deepEqual(now(), IDLE);
});
