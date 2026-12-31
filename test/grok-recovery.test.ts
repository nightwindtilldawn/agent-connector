import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { HOSTED_BLOCK, startManagedGrok } from "../src/grok-managed.ts";
import { GrokRecovery, sameGrokConversation } from "../src/grok-recovery.ts";
import { AgentAccess } from "../src/messaging/access.ts";
import { supervisedGrokSession, scriptedGrokSession } from "../src/messaging/integrations/grok-acp.ts";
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
  await assert.rejects(launcher.open(workspace), /discard/);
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
  for (const variant of ["unsupported", "wrong-id", "wrong-workspace", "partial", "absent-quality", "wrong-model", "missing-marker", "valid"]) {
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
      const update = (sessionId: string, text: string, messageId?: string) =>
        send({ method: "session/update", params: { sessionId, update: { messageId, sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
      update("another", "wrong");
      update(saved.nativeId, "ans", "a");
      update(saved.nativeId, "wer", "a");
      update(saved.nativeId, "next", "b");
      update(saved.nativeId, "", "c");
      update(saved.nativeId, "after empty", "c");
      send({
        method: "session/update",
        params: { sessionId: saved.nativeId, update: { messageId: "d", sessionUpdate: "agent_message_chunk", content: { type: "image" } } },
      });
      update(saved.nativeId, "after image", "d");
      update(saved.nativeId, "unknown");
      update(saved.nativeId, "separate");
      send({
        id,
        result: {
          models: { currentModelId: variant === "wrong-model" ? "other" : "test" },
          _meta: {
            sessionId: variant === "wrong-id" ? randomUUID() : saved.nativeId,
            "x.ai/sessionDetail": { sessionId: saved.nativeId, cwd: variant === "wrong-workspace" ? root : workspace, currentModelId: "test" },
            "x.ai/resumeQuality": variant === "absent-quality" ? undefined : { replay_disposition: variant === "partial" ? "partial" : "full" },
          },
        },
      });
    });
    const load = scriptedGrokSession({
      input,
      output,
      workspace,
      db,
      recover: saved,
      expectedReplay: variant === "missing-marker" ? [["user", "missing"]] : undefined,
      checkpoint: (v) => {
        assert.deepEqual(v, saved);
        wrote = true;
      },
      expectedModel: "test",
      beforeTurn: async () => HOSTED_BLOCK,
    });
    if (variant !== "valid") {
      if (variant === "missing-marker") await assert.rejects(load, /Incomplete history/);
      else await assert.rejects(load);
      assert.equal(wrote, false);
    } else {
      const { integration, close } = await load;
      t.after(close);
      assert.ok(wrote);
      assert.match(integration.workbench!.list!(1)[0].title ?? "", /approximate/);
      assert.equal(integration.workbench!.list!(1)[0].replay, "incomplete");
      const [s] = await integration.sessions!.list!();
      assert.notEqual(s.sessionId, saved.family);
      assert.deepEqual(
        integration.workbench!.conversation!(s.sessionId, 100)?.map((i) => i.text),
        ["answer", "next", "after empty", "after image", "unknown", "separate"],
      );
      assert.deepEqual(await integration.replies!.send(s.sessionId, "blocked"), { error: HOSTED_BLOCK });
      assert.equal((await integration.sessions!.eligibility(saved.family)).ok, false);
    }
    assert.deepEqual(methods, variant === "unsupported" ? ["initialize"] : ["initialize", "session/load"]);
  }
});

test("hosted launcher refuses a bookmark before any profile or child access", (t) => {
  const { saved } = setup(t);
  assert.throws(() => startManagedGrok({ recover: saved } as unknown as Parameters<typeof startManagedGrok>[0]), { message: HOSTED_BLOCK });
});

