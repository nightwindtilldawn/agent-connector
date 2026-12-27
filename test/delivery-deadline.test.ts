import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { CHECK_IN_LIFETIME_MS, ClaudeChannel, PROMPT_LIFETIME_MS } from "../src/claude-channel.ts";
import { openDb } from "../src/db.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { channelDelivery } from "../src/messaging/channel-delivery.ts";
import { type Delivery, Integrations, type Observation } from "../src/messaging/integration.ts";
import { codexDelivery } from "../src/messaging/integrations/codex.ts";
import { Messenger, UNCERTAIN_WATCH_MS } from "../src/messaging/messenger.ts";
import { Projects } from "../src/messaging/projects.ts";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const thread = "00000000-0000-4000-8000-000000000001";

function fixture(t: TestContext) {
  const db = openDb(":memory:");
  const dir = mkdtempSync(join(tmpdir(), "ac-deadline-"));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const start = (delivery: Delivery) =>
    new Messenger(db, new Integrations().register({ id: "fixture", delivery }), { projects: new Projects(db), access: new AgentAccess(db) });
  function put(m: Messenger, id: string, createdAt: number, state: "accepted" | "queued" | "retrievable" = "queued") {
    m.journal.insert({
      id,
      exchangeId: "exchange",
      idempotencyKey: id,
      grantSession: "owner",
      from: { kind: "user" },
      to: { agent: "fixture", sessionId: thread },
      text: "synthetic",
      replyTo: state === "retrievable" ? "parent" : null,
      resendOf: null,
      requireReply: false,
      state: state === "retrievable" ? state : "accepted",
      createdAt,
    });
    if (state === "queued") m.journal.setState(id, state, { receipt: id }, createdAt);
  }
  return { db, dir, start, put };
}

test("pending ages into uncertainty once, with late refusal or confirmation measured from that transition", (t) => {
  const { start, put } = fixture(t);
  const evidence = new Map<string, Observation>();
  let checks = 0;
  let sends = 0;
  const adapter: Delivery = {
    availability: () => ({ ok: true, needsWake: false }),
    dispatch: async () => {
      sends++;
      return { state: "queued" };
    },
    observe: (_, m) => {
      checks++;
      return evidence.get(m.id) ?? "pending";
    },
  };
  const m = start(adapter);
  const now = 100 * DAY;
  for (const id of ["late", "refusal", "never", "parent"]) put(m, id, DAY);
  put(m, "pull", DAY, "retrievable");
  put(m, "recent", now - HOUR + 1);
  put(m, "accepted", DAY, "accepted");
  put(m, "just-dispatched", DAY);
  // A held or retrievable message can become a native dispatch well after creation.
  m.journal.setState("just-dispatched", "queued", {}, now);
  const recovered = start(adapter);
  assert.equal(recovered.follow(now), 5);
  assert.equal(recovered.journal.get("accepted")!.state, "uncertain");
  assert.equal(recovered.journal.get("recent")!.state, "queued");
  assert.equal(recovered.journal.get("just-dispatched")!.state, "queued");
  assert.equal(recovered.journal.get("late")!.updatedAt, now);
  assert.equal(recovered.journal.get("late")!.state, "uncertain");
  assert.equal(recovered.journal.byIdempotencyKey("owner", "late")?.id, "late");
  assert.equal(checks, 7, "one observation per message this pass");
  evidence.set("late", "observed");
  evidence.set("refusal", { failed: "busy" });
  const again = start(adapter);
  again.follow(now + UNCERTAIN_WATCH_MS - 1);
  assert.equal(again.journal.get("late")!.state, "observed");
  assert.equal(again.journal.get("late")!.reason, null);
  assert.equal(again.journal.get("refusal")!.reason, "busy");
  assert.equal(again.journal.get("refusal")!.state, "failed");
  evidence.set("never", "observed");
  again.follow(now + UNCERTAIN_WATCH_MS + 1);
  assert.equal(again.journal.get("never")!.state, "uncertain");
  again.retain(now + UNCERTAIN_WATCH_MS + 1);
  assert.equal(again.journal.get("never"), undefined);
  assert.equal(again.journal.get("parent")!.text, null);
  assert.equal(again.journal.get("pull")!.text, "synthetic");
  assert.equal(again.journal.get("pull")!.state, "retrievable");
  assert.equal(sends, 0);
});

