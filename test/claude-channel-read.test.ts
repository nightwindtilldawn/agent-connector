// What a channel says of a prompt it gave an id (WorkbenchReplies.read): `status` never throws, so it can't tell a
// file that can't be read now from one that isn't there. `read` can: the first is asked again, the second is not known.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AntigravityChannel } from "../src/antigravity-channel.ts";
import { ClaudeChannel } from "../src/claude-channel.ts";
import { channelDelivery } from "../src/messaging/channel-delivery.ts";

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

test("the delivery follower asks again about a receipt it can't read now, so the refusal written next is still taken in", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-channel-read-"));
  try {
    const channel = new ClaudeChannel(dir);
    const delivery = channelDelivery(channel, "Claude Code");
    const folder = join(dir, "prompts", "s1");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "m-1.json");
    const message = { id: "m-1", receipt: "m-1", sentAt: 1 };
    const prompt = { id: "m-1", text: "Go on.", at: 1, takenAt: 2 };
    writeFileSync(file, JSON.stringify(prompt));
    assert.equal(delivery.observe("s1", message), "pending");
    // The client is writing its receipt. The file is there: that is no sign that the message is gone.
    writeFileSync(file, JSON.stringify({ ...prompt, refused: "Busy." }).slice(0, 20));
    assert.equal(delivery.observe("s1", message), "pending");
    writeFileSync(file, JSON.stringify({ ...prompt, refused: "Busy." }));
    assert.deepEqual(delivery.observe("s1", message), { failed: "Busy." });
    writeFileSync(file, JSON.stringify({ ...prompt, startedAt: 3 }));
    assert.equal(delivery.observe("s1", message), "observed");
    // Only a file that isn't there is unknown.
    rmSync(file);
    assert.equal(delivery.observe("s1", message), "unknown");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a receipt whose write never finished is removed in time, and then nothing is known of its message", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-channel-read-"));
  try {
    const channel = new ClaudeChannel(dir);
    const delivery = channelDelivery(channel, "Claude Code");
    const folder = join(dir, "prompts", "s1");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, "m-1.json");
    const message = { id: "m-1", receipt: "m-1", sentAt: 1 };
    writeFileSync(file, '{"id":"m-1","takenAt":');
    const now = Date.now();
    // For a while it may still be written: it is kept, and asked about again.
    channel.tidy(now + 60_000);
    assert.ok(existsSync(file));
    assert.equal(delivery.observe("s1", message), "pending");
    // After five minutes it never will be whole. The journal then says the message is uncertain, as it did before, so
    // the owner can send it again and its text goes when its time is up.
    channel.tidy(now + 6 * 60_000);
    assert.ok(!existsSync(file));
    assert.equal(delivery.observe("s1", message), "unknown");
    assert.equal(channel.read("s1", "m-1"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
