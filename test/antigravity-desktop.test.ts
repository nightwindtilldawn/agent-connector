import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DesktopPeer } from "../src/antigravity-replies.ts";
import { test, type TestContext } from "node:test";
import { clientAdapters } from "../src/agents/client-adapters.ts";
import { Billing } from "../src/billing.ts";
import { inspectClient } from "../src/client-compatibility.ts";
import { ClaudeChannel } from "../src/claude-channel.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { antigravityIntegration, scriptedDesktop } from "../src/messaging/integrations/antigravity.ts";
import { sample } from "./fixtures/sample-client.ts";

const desktop = "antigravity-desktop";
const owner = { kind: "user" } as const;
const delegated = { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };

test("Desktop passive diagnostics follow image replacement without qualifying execution, ACP or billing", async (t) => {
  const f = sample(t);
  const adapter = { ...clientAdapters.find((a) => a.channel === desktop)!, locate: async () => f.machine.file };
  f.machine.file = "C:\\mock\\language_server.exe";
  const inspect = (digest?: string) => inspectClient(f.db, adapter, f.signal.signal, digest, f.checks);
  await assert.rejects(inspect(), /Unverified/);
  f.machine.publisher = "Google LLC";
  const first = await inspect();
  assert.equal(first.stageIntegrity, true);
  assert.equal(first.isolatedVersion, null);
  await assert.rejects(inspect(first.sha256), /authorization/);
  f.machine.id = "replacement";
  f.machine.sha = "d".repeat(64);
  const second = await inspect();
  assert.notEqual(second.identity, first.identity);
  assert.equal(f.counts.stage, 2);
  assert.equal(f.counts.runs, 0);
  assert.equal(f.registry.list({ kind: "account" }).length, 0);
  const operations = f.registry.list({ kind: "route-capability" }).map((q) => f.registry.history(q)[0].source.id);
  assert.deepEqual(new Set(operations), new Set(["isolated/image-x64/1", "isolated/stage-integrity/1"]));
  f.machine.current = false;
  await assert.rejects(inspect());
});

function fixture(t: TestContext) {
  const { db } = sample(t);
  const policy = new Billing(db);
  const sent: string[] = [];
  const scope = { current: (id: string): boolean => id === "one" };
  const dir = mkdtempSync(join(tmpdir(), "desktop-owner-"));
  const index = join(dir, "conversation_summaries.db");
  const history = new DatabaseSync(index);
  t.after(() => {
    history.close();
    rmSync(dir, { recursive: true, force: true });
  });
  history.exec(
    "CREATE TABLE conversation_summaries(conversation_id, title, preview, workspace_uris, last_modified_time); INSERT INTO conversation_summaries VALUES ('one','Example','','[]',NULL),('two','Other','','[]',NULL); CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id,chunk_index,user_body,agent_body,user_step_byte_offsets,agent_step_byte_offsets);",
  );
  const root = (session: string) => join(dir, "brain", session, ".system_generated");
  for (const id of ["one", "two"]) {
    mkdirSync(join(root(id), "messages"), { recursive: true });
    mkdirSync(join(root(id), "logs"));
    writeFileSync(join(root(id), "logs", "transcript.jsonl"), "");
  }
  const now = { ms: 0 };
  const ack = { session: "one", prompt: "", message: randomUUID() as string, finished: false };
  const peer: DesktopPeer = {
    index,
    authorized: (id) => scope.current(id),
    turnActive: () => false,
    submit(_id, prompt, text) {
      sent.push(text);
      ack.prompt = prompt;
    },
    receipt: () => ack,
  };
  function evidence({
    session = "one",
    message = ack.message,
    step = 1,
    text = "hello",
    timestamp = new Date().toISOString(),
    log = true,
    file = true,
    recipient = "",
  } = {}) {
    if (file)
      writeFileSync(
        join(root(session), "messages", message + ".json"),
        JSON.stringify({
          recipient: recipient || session,
          content: text,
          timestamp,
          sourceMetadata: { sidecar: { sidecarId: "agent-connector-replies" } },
        }),
      );
    if (log)
      appendFileSync(
        join(root(session), "logs", "transcript.jsonl"),
        JSON.stringify({
          source: "SYSTEM",
          type: "SYSTEM_MESSAGE",
          step_index: step,
          content: "<SYSTEM_MESSAGE>\n[Message] timestamp=" + timestamp + " sender=system priority=HIGH content=" + text + "\n</SYSTEM_MESSAGE>",
        }) + "\n",
      );
  }
  const integration = scriptedDesktop(db, peer, () => now.ms);
  const acp = { id: "antigravity-acp", billing: { provider: "antigravity", providerManaged: true, ownerLaunch: true } } as const;
  const integrations = new Integrations({ billing: policy }).register(integration).register(acp);
  const all = integrations.all();
  const change = (provider: string, enabled: boolean) =>
    assert.equal(
      policy.change(
        owner,
        {
          revision: policy.view(all).revision,
          provider,
          rule: enabled ? delegated : null,
          ...(enabled && { acceptProviderBilling: true }),
        },
        all,
      ),
      undefined,
    );
  const route = integrations.get("antigravity")!;
  const send = (id = "one") => route.replies!.send(id, "hello");
  return { db, policy, route, acp, integrations, scope, change, send, sent, peer, dir, history, evidence, ack, now };
}