function pendingRecovery(t: TestContext, beforeTurn?: () => Promise<undefined>) {
  const { db, workspace, access, saved, restart } = setup(t);
  const input = new PassThrough(),
    output = new PassThrough();
  const lifetime = new AbortController();
  const store = restart();
  let disconnects = 0,
    writes = 0;
  const methods: string[] = [];
  const loading = Promise.withResolvers<number>();
  const send = (id: number, result: object) => output.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\n");
  input.on("data", (chunk) => {
    const { id, method } = JSON.parse(chunk.toString());
    methods.push(method);
    if (method === "initialize") send(id, { protocolVersion: 1, agentCapabilities: { loadSession: true } });
    if (method === "session/load") loading.resolve(id);
  });
  const respond = async () =>
    send(await loading.promise, {
      _meta: {
        sessionId: saved.nativeId,
        "x.ai/sessionDetail": { sessionId: saved.nativeId, cwd: workspace },
        "x.ai/resumeQuality": { replay_disposition: "full" },
      },
    });
  const start = () =>
    scriptedGrokSession({
      input,
      output,
      db,
      access,
      workspace,
      signal: lifetime.signal,
      recover: store.load(workspace, store.candidate()!.token),
      beforeTurn,
      checkpoint(value) {
        writes++;
        store.save(value);
      },
      disconnected() {
        disconnects++;
      },
    });
  const previous = { kind: "session", agent: "grok-acp", sessionId: randomUUID() + "_" + saved.family } as const;
  t.after(() => lifetime.abort());
  return {
    store,
    restart,
    access,
    db,
    previous,
    methods,
    start,
    lifetime,
    loading: loading.promise,
    respond,
    writes: () => writes,
    disconnects: () => disconnects,
  };
}

test("owner close aborts pending ACP load and a late success cannot recreate the bookmark", async (t) => {
  const f = pendingRecovery(t);
  const launcher = new SessionLauncher(
    { id: "grok-acp", name: "Local", help: "" },
    () => ({
      ready: f.start(),
      stop: async () => f.lifetime.abort(),
      release() {},
      ended: () => f.lifetime.signal.aborted,
      key: () => undefined,
    }),
    undefined,
    f.store,
  );
  const failed = assert.rejects(launcher.recover(f.store.candidate()!.token), /pipe closed/);
  await f.loading;
  await launcher.close();
  assert.equal(f.disconnects(), 1);
  assert.equal(f.restart().candidate(), undefined);
  await f.respond();
  await failed;
  assert.equal(f.writes(), 0);
  assert.equal(f.restart().candidate(), undefined);
});

test("revoking a previous route during load prevents enrollment and saving", async (t) => {
  const f = pendingRecovery(t);
  const failed = assert.rejects(f.start(), /pipe closed/);
  await f.loading;
  f.access.revoke(f.previous);
  await failed;
  await f.respond();
  assert.equal(f.disconnects(), 1);
  assert.equal(f.writes(), 0);
});

for (const phase of ["idle", "active", "preflight", "external writer", "integration"]) {
  test("related revocation ends a recovered Grok session during " + phase, async (t) => {
    const started = Promise.withResolvers<void>(),
      gate = Promise.withResolvers<undefined>();
    let checks = 0;
    const f = pendingRecovery(t, async () => {
      if (++checks > 1 && phase === "preflight") {
        started.resolve();
        return gate.promise;
      }
      return undefined;
    });
    const pending = f.start();
    await f.respond();
    const { integration } = await pending;
    const [session] = await integration.sessions!.list!();
    const id = session.sessionId;
    const send = () => integration.replies!.send(id, "local");
    f.access.revoke({ ...f.previous, sessionId: randomUUID() });
    f.db.exec("BEGIN");
    f.access.revoke(f.previous);
    f.db.exec("ROLLBACK");
    await Promise.resolve();
    assert.equal(f.disconnects(), 0);
    assert.equal(await integration.delivery!.turnActive!(f.previous.sessionId), false);
    assert.equal((await integration.delivery!.dispatch(f.previous.sessionId, { id: "old", text: "foreign" }, { mayWake: false })).state, "refused");
    assert.ok(integration.delivery!.availability(id).ok);
    if (phase === "active") assert.ok("id" in (await send()));
    const sending = phase === "preflight" ? send() : undefined;
    if (sending) await started.promise;
    const access = phase === "external writer" ? new AgentAccess(f.db) : f.access;
    const subject = phase === "integration" ? ({ kind: "integration", integration: "grok-acp" } as const) : f.previous;
    access.revoke(subject);
    await Promise.resolve();
    if (phase !== "external writer") assert.equal(f.disconnects(), 1);
    assert.ok("error" in (await send()));
    gate.resolve(undefined);
    if (sending) assert.ok("error" in (await sending));
    assert.equal(f.disconnects(), 1);
    assert.equal((await integration.sessions!.eligibility(id)).ok, false);
    access.restore(subject);
    assert.ok("error" in (await send()));
    assert.equal(f.methods.filter((m) => m === "session/prompt").length, phase === "active" ? 1 : 0);
  });
}

