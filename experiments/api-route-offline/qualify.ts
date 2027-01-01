// Explicit Windows operator run. No external provider transport is installed.
import assert from "node:assert/strict";
import { setTimeout as wait } from "node:timers/promises";
import type { ClaudeView } from "../../src/api-routes/workbench.ts";
import { host } from "./host.ts";

const demo = await host();
try {
  console.log("Verified Claude Agent SDK client", demo.fileVersion);
  const endpoint = demo.base + "/api/v1/workbench/claude-agent";
  const headers = { authorization: "Bearer " + demo.bearer, origin: demo.base, "content-type": "application/json" };
  async function call(command?: object, expected = 200): Promise<ClaudeView> {
    const response = await fetch(endpoint, { headers, method: command ? "POST" : "GET", body: JSON.stringify(command) });
    assert.equal(response.status, expected);
    return response.json();
  }
  async function until(condition: (v: ClaudeView) => boolean) {
    const end = Date.now() + 90000;
    for (;;) {
      const state = await call();
      if (state.status === "cancelled" && !condition(state)) throw Error(JSON.stringify(state));
      assert.notEqual(state.status, "failed", JSON.stringify(state));
      if (condition(state)) return state;
      assert.ok(Date.now() < end, JSON.stringify(state));
      await wait(100);
    }
  }
  let state = await call();
  const { code } = await (await fetch(demo.base + "/api/v1/workbench/pair-codes", { method: "POST", headers })).json();
  const bind = "a".repeat(64);
  const paired = await fetch(demo.base + "/api/v1/workbench/pair", {
    method: "POST",
    headers: { origin: demo.base, "content-type": "application/json" },
    body: JSON.stringify({ bind, code }),
  });
  assert.equal(paired.status, 200);
  const browser = { origin: demo.base, cookie: paired.headers.get("set-cookie")!.split(";")[0], "x-workbench-bind": bind };
  assert.deepEqual(await (await fetch(endpoint, { headers: browser })).json(), { available: false });
  assert.equal(
    (await fetch(endpoint, { method: "POST", headers: browser, body: JSON.stringify({ action: "send", sample: "hello", revision: state.revision }) })).status,
    403,
  );
  assert.equal(state.status, "idle");
  const act = async (body: object) => (state = await call({ ...body, revision: state.revision }));
  await act({ action: "pause" });
  await call({ action: "send", sample: "hello", revision: state.revision }, 409);
  await act({ action: "resume" });
  await act({ action: "disable" });
  await call({ action: "send", sample: "hello", revision: state.revision }, 409);
  await act({ action: "enable" });
  assert.equal(demo.requests(), 0);
  for (const allow of [true, false]) {
    const revision = state.revision;
    await act({ action: "send", sample: "tool" });
    await call({ action: "send", sample: "tool", revision }, 409);
    state = await until((s) => s.status === "approval");
    assert.equal(state.reservedCents, 10);
    const choice = { action: "decide", allow, id: state.approval!.id, revision: state.revision };
    await act(choice);
    await call(choice, 409);
    state = await until((s) => s.status === "completed" && s.reportedCents === s.requests * 2);
    assert.equal(state.turns.at(-1)?.text, allow ? "Preview approved." : "Preview declined.");
    assert.equal(state.estimatedMicros, state.requests * 19995);
    assert.equal(state.reservedCents, 0);
    assert.equal(state.resumable, true);
    console.log(state.turns.at(-1)?.text, state.requests, "metered requests,", state.reportedCents, "synthetic cents reported");
  }
  await act({ action: "send", sample: "followup" });
  state = await until((s) => s.status === "completed" && s.reportedCents === 10);
  assert.equal(state.turns.at(-1)?.text, "I resumed our offline conversation.");
  assert.equal(state.turns.length, 3);
  console.log("Resumed conversation and matched the aggregate report.");
  await act({ action: "send", sample: "slow" });
  state = await until((s) => s.status === "running" && !!s.turns.at(-1)?.text);
  console.log("Partial stream", state.turns.at(-1)?.text);
  await act({ action: "cancel" });
  state = await until((s) => s.status === "cancelled");
  assert.ok(state.blocked);
  assert.equal(state.reservedCents, 10);
  assert.equal(state.requests, 6);
  assert.equal(demo.requests(), 6);
  await call({ action: "send", sample: "hello", revision: state.revision }, 409);
  console.log("Cancelled. Missing final usage held the reservation and blocked further spending.");
} finally {
  await demo.close();
}

for (const control of ["expiry", "refusal"] as const) {
  const isolated = await host(control);
  try {
    const endpoint = isolated.base + "/api/v1/workbench/claude-agent";
    const headers = { authorization: "Bearer " + isolated.bearer, origin: isolated.base, "content-type": "application/json" };
    async function view(): Promise<ClaudeView> {
      return (await fetch(endpoint, { headers })).json();
    }
    const action = (body: object) => fetch(endpoint, { method: "POST", headers, body: JSON.stringify(body) });
    const start = await view();
    assert.equal((await action({ action: "send", sample: "tool", revision: start.revision })).status, 200);
    const end = Date.now() + 60000;
    let approval: ClaudeView["approval"];
    let state = await view();
    while (["running", "approval"].includes(state.status)) {
      assert.ok(Date.now() < end);
      approval ??= state.approval;
      await wait(80);
      state = await view();
    }
    assert.ok(state.blocked);
    if (control === "expiry") {
      assert.ok(approval);
      assert.equal(isolated.requests(), 1);
      assert.equal((await action({ action: "decide", allow: true, id: approval.id, revision: state.revision })).status, 409);
      console.log("Tool approval expired. No follow-up was sent.");
    } else {
      assert.equal(isolated.requests(), 0);
      assert.equal(state.requests, 0);
      console.log("Gateway refused the request at the prompt threshold.");
    }
  } finally {
    await isolated.close();
  }
}