test("Desktop is owner reply only and the ordinary engine has no opt-in", async (t) => {
  const f = fixture(t);
  f.change(desktop, true);
  const ordinary = f.policy.guard(antigravityIntegration(new ClaudeChannel("unused")));
  for (const i of [ordinary, f.route]) {
    assert.ok(i.replies);
    for (const key of ["identity", "sessions", "delivery", "tools", "interrupt", "projectTrust"] as const) assert.equal(i[key], undefined);
    assert.equal(i.workbench?.nativeStart, undefined);
  }
  assert.equal(ordinary.billing?.providerManaged, undefined);
  assert.ok("error" in (await ordinary.replies!.send("one", "hello")));
  assert.equal(f.route.workbench?.desktopOnly, true);
  assert.ok(f.policy.admitQueue(desktop, "delivery", f.route.billing!));
  assert.ok(f.policy.admitQueue(desktop, "question", f.route.billing!));
  assert.ok("error" in (await f.send("other")));
  assert.equal(f.sent.length, 0);
});

test("Desktop and ACP require independent overrides, fresh authorization and an unchanged revision", async (t) => {
  const f = fixture(t);
  const acpReady = () => f.policy.providerReady("antigravity", f.acp.billing);
  for (const mode of ["strict", "monitored", "subscription"]) {
    const all = f.integrations.all();
    assert.equal(
      f.policy.change(
        owner,
        {
          revision: f.policy.view(all).revision,
          provider: null,
          rule: { mode, monthlyCents: 100, taskCents: 60, stopPercent: 80, sources: ["credits"] },
          ...(mode === "monitored" && { acceptOvershoot: true }),
        },
        all,
      ),
      undefined,
    );
    assert.ok("error" in (await f.send()));
  }
  f.change("antigravity", true);
  assert.ok(acpReady());
  assert.ok("error" in (await f.send()));
  f.change("antigravity", false);
  f.change(desktop, true);
  assert.equal(acpReady(), false);
  assert.ok("id" in (await f.send()));
  f.evidence();
  f.ack.finished = true;
  assert.equal(f.route.replies!.status("one", f.ack.prompt)?.state, "started");
  f.scope.current = () => false;
  assert.ok("error" in (await f.send()));
  f.scope.current = () => {
    f.change(desktop, false);
    f.change(desktop, true);
    return true;
  };
  assert.ok("error" in (await f.send()));
  assert.deepEqual(f.sent, ["hello"]);
});

test("Desktop waits for a fresh step, matching receipt and terminal idle before another reply", async (t) => {
  const f = fixture(t);
  f.change(desktop, true);
  const replies = f.route.replies!;
  for (const text of ["", " /clear", "a\0b", "x".repeat(8001)]) assert.ok("error" in (await replies.send("one", text)));
  for (const state of [true, "unknown"] as const) {
    f.peer.turnActive = () => state;
    assert.ok("error" in (await f.send()));
  }
  f.peer.turnActive = () => false;
  const sent = await f.send();
  assert.ok("id" in sent);
  const status = () => replies.status("one", sent.id)!.state;
  assert.equal(replies.status("two", sent.id), undefined);
  assert.equal(status(), "taken");
  assert.ok("error" in (await f.send()));
  f.evidence();
  assert.equal(status(), "started");
  assert.ok("error" in (await f.send()));
  f.peer.turnActive = () => true;
  f.ack.finished = true;
  assert.ok("error" in (await f.send()));
  f.peer.turnActive = () => false;
  assert.ok("id" in (await f.send()));
  assert.equal(status(), "started");
  assert.deepEqual(f.sent, ["hello", "hello"]);
});

for (const failure of [
  "heartbeat",
  "no log",
  "no file",
  "wrong session",
  "recipient",
  "prompt",
  "message",
  "text",
  "old",
  "old log",
  "preexisting",
  "duplicate text",
  "duplicate step",
  "submission threw",
]) {
  test("Desktop never confirms or replays uncertain delivery: " + failure, async (t) => {
    const f = fixture(t);
    f.change(desktop, true);
    if (failure === "preexisting") f.evidence();
    if (failure === "old log") f.evidence({ file: false });
    if (failure === "submission threw")
      f.peer.submit = (_id, prompt, text) => {
        f.sent.push(text);
        f.ack.prompt = prompt;
        throw Error("ambiguous");
      };
    const sent = await f.send();
    assert.ok("id" in sent);
    const replies = f.route.replies!;
    const status = () => replies.status("one", sent.id)!;
    const timestamp = new Date().toISOString();
    switch (failure) {
      case "wrong session":
        f.evidence({ session: "two" });
        break;
      case "recipient":
        f.evidence({ recipient: "two" });
        break;
      case "prompt":
        f.evidence();
        f.ack.prompt = randomUUID();
        break;
      case "message":
        f.evidence();
        f.ack.message = randomUUID();
        break;
      case "text":
        f.evidence({ text: "other" });
        break;
      case "old":
        f.evidence({ timestamp: "2024-01-01T00:00:00Z" });
        break;
      case "old log":
        f.evidence({ log: false });
        break;
      case "preexisting":
        f.evidence({ step: 2 });
        break;
      case "no log":
        f.evidence({ log: false });
        break;
      case "no file":
        f.evidence({ file: false });
        break;
      case "duplicate text":
        f.evidence({ timestamp });
        f.evidence({ timestamp, message: randomUUID(), log: false });
        break;
      case "duplicate step":
        f.evidence({ timestamp });
        f.evidence({ timestamp, file: false, step: 2 });
        break;
    }
    f.ack.finished = true;
    assert.equal(status().state, "taken");
    f.now.ms = 15000;
    assert.equal(status().state, "refused");
    assert.match(status().reason!, /unconfirmed/);
    f.evidence({ step: 3 });
    assert.equal(status().state, "refused");
    assert.ok("error" in (await f.send()));
    f.now.ms += 600000;
    replies.tidy!();
    assert.equal(replies.status("one", sent.id), undefined);
    assert.ok("error" in (await f.send()));
    assert.deepEqual(f.sent, ["hello"]);
  });
}
