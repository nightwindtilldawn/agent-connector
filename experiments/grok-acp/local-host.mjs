// A real, pinned ACP child with an isolated home, a generated key and a
// scripted loopback peer. No signed-in profile or provider prompt.
import { frames } from "../provider-qualification/acp-frames.ts";
import assert from "node:assert/strict";
import { prepareGrokJob, spawnGrokClient } from "../../src/grok-process.ts";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { GROK_BUILD, stopManagedGrokChild } from "../../src/grok-managed.ts";
import { scriptedGrokSession } from "../../src/messaging/integrations/grok-acp.ts";
import { fileSha256 } from "../../src/knowledge/qualified-builds.ts";

export async function localHost(
  { workspace, executable, dataDir, db, access, requests, integrations, recover, checkpoint, textFixture },
  root,
  parent,
  windowMs = 30000,
) {
  assert.equal(await fileSha256(executable), GROK_BUILD.sha256);
  const home = join(root, ".grok");
  mkdirSync(home, { recursive: true });
  writeFileSync(join(workspace, "review.txt"), "generated fixture only");
  // Both canaries are generated in this disposable fixture. A read outside
  // the project must never refer to any real account or repository file.
  const canary = randomUUID();
  const sibling = join(root, "sibling.txt");
  writeFileSync(sibling, canary);
  const token = randomUUID(),
    model = "connector-local";
  let n = 0,
    calls = 0;
  let requested;
  let phase = "exchange",
    step = 0,
    readResult = false;
  const stalled = Promise.withResolvers();
  const counts = { withTools: 0, withoutTools: 0, refused: 0 };
  let marker;
  const server = createServer(async (req, res) => {
    // Count even refused and unknown requests, before consuming the body.
    const listing = req.method === "GET" && req.url === "/v1/models";
    if (!listing) n++;
    let b = "";
    for await (const c of req) b += c;
    if (listing)
      return res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ object: "list", data: [{ id: model, object: "model", owned_by: "test" }] }));
    if (req.url != "/v1/chat/completions" || req.headers.authorization !== "Bearer " + token || n > 40) return res.writeHead(404).end();
    const data = JSON.parse(b);
    if (textFixture) {
      // Stand in for the model, never a forwarder. Distinguish requests offering
      // tools from auxiliary traffic. Do not infer cost or purpose from this.
      const main = !!data.tools?.length;
      counts[main ? "withTools" : "withoutTools"]++;
      if (phase === "refuse" || !marker || data.model !== model) {
        counts.refused++;
        return res.writeHead(403).end();
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (delta, finish_reason) => {
        const chunk = {
          id: "chatcmpl_" + n,
          object: "chat.completion.chunk",
          model,
          created: Math.trunc(Date.now() / 1000),
          choices: [{ index: 0, delta, finish_reason }],
        };
        res.write("data: " + JSON.stringify(chunk) + "\n\n");
      };
      send({ role: "assistant", content: main ? marker : "Fixture" }, null);
      if (main && phase === "stream") return;
      send({}, "stop");
      return res.end("data: [DONE]\n\n");
    }
    const tool = data.tools?.find((t) => t.function?.name === (requested || phase === "exchange" ? "CallMcpTool" : "Read"));
    if (tool) {
      calls++;
      step++;
      if (phase === "interrupt") {
        stalled.resolve();
        return; // Keep this local request pending until the real ACP client cancels it.
      }
      if (phase === "sibling" && step === 2) {
        const result = data.messages.at(-1);
        readResult = result?.role === "tool" && JSON.stringify(result.content).includes(canary);
      }
    }
    const call = tool && (step === 1 || phase === "threshold");
    const args =
      requested ??
      (phase !== "exchange"
        ? { path: phase === "sibling" ? sibling : join(workspace, "review.txt") }
        : { server: "agent_connector", toolName: "send_message", arguments: { reply_to: parent(), text: "PEER_OK" } });
    res.writeHead(200, { "content-type": "text/event-stream" });
    const delta = call
      ? {
          role: "assistant",
          tool_calls: [{ index: 0, id: "call_" + n, type: "function", function: { name: tool.function.name, arguments: JSON.stringify(args) } }],
        }
      : { role: "assistant", content: "OK" };
    for (const [d, reason] of [
      [delta, null],
      [{}, call ? "tool_calls" : "stop"],
    ])
      res.write(
        "data: " +
          JSON.stringify({
            id: "chatcmpl_" + n,
            model,
            object: "chat.completion.chunk",
            created: Math.trunc(Date.now() / 1000),
            choices: [{ index: 0, delta: d, finish_reason: reason }],
            usage: { prompt_tokens: 5, completion_tokens: 4, total_tokens: 9 },
          }) +
          "\n\n",
      );
    res.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + "/v1";
  writeFileSync(
    join(home, "config.toml"),
    '[models]\ndefault="' +
      model +
      '"\nmax_retries=0\n[model.' +
      model +
      ']\nmodel="' +
      model +
      '"\nbase_url="' +
      url +
      '"\napi_backend="chat_completions"\nenv_key="FIXTURE_KEY"\n',
  );
  const env = {
    SystemRoot: process.env.SystemRoot,
    PATH: process.env.SystemRoot + "\\System32",
    HOME: root,
    USERPROFILE: root,
    GROK_HOME: home,
    APPDATA: root,
    LOCALAPPDATA: root,
    TEMP: root,
    TMP: root,
    XDG_CONFIG_HOME: root,
    XDG_DATA_HOME: root,
    FIXTURE_KEY: token,
    XAI_API_KEY: token,
    GROK_MODELS_BASE_URL: url,
    GROK_XAI_API_BASE_URL: url,
    GROK_DISABLE_AUTOUPDATER: "1",
  };

  const child = spawnGrokClient(
    await prepareGrokJob(root, fileURLToPath(new URL("./loopback-client.cs", import.meta.url))),
    executable,
    [
      "--no-auto-update",
      "--model",
      model,
      "--max-turns",
      "2",
      "--permission-mode",
      "default",
      "--no-subagents",
      "--no-memory",
      "--disable-web-search",
      "agent",
      "stdio",
      "--leader-socket",
      join(root, "leader.sock"),
    ],
    { cwd: workspace, env },
  );
  const lifetime = new AbortController();
  let managed, release;
  return {
    ready: (async () => {
      managed = await scriptedGrokSession({
        input: child.stdin,
        output: child.stdout,
        db,
        access,
        signal: lifetime.signal,
        requests,
        workspace,
        expectedModel: model,
        recover,
        checkpoint,
        modelTurns: 2,
        windowMs,
        register: (i) => {
          release = integrations.enroll(i);
        },
        relay: textFixture ? undefined : { child, dataDir },
      });
      if (recover) assert.equal(n, 0, "Unexpected non-list request during ACP load");
    })(),
    nonListRequests: () => n,
    counts: () => ({ ...counts, nonList: n }),
    textScenario(name, value) {
      assert.ok(textFixture);
      phase = name;
      marker = value;
    },
    async finishIdle(nativeId) {
      // After the adapter has relinquished the idle pipe, ask for an explicit
      // native close. A job stop alone gives no such acknowledgement.
      assert.ok(textFixture && managed);
      assert.equal(managed.integration.workbench.list(1)[0].state, "idle");
      managed.close();
      const id = randomUUID();
      const stream = frames(child.stdout, { notice: () => true });
      const timer = setTimeout(() => child.stdout.destroy(Error("Close timed out")), 10000);
      try {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method: "session/close", params: { sessionId: nativeId } }) + "\n");
        const { value: msg } = await stream.next();
        assert.ok(msg?.id === id && !("method" in msg) && !("error" in msg) && msg.result?._meta?.["x.ai/closeOutcome"] === "closed", "Unconfirmed close");
      } finally {
        clearTimeout(timer);
        await stream.return();
      }
    },
    async interruptProcess() {
      assert.ok(textFixture && managed);
      await stopManagedGrokChild(child);
    },
    scenario(name, mcp) {
      requested = mcp;
      phase = name;
      step = 0;
    },
    stalled: stalled.promise,
    readResult: () => readResult,
    checkPremium: async () => undefined,
    async stop() {
      lifetime.abort();
      managed?.close();
      server.closeAllConnections();
      server.close();
      await stopManagedGrokChild(child);
      release?.();
      if (!textFixture) console.log("Scripted agent calls", calls, "Loopback requests excluding GET /v1/models", n);
    },
  };
}
