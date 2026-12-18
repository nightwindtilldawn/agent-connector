// A real, pinned ACP child with an isolated home, a generated key and a
// scripted loopback peer. No signed-in profile or provider prompt.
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

export async function localHost({ workspace, executable, dataDir, db, access, requests, integrations, recover, checkpoint }, root, parent, windowMs = 30000) {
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
        relay: { child, dataDir },
      });
      if (recover) assert.equal(n, 0, "Unexpected non-list request during ACP load");
    })(),
    nonListRequests: () => n,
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
      console.log("Scripted agent calls", calls, "Loopback requests excluding GET /v1/models", n);
    },
  };
}
