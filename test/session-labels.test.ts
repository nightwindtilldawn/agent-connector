import assert from "node:assert/strict";
import { test } from "node:test";
import { sessionTails } from "../web/src/session-labels.ts";

test("busy session lists show the useful case number before the common ending, independent of sort", () => {
  const keys = Array.from({ length: 240 }, (_, i) => "claude:" + String(i + 1).padStart(3, "0"));
  const name = (key: string) => "Investigate recurring failed mobile checkout • " + key.slice(-3) + " / " + "release-".repeat(8);
  const tags = sessionTails(keys, name);
  assert.equal(tags.get("claude:001"), "001");
  assert.equal(new Set(tags.values()).size, keys.length);
  assert.deepEqual(sessionTails(keys.reverse(), name), tags);
  assert.equal(sessionTails(["codex:1", "codex:2"], (key) => (key.endsWith("1") ? "Fix" : "Review")).size, 0);
});

test("shared short ids, aliases, missing words and common endings keep their original keys", () => {
  const keys = ["codex:10000", "claude:10000", "codex:20000"];
  const tags = sessionTails(keys, () => "Same alias");
  assert.equal(new Set(tags.values()).size, 3);
  assert.match(tags.get(keys[0])!, /^codex #/);
  const long = ["codex:a000000000000000000", "codex:b000000000000000000"];
  const compact = sessionTails(long, (key) => "Review docs" + (key === long[0] ? "" : " today"));
  assert.equal(new Set(compact.values()).size, 2);
  assert.ok([...compact.values()].every((label) => label.length <= 10));
  assert.deepEqual([...sessionTails(keys.slice(0, 2), (key) => "Common prefix / " + (key === keys[0] ? "北区" : "南区")).values()], ["北区", "南区"]);
});
