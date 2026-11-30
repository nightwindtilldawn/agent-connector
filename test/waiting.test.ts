// What counts as waiting, once, for the tab title, the top bar and the jump
// (and later the strip). Plain Node: no page needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PendingRequest, Session } from "../web/src/api.ts";
import { pageTitle, waitingList } from "../web/src/waiting.ts";

const card = (agent: string, sessionId: string, createdAt: number) => ({ id: `${sessionId}-${createdAt}`, agent, sessionId, createdAt }) as PendingRequest;
const session = (key: string, state: Session["state"], updatedAt: number | null) => ({ key, agent: key.split(":")[0], state, updatedAt }) as Session;

test("one entry per session: two cards on one session wait as one, and the title agrees", () => {
  const list = waitingList([], [card("claude", "a", 100), card("claude", "a", 50)]);
  assert.deepEqual(list, [{ key: "claude:a", agent: "claude", reason: "card", cards: 2, since: 50 }]);
  assert.equal(pageTitle(list), "(1) Agent Connector"); // the tab used to say (2) while the top bar said 1
});

test("a session its agent says is waiting counts without a card, and the title counts it too", () => {
  const list = waitingList([session("claude:b", "waiting", 300), session("codex:c", "running", 100)], []);
  assert.deepEqual(list, [{ key: "claude:b", agent: "claude", reason: "agent", cards: 0, since: 300 }]);
  assert.equal(pageTitle(list), "(1) Agent Connector"); // the tab used to stay plain here
});

test("a session with a card is listed once, as a card, even when its state also says waiting", () => {
  const list = waitingList([session("codex:x", "waiting", 10)], [card("codex", "x", 500)]);
  assert.deepEqual(
    list.map((w) => [w.key, w.reason, w.cards]),
    [["codex:x", "card", 1]],
  );
});

test("cards come first, then the agents' own word, oldest first in each", () => {
  const list = waitingList(
    [session("claude:late", "waiting", 900), session("claude:early", "waiting", 100), session("grok:idle", "idle", 1)],
    [card("codex", "new", 800), card("deepseek", "old", 200)],
  );
  assert.deepEqual(
    list.map((w) => w.key),
    ["deepseek:old", "codex:new", "claude:early", "claude:late"],
  );
});

test("a card for a session not listed yet still counts", () => {
  assert.equal(waitingList([], [card("codex", "unlisted", 1)])[0].key, "codex:unlisted");
});

test("nothing waiting: an empty list and the plain title", () => {
  const list = waitingList([session("claude:a", "running", 1)], []);
  assert.deepEqual(list, []);
  assert.equal(pageTitle(list), "Agent Connector");
});