test("pending limits are bounded, including when an adapter's live check fails", (t) => {
  const { start, put } = fixture(t);
  const adapter: Delivery = {
    availability: () => ({ ok: true, needsWake: false }),
    dispatch: () => assert.fail("Unexpected dispatch"),
    observe: () => "pending",
    pendingTimeoutMs: 2 * DAY,
    pendingActive: () => {
      throw new Error("No current evidence");
    },
  };
  const m = start(adapter);
  put(m, "old", 1);
  assert.equal(m.follow(DAY), 0);
  assert.equal(m.follow(DAY + 1), 1);
  assert.equal(m.journal.get("old")!.state, "uncertain");
  adapter.pendingTimeoutMs = Infinity;
  put(m, "invalid", DAY);
  assert.equal(m.follow(DAY + HOUR), 1);
  assert.equal(m.journal.get("invalid")!.state, "uncertain");
});

test("Codex receipt alone times out, an active long turn can still take its queued message, and purge never resends", (t) => {
  const { db, dir, start, put } = fixture(t);
  const file = join(dir, "synthetic.jsonl");
  writeFileSync(file, "{}\n");
  db.prepare("INSERT INTO sessions (key, agent, session_id, file, updated_at) VALUES (?, 'codex', ?, ?, 1)").run(`codex:${thread}`, thread, file);
  let active = true;
  const delivery = codexDelivery(db, {
    threadOpen: () => true,
    turnOpen: () => active,
    enqueue: () => assert.fail("Never enqueue while following"),
  });
  const m = start(delivery);
  put(m, "m-1", 1);
  put(m, "m-2", 1);
  assert.equal(m.follow(3 * DAY), 0);
  assert.equal(m.journal.get("m-1")!.state, "queued");
  active = false;
  const recovered = start(delivery);
  assert.equal(recovered.follow(3 * DAY + 1), 2);
  assert.equal(recovered.journal.get("m-1")!.state, "uncertain");
  recovered.purge(3 * DAY + 2);
  writeFileSync(file, '{"item":{"type":"UserMessage","client_id":"m-1","content":[]}}\n');
  const again = start(delivery);
  assert.equal(again.follow(3 * DAY + 3), 1);
  assert.equal(again.journal.get("m-1")!.state, "observed");
  assert.equal(again.journal.get("m-1")!.text, null);
  assert.equal(again.journal.get("m-2")!.state, "uncertain");
});

test("an earlier partial check-in cannot consume another submission's grace interval", (t) => {
  const { dir, start, put } = fixture(t);
  const channel = new ClaudeChannel(dir);
  const m = start(channelDelivery(channel, "Claude Code"));
  const check = join(dir, "sessions", thread + ".json");
  mkdirSync(join(dir, "sessions"));
  writeFileSync(check, "{");
  assert.equal(channel.submitting(thread, "first", DAY), true);
  const now = DAY + 2 * HOUR;
  put(m, "second", DAY);
  const folder = join(dir, "prompts", thread);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, "second.json");
  writeFileSync(file, JSON.stringify({ id: "second", takenAt: DAY, expiresAt: DAY + HOUR }));
  writeFileSync(check, '{"at":');
  m.follow(now);
  channel.tidy(now);
  assert.equal(m.journal.get("second")!.state, "queued");
  assert.ok(existsSync(file));
  assert.equal(channel.submitting(thread, "first", now), false);
  assert.equal(channel.submitting(thread, "second", now + CHECK_IN_LIFETIME_MS), false);
});

