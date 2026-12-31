// What counts as waiting, once, for the tab title, the top bar and the jump,
// and how the screen-edge strip presents it. Plain Node: no page needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PendingRequest, Session } from "../web/src/api.ts";
import { countWords, fitRows, keepOrder, pageTitle, shortAge, stripView, waitingList, waitingRows, waitingSummary } from "../web/src/waiting.ts";

let n = 0;
const card = (agent: string, sessionId: string, createdAt: number, kind = "permission", toolName = "Bash", extra: Partial<PendingRequest> = {}) =>
  ({ id: `r${++n}`, agent, sessionId, createdAt, kind, toolName, summary: "", questions: [], ...extra }) as PendingRequest;
const session = (key: string, state: Session["state"], updatedAt: number | null, extra: Partial<Session> = {}) =>
  ({ key, agent: key.split(":")[0], state, updatedAt, title: null, cwd: null, ...extra }) as Session;

test("one entry per session, with each request counted once", () => {
  const a = card("claude", "a", 100);
  const list = waitingList([], [a, card("claude", "a", 50, "question"), a]); // `a` reported twice
  assert.equal(list.length, 1);
  assert.deepEqual(
    { ...list[0], requestIds: list[0].requestIds.length },
    {
      key: "claude:a",
      agent: "claude",
      reason: "card",
      priority: 0,
      cards: 2,
      counts: { approval: 1, question: 1, plan: 0, other: 0 },
      requestIds: 2,
      since: 50,
    },
  );
  assert.equal(pageTitle(list), "(1) Agent Connector"); // not (2): the tab counts sessions, like the top bar
});

test("a session its agent says is waiting counts without a card, last of all", () => {
  const list = waitingList([session("claude:b", "waiting", 300), session("codex:c", "running", 100)], []);
  assert.deepEqual(
    list.map((w) => [w.key, w.reason, w.priority, w.cards, w.since]),
    [["claude:b", "agent", 4, 0, 300]],
  );
  assert.equal(pageTitle(list), "(1) Agent Connector");
});

test("a session with a card is listed once, as a card, even when its state also says waiting", () => {
  const list = waitingList([session("codex:x", "waiting", 10)], [card("codex", "x", 500)]);
  assert.deepEqual(
    list.map((w) => [w.key, w.reason, w.cards]),
    [["codex:x", "card", 1]],
  );
});

test("order: approval, question, plan, other request, the agent's word; then oldest; then the key", () => {
  const list = waitingList(
    [session("claude:agent-only", "waiting", 1), session("grok:idle", "idle", 1)],
    [
      card("codex", "plan", 10, "plan", "ExitPlanMode"),
      card("codex", "other", 5, "something-new"),
      card("deepseek", "question", 50, "question"),
      card("claude", "late-approval", 900),
      card("claude", "early-approval", 100),
      card("codex", "b-same-time", 700),
      card("codex", "a-same-time", 700),
      // A session takes its most urgent request: a question plus an approval ranks as an approval.
      card("deepseek", "mixed", 1000, "question"),
      card("deepseek", "mixed", 1001),
    ],
  );
  assert.deepEqual(
    list.map((w) => `${w.key}:${w.priority}`),
    [
      "claude:early-approval:0",
      "codex:a-same-time:0", // same priority and time: the key decides, so they never swap
      "codex:b-same-time:0",
      "claude:late-approval:0",
      "deepseek:mixed:0",
      "deepseek:question:1",
      "codex:plan:2",
      "codex:other:3",
      "claude:agent-only:4",
    ],
  );
});

test("a card for a session not listed yet still counts; nothing waiting is an empty list and the plain title", () => {
  assert.equal(waitingList([], [card("codex", "unlisted", 1)])[0].key, "codex:unlisted");
  const none = waitingList([session("claude:a", "running", 1)], []);
  assert.deepEqual(none, []);
  assert.equal(pageTitle(none), "Agent Connector");
});

