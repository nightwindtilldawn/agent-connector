// What a sent message's receipt says and what the Team page lists under Activity (web/src/team-receipt.ts;
// docs/team-conversation.md): one recipient or none and never another session, as what it was written to, and each
// view listing only what is its own.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CoordinationAct } from "../src/api-types.ts";
import type { TeamView } from "../web/src/team-address.ts";
import { ACTIVITY_PAGE, activityRows, actsIn, receiptOf, sentIn } from "../web/src/team-receipt.ts";
import { SENT_STATE, type SentMessage } from "../web/src/team-room.ts";

const AUTH = "codex:7f3a9c21-auth";
const TWIN = "codex:b84e0d56-auth";
const LEAD = "claude:lead";
const stream = (id: string) => ({ w1: "Checkout", w2: "Mobile app" })[id] ?? id;
const message = (id: string, session: string, at: number, more: Partial<SentMessage> = {}): SentMessage => ({
  id,
  session,
  text: `Message ${id}`,
  at,
  state: "started",
  ...more,
});

test("a receipt says how many sessions a message reached: one or none, and never another", () => {
  const states = Object.keys(SENT_STATE) as SentMessage["state"][];
  for (const state of states) {
    const receipt = receiptOf(message("d-1", AUTH, 1, { state }), stream);
    assert.equal(receipt.state, SENT_STATE[state]);
    // Every one of them names at most one session, and says in so many words that no other got it.
    assert.match(receipt.reach, /^(Sending to 1 session|1 recipient|1 session at most|0 recipients)/, state);
    assert.ok(/0 other sessions|no session received it|wasn't sent/.test(receipt.reach), `${state}: ${receipt.reach}`);
  }
  assert.equal(receiptOf(message("d-1", AUTH, 1), stream).reach, "1 recipient · 0 other sessions");
  assert.deepEqual(
    states.map((state) => receiptOf(message("d-1", AUTH, 1, { state }), stream).tone),
    ["info", "info", "info", "success", "danger", "danger", "warning"],
  );
  // Only a message of which nothing is known for sure is said to have reached "at most" one.
  assert.match(receiptOf(message("d-1", AUTH, 1, { state: "unknown" }), stream).reach, /^1 session at most/);
  assert.match(receiptOf(message("local:1:a:1", AUTH, 1, { state: "refused" }), stream).reach, /^0 recipients/);
});

test("a receipt says as what the session was written to, and carries the engine's delivery id or none", () => {
  const direct = receiptOf(message("d-2", AUTH, 1, { direct: { project: "p", stamp: "a".repeat(64) }, stream: "w1" }), stream);
  assert.deepEqual([direct.as, direct.delivery], ["This session, as itself", "d-2"]);
  const target = { project: "p", scope: "w1", run: "run-1", designation: "d", session: LEAD, epoch: 3 };
  assert.equal(receiptOf(message("d-3", LEAD, 1, { target, stream: "w1" }), stream).as, "The leader of Checkout, in the run open then");
  assert.equal(receiptOf(message("d-4", LEAD, 1, { stream: "w2" }), stream).as, "The leader of Mobile app");
  assert.equal(receiptOf(message("d-5", LEAD, 1), stream).as, "The project's leader");
  // One the engine never took has no delivery to point to.
  assert.equal(receiptOf(message("local:17:ab12:1", LEAD, 1, { state: "failed" }), stream).delivery, null);
});

test("each view lists what was sent from it, and two sessions of one name are never mixed", () => {
  const sent = [
    message("a", LEAD, 1),
    message("b", LEAD, 2, { stream: "w1" }),
    message("c", AUTH, 3, { stream: "w1", direct: { project: "p", stamp: "1".repeat(64) } }),
    message("d", TWIN, 4, { stream: "w2", direct: { project: "p", stamp: "2".repeat(64) } }),
    message("e", TWIN, 5, { direct: { project: "p", stamp: "2".repeat(64) } }),
  ];
  const ids = (view: TeamView) => sentIn(sent, view).map((m) => m.id);
  assert.deepEqual(ids({ kind: "all" }), ["a", "b", "c", "d", "e"]);
  assert.deepEqual(ids({ kind: "stream", stream: "w1" }), ["b", "c"]);
  assert.deepEqual(ids({ kind: "stream", stream: "w2" }), ["d"]);
  assert.deepEqual(ids({ kind: "session", stream: "w1", session: AUTH }), ["c"]);
  // The twin's own view: what was written to it in its workstream or outside any, never the other session's.
  assert.deepEqual(ids({ kind: "session", stream: "w2", session: TWIN }), ["d", "e"]);
  assert.deepEqual(ids({ kind: "session", stream: null, session: TWIN }), ["d", "e"]);
  assert.deepEqual(ids({ kind: "group", stream: "w1", group: "w1", agent: "codex", sessions: [AUTH, TWIN] }), ["c", "e"]);
  assert.deepEqual(ids({ kind: "session", stream: null, session: "codex:nobody" }), []);
});

const act = (seq: number, at: number, kind: CoordinationAct["kind"], detail: Record<string, unknown>): CoordinationAct => ({
  seq,
  revision: 1,
  kind,
  session: "claude:coordinator",
  detail,
  reason: "Because.",
  at,
});

test("a workstream lists the coordinator's acts that name it or its run, and a session those that name it", () => {
  const acts = [
    act(1, 10, "create-workstream", { workstream: "w1" }),
    act(2, 20, "name-leader", { workstream: "w2", session: LEAD, replaced: [] }),
    act(3, 30, "move-turns", { from: "run-1", to: "run-2", turns: 4, limits: { "run-1": 26, "run-2": 34 } }),
    act(4, 40, "set-order", { to: ["w2", "w1"] }),
    act(5, 50, "dependency", { change: "add", task: "t1", on: "t2" }),
  ];
  const seqs = (view: TeamView, run: string | null) => actsIn(acts, view, run).map((a) => a.seq);
  assert.deepEqual(seqs({ kind: "all" }, null), [1, 2, 3, 4, 5]);
  assert.deepEqual(seqs({ kind: "stream", stream: "w1" }, "run-1"), [1, 3, 4]);
  assert.deepEqual(seqs({ kind: "stream", stream: "w1" }, null), [1, 4], "without an open run, only what names the workstream");
  assert.deepEqual(seqs({ kind: "stream", stream: "w2" }, "run-2"), [2, 3, 4]);
  assert.deepEqual(seqs({ kind: "session", stream: "w2", session: LEAD }, null), [2]);
  assert.deepEqual(seqs({ kind: "session", stream: "w1", session: AUTH }, null), []);
});

test("activity is one list, the newest first, of what the owner sent and what was done without them", () => {
  const sent = [message("a", LEAD, 15), message("b", AUTH, 40)];
  const acts = [act(1, 10, "create-workstream", { workstream: "w1" }), act(2, 40, "set-order", { to: ["w1"] }), act(3, 60, "set-order", { to: [] })];
  assert.deepEqual(
    activityRows(sent, acts, "all").map((r) => r.key),
    ["act:3", "sent:b", "act:2", "sent:a", "act:1"],
  );
  assert.deepEqual(
    activityRows(sent, acts, "sent").map((r) => r.key),
    ["sent:b", "sent:a"],
  );
  assert.deepEqual(
    activityRows(sent, acts, "automatic").map((r) => r.key),
    ["act:3", "act:2", "act:1"],
  );
  assert.deepEqual(activityRows([], [], "all"), []);
  // Hundreds of them are one list, of which the page draws a part at a time.
  const many = Array.from({ length: 400 }, (_, i) => message(`m${i}`, i % 2 ? AUTH : TWIN, i));
  const rows = activityRows(many, [], "all");
  assert.equal(rows.length, 400);
  assert.deepEqual([rows[0].key, rows.at(-1)?.key], ["sent:m399", "sent:m0"]);
  assert.ok(ACTIVITY_PAGE < rows.length);
});
