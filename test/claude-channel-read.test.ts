// What a channel says of a prompt it gave an id (WorkbenchReplies.read): `status` never throws, so it can't tell a
// file that can't be read now from one that isn't there. `read` can: the first is asked again, the second is not known.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AntigravityChannel } from "../src/antigravity-channel.ts";
import { ClaudeChannel } from "../src/claude-channel.ts";

test("a prompt's file half-written can't be read now, whole it has its word, and removed it isn't known", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-channel-read-"));
  try {
    const channel = new ClaudeChannel(dir);
    const folder = join(dir, "prompts", "s1");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "p1.json");
    writeFileSync(file, '{"id":');
    assert.throws(() => channel.read("s1", "p1"));
    assert.equal(channel.status("s1", "p1"), undefined);
    for (const [more, state] of [
      [{}, "waiting"],
      [{ takenAt: 2 }, "taken"],
      [{ takenAt: 2, startedAt: 3 }, "started"],
      [{ takenAt: 2, refused: "Busy." }, "refused"],
    ] as const) {
      writeFileSync(file, JSON.stringify({ id: "p1", text: "Go on.", at: 1, ...more }));
      assert.deepEqual([channel.read("s1", "p1")?.state, channel.status("s1", "p1")?.state], [state, state]);
    }
    // Antigravity's helper can't confirm a start: both reads say so.
    writeFileSync(file, JSON.stringify({ id: "p1", text: "Go on.", at: 1, takenAt: 2, startedAt: 3 }));
    const antigravity = new AntigravityChannel(dir);
    assert.deepEqual([antigravity.read("s1", "p1")?.state, antigravity.status("s1", "p1")?.state], ["refused", "refused"]);
    rmSync(file);
    assert.deepEqual([channel.read("s1", "p1"), channel.status("s1", "p1")], [undefined, undefined]);
    assert.deepEqual([channel.read("s1", "not an id"), channel.read("s1", "p2")], [undefined, undefined]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
