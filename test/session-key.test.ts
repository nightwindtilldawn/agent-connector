import { test } from "node:test";
import assert from "node:assert/strict";
import { SESSION_KEY, sessionKey } from "../src/messaging/principal.ts";

const parts = (key: string) => SESSION_KEY.exec(key)?.slice(1) ?? null;
const longest = { agent: "a".repeat(40), sessionId: "s_-".repeat(42) + "12" };

test("a session key is read back as the agent's id and the session's id it was written from", () => {
  for (const p of [{ agent: "alpha", sessionId: "a1" }, { agent: "a-b_c", sessionId: "0123-4567" }, longest])
    assert.deepEqual(parts(sessionKey(p)), [p.agent, p.sessionId]);
});

test("nothing else is a session key: a part missing or too long, another character, or anything around it", () => {
  const { agent, sessionId } = longest;
  const others = ["", ":", "alpha", "alpha:", ":a1", "alpha:a1:x", " alpha:a1", "alpha:a1\n", "al pha:a1", "alpha:ä", "../x:a1"];
  for (const key of [...others, `${agent}a:${sessionId}`, `${agent}:${sessionId}s`]) assert.equal(parts(key), null, JSON.stringify(key));
});
