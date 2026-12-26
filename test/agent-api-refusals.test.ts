// What a relay's bind or tool call is refused with before it is resolved to a session, and in which order: each
// check decides which answer a caller gets, so none may move past another.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentTools } from "../src/messaging/agent-tools.ts";
import { handleAgentApi } from "../src/messaging/agent-api.ts";
import { type AgentIntegration, Integrations } from "../src/messaging/integration.ts";

const BIND = "/api/v1/agent/bind";
const CALL = "/api/v1/agent/tools/known";
const identity = { grantContextKey: () => "context" } as unknown as AgentIntegration["identity"];

function setup() {
  const steps: string[] = [];
  const integrations = new Integrations();
  integrations.register({ id: "alpha", identity });
  integrations.register({ id: "mute" });
  const find = integrations.get.bind(integrations);
  integrations.get = (id) => {
    steps.push(`look up ${id}`);
    return find(id);
  };
  const tools = new AgentTools().register({
    name: "known",
    description: "",
    inputSchema: { type: "object" },
    requiredTrust: "routing",
    run: async () => assert.fail("a refused call never reaches its tool"),
  });
  const ask = async (path: string, body: unknown, key = "key") => {
    steps.length = 0;
    let answer: unknown[] = [];
    const res = { setHeader() {} };
    const deps = {
      integrations,
      memoryIntegration: { id: "private", identity },
      tools,
      agentKey: () => "key",
      readBody: async () => {
        steps.push("read the body");
        return body;
      },
      json: (_res: unknown, status: number, value: unknown) => {
        assert.equal(answer.length, 0, "one answer");
        answer = [status, value];
      },
      bindLimiter: {
        take: () => {
          steps.push("count the bind");
          return { ok: false, retryAfterMs: 1000 };
        },
      },
      grants: {
        pick: () => {
          steps.push("look for a grant");
          return null;
        },
      },
    };
    assert.equal(await handleAgentApi({ headers: { "x-agent-key": key }, socket: {} } as any, res as any, path, "POST", deps as any), true);
    return { answer, steps: [...steps] };
  };
  return { ask };
}

test("a bind or a tool call that names no usable caller is refused by the first check that fails", async () => {
  const { ask } = setup();
  const noIntegration = [400, { error: "Name the integration." }];
  const noRelay = [400, { error: "Name the relay." }];
  const read = ["read the body"];
  for (const path of [BIND, CALL]) {
    assert.deepEqual(await ask(path, { integration: "alpha", relayId: "r" }, "wrong"), { answer: [403, { error: "missing or wrong agent key" }], steps: [] });
    for (const body of [null, "text", {}, { relayId: "r" }, { integration: 7, relayId: "r" }, { integration: "not valid!" }, { integration: "" }])
      assert.deepEqual(await ask(path, body), { answer: noIntegration, steps: read }, `${path} ${JSON.stringify(body)}`);
    for (const relayId of [undefined, null, 7, "", "has space", "x".repeat(65)])
      for (const integration of ["alpha", "mute", "nobody"])
        assert.deepEqual(await ask(path, { integration, relayId }), { answer: noRelay, steps: read }, `${path} ${integration} ${relayId}`);
    for (const integration of ["mute", "nobody"])
      assert.deepEqual(await ask(path, { integration, relayId: "r" }), {
        answer: [400, { error: `No integration ${integration} takes agent calls.` }],
        steps: [...read, `look up ${integration}`],
      });
  }
});

test("a caller that is named goes on to the next check, the private memory transport too", async () => {
  const { ask } = setup();
  for (const [integration, looked] of [
    ["alpha", ["look up alpha"]],
    ["private", []],
  ] as const) {
    const body = { integration, relayId: "x".repeat(64) };
    const bind = await ask(BIND, body);
    assert.equal(bind.answer[0], 429);
    assert.deepEqual(bind.steps, ["read the body", ...looked, "count the bind"]);
    const call = await ask(CALL, body);
    assert.deepEqual(call.answer, [401, { error: "bind", reason: "No live grant for this session: bind again." }]);
    assert.deepEqual(call.steps, ["read the body", ...looked, "look for a grant"]);
  }
});

test("a tool that doesn't exist is refused before the body is read", async () => {
  const { ask } = setup();
  assert.deepEqual(await ask("/api/v1/agent/tools/other", {}), { answer: [404, { error: "No tool other." }], steps: [] });
});