test("saved desktop chats never start fresh or prompt on a missing, changed or refused listing or replay", async (t) => {
  const { workspace, root, db, saved } = setup(t);
  const sessionId = saved.nativeId;
  for (const variant of [
    "unsupported",
    "absent",
    "wrong-folder",
    "ambiguous",
    "later-duplicate",
    "cycle",
    "second-page",
    "busy",
    "revoked",
    "wrong-id",
    "wrong-model",
    "partial",
    "lost-text",
    "foreign",
    "valid",
  ]) {
    const input = new PassThrough(),
      output = new PassThrough();
    const sent: string[] = [];
    let current = true;
    const respond = (data: object) => output.write(JSON.stringify({ jsonrpc: "2.0", ...data }) + "\n");
    input.on("data", (chunk) => {
      const { method, id, params } = JSON.parse(chunk.toString());
      sent.push(method);
      if (method === "initialize")
        return respond({
          id,
          result: { protocolVersion: 1, authMethods: [{ id: "cached_token" }], agentCapabilities: { loadSession: variant !== "unsupported" } },
        });
      if (method === "authenticate") return respond({ id, result: {} });
      if (method === "session/list") {
        if (variant === "revoked") current = false;
        if (variant === "cycle" || (!params.cursor && variant === "later-duplicate"))
          return respond({ id, result: { sessions: [{ sessionId, cwd: workspace }], nextCursor: "page2" } });
        if (!params.cursor && variant === "second-page") return respond({ id, result: { sessions: [], nextCursor: "page2" } });
        const row = { sessionId, cwd: variant === "wrong-folder" ? root : workspace, busy: variant === "busy" };
        return respond({ id, result: { sessions: variant === "absent" ? [] : variant === "ambiguous" ? [row, row] : [row] } });
      }
      assert.equal(method, "session/load");
      assert.equal(params.sessionId, sessionId);
      assert.deepEqual(params.mcpServers, []);
      const detail = { sessionId, cwd: workspace, currentModelId: variant === "wrong-model" ? "another" : "test" };
      respond({
        method: "session/update",
        params: {
          sessionId: variant === "foreign" ? randomUUID() : sessionId,
          update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: variant === "lost-text" ? "other" : "original" } },
        },
      });
      respond({
        id,
        result: {
          _meta: {
            sessionId: variant === "wrong-id" ? randomUUID() : sessionId,
            "x.ai/sessionDetail": detail,
            "x.ai/resumeQuality": { replay_disposition: variant === "partial" ? "partial" : "full" },
          },
        },
      });
    });
    const load = supervisedGrokSession({
      workspace,
      input,
      output,
      db,
      conversation: "owner",
      externalId: sessionId,
      recheckReplay: () => true,
      expectedReplay: [["user", "original"]],
      expectedModel: "test",
      signal: new AbortController().signal,
      disconnected: () => {},
      supervised: () => current,
    });
    if (variant === "valid" || variant === "second-page") {
      const result = await load;
      assert.equal(result.integration.workbench!.list!(1)[0].replay, "unverified");
      result.close();
    } else await assert.rejects(load, Error, variant);
    assert.equal(sent.includes("session/new") || sent.includes("session/prompt"), false);
    if (["unsupported", "absent", "wrong-folder", "ambiguous", "busy", "revoked", "later-duplicate", "cycle"].includes(variant))
      assert.ok(!sent.includes("session/load"));
  }
});
