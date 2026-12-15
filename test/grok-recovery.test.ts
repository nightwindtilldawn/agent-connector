import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { HOSTED_BLOCK } from "../src/grok-managed.ts";
import { GrokRecovery, sameGrokConversation } from "../src/grok-recovery.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { managedGrokSession } from "../src/messaging/integrations/grok-acp.ts";
import { SessionLauncher } from "../src/session-launcher.ts";

function setup(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-recover-")));
  const workspace = join(root, "workspace");
  mkdirSync(workspace);
  const db = openDb(":memory:");
  const access = new AgentAccess(db);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const saved = { workspace, family: randomUUID(), nativeId: randomUUID() };
  const restart = (build = "pinned") => new GrokRecovery(root, build, access);
  restart().save(saved);
  return { root, workspace, db, access, saved, restart };
}

test("Grok recovery is explicit, survives engine shutdown and a failed load, and ends on owner close", async (t) => {
  const { workspace, saved, restart } = setup(t);
  let fail = true;
  const build = () => {
    const store = restart();
    return new SessionLauncher(
      { id: "grok-acp", name: "Grok", help: "" },
      (path, _limits, token) => {
        assert.deepEqual(store.load(path, token!), saved);
        return {
          ready: fail ? Promise.reject(Error("load refused")) : Promise.resolve(store.save(saved)),
          key: () => "new-key",
          ended: () => false,
          release: () => {},
          stop: async () => {},
        };
      },
      undefined,
      store,
    );
  };
  const launcher = build();
  assert.equal(launcher.view().recovery, undefined);
  const candidate = launcher.view(true).recovery!;
  assert.deepEqual(Object.keys(candidate).sort(), ["token", "workspace"]);
  assert.equal(candidate.workspace, workspace);
  await assert.rejects(launcher.recover("stale"), /no longer/);
  await assert.rejects(launcher.recover(candidate.token), /load refused/);
  assert.deepEqual(launcher.view(true).recovery, candidate);
  fail = false;
  assert.equal(await launcher.recover(candidate.token), "new-key");
  assert.equal(launcher.view(true).recovery, undefined);
  await assert.rejects(launcher.recover(candidate.token), /no longer/);
  await launcher.shutdown();
  const next = build();
  await assert.rejects(next.recover(candidate.token), /no longer/);
  await next.recover(next.view(true).recovery!.token);
  await next.close();
  assert.equal(build().view(true).recovery, undefined);
});

test("Grok recovery checks directory identity, build, revocations across launches and malformed records", (t) => {
  const { root, workspace, saved, restart, access } = setup(t);
  const store = restart();
  const token = store.candidate()!.token;
  assert.equal(restart("different").candidate(), undefined);
  const id = randomUUID() + "_" + saved.family;
  assert.ok(sameGrokConversation("grok-acp:" + id, "grok-acp:" + randomUUID() + "_" + saved.family));
  assert.ok(!sameGrokConversation("grok-acp:" + id, "grok:" + saved.family));
  assert.ok(!sameGrokConversation("grok-acp:" + id, "grok-acp:" + randomUUID()));
  for (const subject of [
    { kind: "session", agent: "grok-acp", sessionId: id },
    { kind: "integration", integration: "grok-acp" },
  ] as const) {
    access.revoke(subject);
    assert.throws(() => store.load(workspace, token), /revoked/);
    assert.throws(() => store.save(saved), /revoked/);
    access.restore(subject);
  }
  assert.deepEqual(store.load(workspace, token), saved);
  renameSync(workspace, join(root, "old"));
  mkdirSync(workspace);
  assert.throws(() => store.load(workspace, token), /changed/);
  writeFileSync(join(root, "grok-recovery.json"), "{");
  assert.equal(restart().candidate(), undefined);
});

test("ACP load confirms native identity, workspace, replay and model before exposing inert text and a fresh route", async (t) => {
  const { workspace, root, db, saved } = setup(t);
  for (const variant of ["unsupported", "wrong-id", "wrong-workspace", "partial", "wrong-model", "valid"]) {
    const input = new PassThrough();
    const output = new PassThrough();
    const methods: string[] = [];
    const send = (msg: object) => output.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
    let wrote = false;
    input.on("data", (chunk) => {
      const { id, method, params } = JSON.parse(chunk.toString());
      methods.push(method);
      if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: variant !== "unsupported" } } });
      assert.equal(method, "session/load");
      assert.equal(params.sessionId, saved.nativeId);
      const update = (sessionId: string, text: string) =>
        send({ method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      update("another", "wrong");
      update(saved.nativeId, "answer");
      send({
        id,
        result: {
          models: { currentModelId: variant === "wrong-model" ? "other" : "test" },
          _meta: {
            sessionId: variant === "wrong-id" ? randomUUID() : saved.nativeId,
            "x.ai/sessionDetail": { sessionId: saved.nativeId, cwd: variant === "wrong-workspace" ? root : workspace, currentModelId: "test" },
            "x.ai/resumeQuality": { replay_disposition: variant === "partial" ? "partial" : "full" },
          },
        },
      });
    });
    const load = managedGrokSession({
      input,
      output,
      workspace,
      db,
      recover: saved,
      checkpoint: (v) => {
        assert.deepEqual(v, saved);
        wrote = true;
      },
      expectedModel: "test",
      beforeTurn: async () => HOSTED_BLOCK,
    });
    if (variant !== "valid") {
      await assert.rejects(load);
      assert.equal(wrote, false);
    } else {
      const { integration, close } = await load;
      t.after(close);
      assert.ok(wrote);
      const [s] = await integration.sessions!.list!();
      assert.notEqual(s.sessionId, saved.family);
      assert.deepEqual(
        integration.workbench!.conversation!(s.sessionId, 100)?.map((i) => i.text),
        ["answer"],
      );
      assert.deepEqual(await integration.replies!.send(s.sessionId, "blocked"), { error: HOSTED_BLOCK });
      assert.equal((await integration.sessions!.eligibility(saved.family)).ok, false);
    }
    assert.deepEqual(methods, variant === "unsupported" ? ["initialize"] : ["initialize", "session/load"]);
  }
});