for (const race of ["after the pass began", "while the check-in is being written"])
  test(`a long submission survives a check-in ${race}, but a broken writer cannot keep it alive`, (t) => {
    const { dir, start, put } = fixture(t);
    const channel = new ClaudeChannel(dir);
    const m = start(channelDelivery(channel, "Claude Code"));
    const folder = join(dir, "prompts", thread);
    const check = join(dir, "sessions", thread + ".json");
    const file = join(folder, "live.json");
    mkdirSync(folder, { recursive: true });
    mkdirSync(join(dir, "sessions"));
    put(m, "live", 1000);
    writeFileSync(file, JSON.stringify({ id: "live", takenAt: 1500, expiresAt: PROMPT_LIFETIME_MS + 1000 }));
    const now = 2 * DAY;
    writeFileSync(check, race.startsWith("after") ? JSON.stringify({ at: now + 1, pending: ["live"] }) : '{"at":');
    m.follow(now);
    channel.tidy(now);
    assert.equal(m.journal.get("live")!.state, "queued");
    assert.ok(existsSync(file));
    writeFileSync(check, JSON.stringify({ at: now + 5, pending: ["live"] }));
    assert.equal(channel.submitting(thread, "live", now + 6), true);
    assert.equal(channel.submitting(thread, "other", now + 6), false);
    writeFileSync(check, "{");
    channel.tidy(now + 9);
    assert.ok(existsSync(file));
    const expired = now + CHECK_IN_LIFETIME_MS + 10;
    m.follow(expired);
    channel.tidy(expired);
    assert.equal(m.journal.get("live")!.state, "uncertain");
    assert.ok(!existsSync(file));
  });

test("channel startup before or after claim preserves an exact live submission, expires orphaned claims and honors late evidence", (t) => {
  const { dir, start, put } = fixture(t);
  const channel = new ClaudeChannel(dir);
  const delivery = channelDelivery(channel, "Claude Code");
  const m = start(delivery);
  const prompts = join(dir, "prompts", thread);
  mkdirSync(prompts, { recursive: true });
  mkdirSync(join(dir, "sessions"));
  const file = (id: string) => join(prompts, id + ".json");
  const write = (id: string, more: object) => writeFileSync(file(id), JSON.stringify({ id, at: 1000, ...more }));
  const expiresAt = 1000 + PROMPT_LIFETIME_MS;
  put(m, "pre", 1000, "accepted");
  write("pre", { text: "synthetic", expiresAt });
  assert.equal(start(delivery).follow(2000), 1);
  assert.equal(m.journal.get("pre")!.state, "queued");
  write("pre", { takenAt: 2500, expiresAt });
  put(m, "legacy", 1000);
  write("legacy", { takenAt: 2500 });
  put(m, "new", 1000);
  write("new", { takenAt: 2500, expiresAt });
  const liveAt = 31 * DAY;
  writeFileSync(join(dir, "sessions", thread + ".json"), JSON.stringify({ at: liveAt, pending: ["pre"] }));
  const recovered = start(delivery);
  recovered.follow(liveAt);
  assert.equal(recovered.journal.get("pre")!.state, "queued");
  assert.equal(recovered.journal.get("legacy")!.state, "uncertain");
  assert.equal(recovered.journal.get("new")!.state, "uncertain");
  assert.deepEqual(recovered.retain(liveAt), { cleared: 2, removed: 0 });
  channel.tidy(liveAt);
  assert.ok(existsSync(file("pre")));
  assert.ok(!existsSync(file("legacy")));
  assert.ok(!existsSync(file("new")));
  const gone = liveAt + CHECK_IN_LIFETIME_MS + 1;
  channel.tidy(gone);
  assert.ok(!existsSync(file("pre")));
  write("legacy", { refused: "busy" });
  write("new", { startedAt: gone });
  recovered.follow(gone);
  assert.equal(recovered.journal.get("pre")!.state, "uncertain");
  assert.equal(recovered.journal.get("legacy")!.state, "failed");
  assert.equal(recovered.journal.get("new")!.state, "observed");
  assert.equal(recovered.journal.get("new")!.text, null);
});
