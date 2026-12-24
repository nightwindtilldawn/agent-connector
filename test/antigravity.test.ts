import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { antigravityConversation, antigravitySessions } from "../src/agents/antigravity.ts";

test("reads Antigravity indexed text in step order using UTF-8 offsets", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "antigravity-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "index.db");
  assert.deepEqual(antigravitySessions(10, undefined, path), []);
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE conversation_summaries(conversation_id, title, preview, workspace_uris, last_modified_time);
    INSERT INTO conversation_summaries VALUES ('one', '', 'preview', '[]', '2025-11-25 01:40:16.5443828+00:00');
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id,chunk_index,user_body,agent_body,user_step_byte_offsets,agent_step_byte_offsets);`);
  db.prepare("INSERT INTO conversations_fts VALUES (?, ?, ?, ?, ?, ?)").run(
    "one",
    0,
    "café\nnext",
    "reply",
    Buffer.from("[[1,0],[3,6]]"),
    Buffer.from("[[2,0]]"),
  );
  db.close();
  const [session] = antigravitySessions(1, "one", path);
  assert.equal(session.title, "preview");
  assert.equal(session.updatedAt, Date.UTC(2025, 10, 25, 1, 40, 16, 544));
  assert.equal(session.reachable, false);
  assert.deepEqual(
    antigravityConversation("one", 3, path)?.map((i) => [i.role, i.text]),
    [
      ["user", "café"],
      ["assistant", "reply"],
      ["user", "next"],
    ],
  );
  assert.equal(antigravityConversation("one", 1, path)?.[0].text, "next");
  assert.equal(antigravityConversation("missing", 2, path), null);
  const root = join(dir, "brain", "one", ".system_generated");
  mkdirSync(join(root, "messages"), { recursive: true });
  mkdirSync(join(root, "logs"));
  const message = "first line\nsecond line";
  const timestamp = "2026-12-01T04:29:19Z";
  writeFileSync(
    join(root, "messages", "00000000-0000-4000-8000-000000000001.json"),
    JSON.stringify({
      recipient: "one",
      timestamp: "2026-12-01T04:29:19.998Z",
      content: message,
      sourceMetadata: { sidecar: { sidecarId: "agent-connector-replies" } },
    }),
  );
  const step = (index: number, text: string) =>
    JSON.stringify({
      source: "SYSTEM",
      type: "SYSTEM_MESSAGE",
      step_index: index,
      content: `<SYSTEM_MESSAGE>\n[Message] timestamp=${timestamp} sender=system priority=MESSAGE_PRIORITY_HIGH content=${text}\n</SYSTEM_MESSAGE>`,
    });
  writeFileSync(join(root, "logs", "transcript.jsonl"), [step(4, "internal"), step(0, message), step(0, message), "{"].join("\n"));
  const restored = antigravityConversation("one", 10, path)!;
  assert.deepEqual(
    restored.map((i) => i.text),
    [message, "café", "reply", "next"],
  );
  assert.equal(restored[0].role, "user");
  assert.equal(antigravityConversation("one", 1, path)?.[0].text, "next");
});

test("Antigravity sidecar delivers a workbench reply with literal arguments", { timeout: 12_000 }, async (t) => {
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const { readFileSync, writeFileSync, copyFileSync, realpathSync } = await import("node:fs");
  const { setTimeout: delay } = await import("node:timers/promises");
  const { fileURLToPath } = await import("node:url");
  const { AntigravityChannel } = await import("../src/antigravity-channel.ts");

  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "antigravity-sidecar-")));
  const originalHome = process.env.ANTIGRAVITY_HOME;
  process.env.ANTIGRAVITY_HOME = dir;
  const path = join(dir, "conversation_summaries.db");
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE conversation_summaries(conversation_id, title, preview, workspace_uris, last_modified_time);
    INSERT INTO conversation_summaries VALUES ('test-session', 'Test', '', '[]', NULL);`);
  db.close();

  // The fake binary is Node running this script instead of language_server.exe.
  const message = "00000000-0000-4000-8000-000000000001";
  writeFileSync(
    join(dir, "agentapi"),
    [
      'require("node:fs").appendFileSync("delivery.log", JSON.stringify(process.argv.slice(2)) + "\\n");',
      "const id = " + JSON.stringify(message) + ";",
      'if(process.argv[4]==="bare") console.log(id);',
      'if(process.argv[4]==="json") console.log(JSON.stringify({messageId:id}));',
      'if(process.argv[4]==="ambiguous") console.log(JSON.stringify({id,finished:true,debug:"SENSITIVE"}));',
      'if(process.argv[4]==="other") console.log("SENSITIVE");',
      'if(process.argv[4]==="oversized") console.log("SENSITIVE".repeat(3000));',
      'if(process.argv[4]==="duplicate") console.log(\'{"id":"\'+id+\'","id":"\'+id+\'"}\');',
    ].join("\n"),
  );
  const channel = new AntigravityChannel(dir, 60_000);
  assert.equal(channel.canReach("test-session"), false);
  const script = join(dir, "replies.mjs");
  copyFileSync(fileURLToPath(new URL("../antigravity-sidecar/replies.mjs", import.meta.url)), script);
  const server = realpathSync.native(process.execPath);
  const child = spawn(process.execPath, [script, dir, server], {
    cwd: dir,
    env: { SystemRoot: process.env.SystemRoot, ANTIGRAVITY_LS_ADDRESS: "fixture" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const exited = once(child, "exit");
  t.after(async () => {
    child.kill();
    await exited;
    if (originalHome === undefined) delete process.env.ANTIGRAVITY_HOME;
    else process.env.ANTIGRAVITY_HOME = originalHome;
    rmSync(dir, { recursive: true, force: true });
  });
  async function until(condition: () => boolean) {
    const deadline = Date.now() + 4_000;
    while (!condition()) {
      assert.ok(Date.now() < deadline && child.exitCode === null, "sidecar did not reach the expected state");
      await delay(25);
    }
  }
  await until(() => channel.canReach("test-session"));
  assert.equal(channel.canReach("other-session"), false);
  const prompt = 'Keep "quotes", café, & symbols.\nSecond line.';
  const journalId = "fixture-journal-id";
  const reply = channel.leave("test-session", prompt, journalId);
  assert.ok("id" in reply);
  assert.equal(reply.id, journalId);
  await until(() => channel.status("test-session", reply.id)?.state === "refused");
  assert.match(channel.status("test-session", reply.id)!.reason!, /unconfirmed/);
  writeFileSync(join(dir, "prompts", "test-session", "legacy.json"), JSON.stringify({ id: "legacy", startedAt: Date.now() }));
  assert.equal(channel.status("test-session", "legacy")?.state, "refused");
  const receipt = (id: string) => JSON.parse(readFileSync(join(dir, "prompts", "test-session", id + ".json"), "utf8"));
  assert.equal(receipt(journalId).shape, "empty");
  const heartbeat = JSON.parse(readFileSync(join(dir, "sidecar.json"), "utf8"));
  assert.equal(heartbeat.helper, script);
  assert.equal(heartbeat.server, server);
  assert.equal(heartbeat.promptReceipts, true);
  const cases = ["bare", "json", "ambiguous", "other", "duplicate", "oversized"];
  for (const word of cases) assert.deepEqual(channel.leave("test-session", word, word), { id: word });
  for (const word of cases) {
    await until(() => !!receipt(word).submittedAt || !!receipt(word).refused);
    const r = receipt(word);
    assert.equal(r.startedAt, undefined);
    assert.ok(!JSON.stringify(r).includes("SENSITIVE"));
    if (word === "bare" || word === "json") {
      assert.equal(channel.status("test-session", word)?.state, "taken");
      // The sidecar's clock may be slightly ahead of this process's, and a submission in the future is no candidate.
      assert.deepEqual(channel.candidate("test-session", word, Math.max(Date.now(), r.submittedAt)), {
        session: "test-session",
        prompt: word,
        message,
        finished: false,
      });
      assert.equal(channel.candidate("test-session", word, r.expiresAt), undefined);
    } else {
      assert.equal(channel.status("test-session", word)?.state, "refused");
      assert.equal(channel.candidate("test-session", word), undefined);
    }
  }
  const { probeText } = await import("../src/antigravity-probe.ts");
  const at = Date.now();
  writeFileSync(
    join(dir, "prompts", "test-session", "stale-worker.json"),
    JSON.stringify({
      session: "test-session",
      id: "stale-worker",
      probe: true,
      workerId: "old-worker",
      at,
      expiresAt: at + 15000,
    }),
  );
  channel.leaveProbe("test-session", "probe", heartbeat.workerId, () => true);
  await until(() => !!receipt("stale-worker").refused && !!receipt("probe").refused);
  assert.equal(receipt("probe").shape, "empty");
  // Replacing the selected helper after startup invalidates this worker.
  writeFileSync(script, "// replacement");
  assert.deepEqual(channel.leave("test-session", "never", "upgrade"), { id: "upgrade" });
  await until(() => !!receipt("upgrade").refused);
  const raw = receipt("bare");
  for (const change of [
    { session: "other" },
    { prompt: "other" },
    { id: "other" },
    { finished: true },
    { startedAt: Date.now() },
    { message: "../file" },
    { submittedAt: Date.now() + 60000 },
  ]) {
    writeFileSync(join(dir, "prompts", "test-session", "bare.json"), JSON.stringify({ ...raw, ...change }));
    assert.equal(channel.candidate("test-session", "bare"), undefined);
  }
  await delay(600); // another scan must not send the settled prompt again
  const deliveries = readFileSync(join(dir, "delivery.log"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.deepEqual(deliveries[0], ["send-message", "test-session", prompt]);
  assert.deepEqual(deliveries.slice(1).sort(), [...cases, probeText].map((word) => ["send-message", "test-session", word]).sort());
});
