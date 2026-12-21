// Explicit offline experiment. No relay, account, live engine, user prompt or forwarding.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { openDb } from "../../src/db.ts";
import { Integrations } from "../../src/messaging/integration.ts";
import { localHost } from "./local-host.mjs";

const [, , executable, scenario, ...extra] = process.argv;
assert.ok(process.platform === "win32" && executable && isAbsolute(executable) && !extra.length);
assert.ok(["create", "close", "cancel", "stop", "crash", "crash-idle", "refuse", "message"].includes(scenario));
const base = realpathSync(tmpdir());
const root = mkdtempSync(join(base, "ac-profile-"));
const workspace = join(root, "workspace");
const db = openDb(":memory:");
const integrations = new Integrations({ ownerOf: () => undefined });
let host, bookmark, previous;
const expected = [];
const history = (agent, id) => agent.workbench.conversation(id, 100).map(({ role, text }) => [role, text]);

async function start(recover) {
  host = await localHost(
    {
      workspace,
      executable,
      db,
      integrations,
      recover,
      expectedReplay: recover ? expected : undefined,
      textFixture: true,
      checkpoint(value) {
        if (recover) assert.deepEqual(value, recover);
        bookmark = value;
      },
    },
    root,
  );
  await host.ready;
  const agent = integrations.get("grok-acp");
  assert.equal(agent.tools, undefined);
  const [{ sessionId: id }] = await agent.sessions.list();
  assert.ok(bookmark);
  assert.equal(host.nonListRequests(), 0);
  if (previous) {
    assert.notEqual(previous, id);
    assert.equal(agent.delivery.availability(previous).ok, false);
  }
  previous = id;
  return { agent, id };
}

async function until(predicate) {
  const end = Date.now() + 12000;
  while (!predicate() && Date.now() < end) await wait(10);
  assert.ok(predicate(), "Expected state did not arrive");
}

try {
  mkdirSync(workspace);
  const { agent, id } = await start();
  const state = () => agent.workbench.list(1)[0].state;
  const send = async (phase) => {
    const user = randomUUID(),
      assistant = randomUUID();
    host.textScenario(phase, assistant);
    assert.ok("id" in (await agent.replies.send(id, user)));
    if (phase === "refuse") {
      await until(() => state() === "closed");
      assert.ok(host.counts().withTools > 0 && host.counts().refused > 0);
      assert.equal(agent.delivery.availability(id).ok, false);
      return;
    }
    await until(() => history(agent, id).at(-1)?.[1] === assistant);
    expected.push(["user", user], ["assistant", assistant]);
    if (phase === "stream") assert.equal(state(), "running");
    else await until(() => state() === "idle");
    assert.deepEqual(history(agent, id), expected);
  };
  if (scenario === "create") {
    assert.equal(state(), "idle");
    assert.deepEqual(history(agent, id), []);
  } else if (scenario === "refuse") {
    await send("refuse");
  } else if (scenario === "message") {
    await send("complete");
    assert.equal(agent.interrupt.availability(id).ok, false);
  } else {
    await send("complete");
    await send(["close", "crash-idle"].includes(scenario) ? "complete" : "stream");
    if (scenario === "cancel" || scenario === "stop") {
      const stop = await agent.interrupt.request(id);
      assert.ok("id" in stop);
      await until(() => state() === "idle");
      assert.equal(agent.interrupt.status(id, stop.id)?.state, "stopped");
      console.log("Stopped while streaming, returned to idle");
      await send("complete");
    }
    if (scenario.startsWith("crash")) {
      await host.interruptProcess();
      await until(() => state() === "closed");
      console.log(scenario === "crash" ? "Job terminated during second response" : "Job terminated immediately after idle");
    } else if (scenario !== "stop") {
      await host.finishIdle(bookmark.nativeId);
      console.log("Explicit idle close acknowledged");
    }
  }
  console.log(scenario, host.counts());
  await host.stop();
  host = undefined;
  if (["close", "cancel", "crash", "crash-idle"].includes(scenario)) {
    const restored = await start(bookmark);
    const actual = history(restored.agent, restored.id);
    console.log(
      "Replayed marker positions",
      actual.map(([role, text]) => expected.findIndex(([r, t]) => role === r && text === t)),
    );
    assert.ok(
      actual.length === expected.length && actual.every(([role, text], i) => expected[i][0] === role && expected[i][1] === text),
      "Ordered replay differs from displayed markers",
    );
    assert.equal(host.nonListRequests(), 0);
    console.log("Exact displayed text on fresh load. This does not establish final outcomes.");
  }
} finally {
  await host?.stop();
  db.close();
  assert.ok(realpathSync(root) === root && dirname(root) === base);
  rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