test("rows: the session's title, else its folder's name, and what it waits on, in words", () => {
  const rows = waitingRows(
    [session("claude:a", "running", 5, { title: "Fix the login bug", cwd: "C:/work/app" }), session("claude:b", "waiting", 9, { cwd: "C:/work/api" })],
    [
      card("claude", "a", 10, "permission", "Bash", { cwd: "C:/work/app" }),
      card("codex", "new", 20, "question", "AskUserQuestion", { cwd: "C:/work/site" }),
      card("codex", "plan", 25, "plan", "ExitPlanMode"),
      card("codex", "three", 30),
      card("codex", "three", 31, "permission", "Edit"),
      card("codex", "three", 32, "permission", "Write"),
      card("deepseek", "mixed", 40),
      card("deepseek", "mixed", 41, "question"),
      card("deepseek", "mixed", 42, "question"),
    ],
  );
  assert.deepEqual(
    rows.map((r) => [r.key, r.title, r.what]),
    [
      ["claude:a", "Fix the login bug", "Approval: Bash"],
      ["codex:three", "New session", "3 approvals"], // no title and no folder: said so, not made up
      ["deepseek:mixed", "New session", "1 approval · 2 questions"],
      ["codex:new", "site", "Question"], // not listed yet: its folder's name
      ["codex:plan", "New session", "Plan confirmation"],
      ["claude:b", "api", "Waiting for you"], // no card: the agent's own word
    ],
  );
});

test("long, multilingual and odd titles pass through as they are (the page truncates them)", () => {
  const long = `${"修复登录错误 ".repeat(20)}🚀 ${"x".repeat(300)}`;
  const [row] = waitingRows([session("claude:a", "waiting", 1, { title: `  ${long}  ` })], []);
  assert.equal(row.title, long.trim());
  const [blank] = waitingRows([session("claude:b", "waiting", 1, { title: "   " })], []);
  assert.equal(blank.title, "New session");
});

test("the header's summary counts every waiting request across sessions, and none says nothing", () => {
  const list = waitingList(
    [session("claude:z", "waiting", 1)],
    [card("claude", "a", 1), card("claude", "a", 2), card("codex", "b", 3, "question"), card("codex", "c", 4), card("x", "d", 5, "plan")],
  );
  assert.equal(waitingSummary(list), "3 approvals · 1 question · 1 plan");
  assert.equal(waitingSummary(waitingList([session("claude:z", "waiting", 1)], [])), null);
  assert.equal(countWords({ approval: 0, question: 0, plan: 0, other: 2 }), "2 other requests");
});

test("presentation: hidden, a lone row, a bounded list with the rest counted, and the compact counter", () => {
  assert.deepEqual(stripView(0, "adaptive", null), { kind: "hidden" });
  assert.deepEqual(stripView(0, "adaptive", "expanded"), { kind: "hidden" }); // nothing waiting hides it, whatever was chosen
  assert.deepEqual(stripView(1, "adaptive", null), { kind: "single" });
  assert.deepEqual(stripView(1, "expanded", null), { kind: "list", rows: 1, overflow: 0 });
  assert.deepEqual(stripView(3, "adaptive", null), { kind: "list", rows: 3, overflow: 0 });
  assert.deepEqual(stripView(5, "adaptive", null), { kind: "list", rows: 5, overflow: 0 });
  assert.deepEqual(stripView(12, "adaptive", null), { kind: "list", rows: 5, overflow: 7 });
  assert.deepEqual(stripView(12, "adaptive", null, 3), { kind: "list", rows: 3, overflow: 9 }); // a short screen
  assert.deepEqual(stripView(12, "compact", null), { kind: "compact" });
});

test("a manual collapse or expand holds, whatever arrives, until the user changes it", () => {
  // Collapsed by hand: more sessions arriving never open it again.
  for (const count of [1, 2, 6, 50]) assert.deepEqual(stripView(count, "adaptive", "collapsed"), { kind: "compact" });
  // Expanded by hand from the compact mode: it stays a list.
  assert.deepEqual(stripView(2, "compact", "expanded"), { kind: "list", rows: 2, overflow: 0 });
  assert.deepEqual(stripView(1, "compact", "expanded"), { kind: "list", rows: 1, overflow: 0 });
});

test("rows that fit: five on a normal screen, fewer on a short one, never none", () => {
  assert.equal(fitRows(432), 5); // 40% of a 1080px work area
  assert.equal(fitRows(250), 3);
  assert.equal(fitRows(40), 1);
});

