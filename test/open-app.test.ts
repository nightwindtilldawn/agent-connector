// The links that open a session in its agent's app: built only from ids of
// the expected shape, and only for agents that have one.
import { test } from "node:test";
import assert from "node:assert/strict";
const { appLink, schemeRegistered } = await import("../src/open-app.ts");

test("links for Grok Bot and DeepSeek Harness, nothing for odd ids or other agents", () => {
  const known = (s: string) => schemeRegistered(s);
  if (known("grokbot")) {
    assert.equal(appLink("grok-bot", "126dbae3-ad9b"), "grokbot://app/v1/agent?id=126dbae3-ad9b");
    assert.equal(appLink("grok-bot", "a&b=c"), null);
  }
  if (known("dsh")) {
    assert.equal(appLink("deepseek", "session-c907a20e-9785-4770-80e4-1696fab35228"), "dsh://open?session=session-c907a20e-9785-4770-80e4-1696fab35228");
    assert.equal(appLink("deepseek", "session-x\" & calc"), null);
  }
  assert.equal(appLink("grok", "anything"), null);
  assert.equal(appLink("claude", "0b6a1c1e-0000-0000-0000-000000000000"), null);
  assert.equal(schemeRegistered("agent-connector-no-such-scheme"), false);
});
