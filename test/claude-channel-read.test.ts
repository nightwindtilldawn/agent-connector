// What a channel says of a prompt it gave an id (WorkbenchReplies.read): `status` never throws, so it can't tell a
// file that can't be read now from one that isn't there. `read` can: the first is asked again, the second is not known.
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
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
    // However old the file is: only what the channel has itself seen of it counts, by the time it is given.
    utimesSync(file, new Date(0), new Date(0));
    const now = 1_000_000;
    // For a while it may still be written: it is kept, and asked about again.
    channel.tidy(now);
    channel.tidy(now + 4 * 60_000);
    assert.ok(existsSync(file));
    assert.equal(delivery.observe("s1", message), "pending");
    // It is written on: the five minutes begin again.
    writeFileSync(file, '{"id":"m-1","takenAt":3,');
    utimesSync(file, new Date(0), new Date(0));
    channel.tidy(now + 6 * 60_000);
    channel.tidy(now + 10 * 60_000);
    assert.ok(existsSync(file));
    // The same for five minutes: it never will be whole. The journal then says the message is uncertain, as it did
    // before, so the owner can send it again and its text goes when its time is up.
    channel.tidy(now + 11 * 60_000);
    assert.ok(!existsSync(file));
    assert.equal(delivery.observe("s1", message), "unknown");
    assert.equal(channel.read("s1", "m-1"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Codex round 17, blocking 3: a whole prompt nobody had taken was removed after one read of it failed, because the
// file was older than five minutes. That a file can't be read says nothing of what is in it.
test("a prompt that can't be read because another program holds it is kept, however old it is and however often", () => {
  const dir = mkdtempSync(join(tmpdir(), "ac-channel-read-"));
  const read = fs.readFileSync;
  try {
    const channel = new ClaudeChannel(dir);
    const id = "m-1";
    const file = join(dir, "prompts", "s1", `${id}.json`);
    mkdirSync(join(dir, "prompts", "s1"), { recursive: true });
    const at = Date.now();
    writeFileSync(file, JSON.stringify({ id, text: "Go on.", at, expiresAt: at + 60 * 60_000 }));
    utimesSync(file, new Date(0), new Date(0));
    const whole = read(file, "utf8");
    fs.readFileSync = ((path: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(path) === file) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
      return (read as (...a: unknown[]) => unknown)(path, ...rest);
    }) as typeof fs.readFileSync;
    syncBuiltinESMExports();
    for (const minutes of [0, 1, 6, 30, 59]) channel.tidy(at + minutes * 60_000);
    fs.readFileSync = read;
    syncBuiltinESMExports();
    assert.equal(read(file, "utf8"), whole);
    assert.deepEqual(channel.read("s1", id), { id, state: "waiting" });
    // Not the same thing as one that was read and isn't whole: that one's five minutes begin when it is first read so.
    channel.tidy(at + 60 * 60_000 - 1);
    assert.ok(existsSync(file));
  } finally {
    fs.readFileSync = read;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});