test("while the pointer is on the strip, rows keep their places; new ones go after, resolved ones go", () => {
  const rows = (...keys: string[]) => keys.map((key) => ({ key }));
  // A new approval would sort first; under the pointer it waits at the end instead.
  assert.deepEqual(
    keepOrder(["a", "b", "c"], rows("new", "a", "c", "b"), true).map((r) => r.key),
    ["a", "b", "c", "new"],
  );
  assert.deepEqual(
    keepOrder(["a", "b", "c"], rows("c", "a"), true).map((r) => r.key),
    ["a", "c"],
  ); // b was answered
  assert.deepEqual(
    keepOrder(["a", "b", "c"], rows("new", "a", "c", "b"), false).map((r) => r.key),
    ["new", "a", "c", "b"],
  );
});

test("ages in a few characters, and nothing made up when the time is unknown", () => {
  const now = 10_000_000_000;
  assert.equal(shortAge(now - 5_000, now), "now");
  assert.equal(shortAge(now - 4 * 60_000, now), "4m");
  assert.equal(shortAge(now - 2 * 3_600_000, now), "2h");
  assert.equal(shortAge(now - 3 * 86_400_000, now), "3d");
  assert.equal(shortAge(0, now), "");
  assert.equal(shortAge(now + 60_000, now), "now"); // a clock a little ahead: not negative
});

test("a burst: 20 sessions waiting at once, each counted once, five shown and the rest counted", () => {
  const requests: PendingRequest[] = [];
  for (let i = 0; i < 20; i++) requests.push(card(i % 2 ? "codex" : "claude", `s${String(i).padStart(2, "0")}`, 1000 + i, i % 3 ? "permission" : "question"));
  // The same events replayed (a reconnect): nothing doubles.
  const list = waitingList([], [...requests, ...requests]);
  assert.equal(list.length, 20);
  assert.equal(
    list.reduce((sum, w) => sum + w.cards, 0),
    20,
  );
  assert.deepEqual(stripView(list.length, "adaptive", null), { kind: "list", rows: 5, overflow: 15 });
  assert.equal(waitingSummary(list), "13 approvals · 7 questions");
  // All resolved at once: hidden.
  assert.deepEqual(stripView(waitingList([], []).length, "adaptive", null), { kind: "hidden" });
});

test("strip preferences: safe defaults for missing, old or damaged values, and a mode change clears a manual choice", async () => {
  const { readStripPrefs, changeStripPrefs, STRIP_DEFAULTS } = await import("../web/src/stripPrefs.ts");
  assert.deepEqual(readStripPrefs(null), STRIP_DEFAULTS);
  assert.deepEqual(readStripPrefs("{not json"), STRIP_DEFAULTS);
  assert.deepEqual(
    readStripPrefs(JSON.stringify({ position: "middle", mode: "loud", enabled: "yes", manual: "half", showWorking: "no", showLimits: 1 })),
    STRIP_DEFAULTS,
  );
  // Saved before working sessions and limits existed: both on.
  assert.deepEqual(readStripPrefs(JSON.stringify({ enabled: false, showWhen: "always", position: "bottom-left", mode: "compact", manual: "expanded" })), {
    ...STRIP_DEFAULTS,
    enabled: false,
    showWhen: "always",
    position: "bottom-left",
    mode: "compact",
    manual: "expanded",
    showWorking: true,
    showLimits: true,
    showFinished: true,
  });
  assert.equal(readStripPrefs(JSON.stringify({ showWorking: false })).showWorking, false);
  assert.equal(readStripPrefs(JSON.stringify({ showLimits: false })).showLimits, false);
  assert.equal(readStripPrefs(JSON.stringify({ showFinished: false })).showFinished, false);
  const collapsed = changeStripPrefs(STRIP_DEFAULTS, { manual: "collapsed" });
  assert.equal(changeStripPrefs(collapsed, { position: "top-left" }).manual, "collapsed"); // other changes keep it
  assert.equal(changeStripPrefs(collapsed, { mode: "expanded" }).manual, null); // a new mode starts over
});

test("submitted answers do not count as waiting, a retryable failure does", () => {
  for (const state of ["submitting", "queued", "delivered", "uncertain", "failed"] as const) {
    const question = card("codex", "x", 100, "question", "Question", { delivery: { state, retryable: state === "failed", answers: {} } });
    assert.equal(waitingRows([], [question]).length, state === "failed" ? 1 : 0);
  }
});
