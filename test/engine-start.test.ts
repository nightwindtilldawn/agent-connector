// Who owns server.json, and what a second engine does: the file rules on
// their own, then real engines started against a temporary data folder (and
// empty agent folders, so no real log, plugin or plan limit is touched).
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import * as gate from "../src/deployment/gate.ts";
import { publishServerFile, readServerFile, removeServerFile, runningEngine, serverFilePath } from "../src/server-file.ts";
import { engineEnvironment } from "./fixtures/engine-environment.ts";
import { appBearer } from "../app/engine.mjs";
import { freePort } from "./workbench-client.ts";

const root = mkdtempSync(join(tmpdir(), "agent-connector-start-"));
const children = new Set<ChildProcess>();
after(() => {
  for (const c of children) c.kill();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("server.json is removed only by the process that wrote it", () => {
  const dir = join(root, "rules");
  publishServerFile(dir, { port: 1, hookKey: "t", pid: 111, instance: "i" });
  assert.deepEqual(readServerFile(dir), { port: 1, hookKey: "t", pid: 111, instance: "i" });
  assert.equal(removeServerFile(dir, 222), false); // someone else's
  assert.ok(existsSync(serverFilePath(dir)));
  publishServerFile(dir, { port: 2, hookKey: "u", pid: 222, instance: "i" }); // a newer engine took over
  assert.equal(removeServerFile(dir, 111), false);
  assert.equal(readServerFile(dir)?.pid, 222);
  assert.equal(removeServerFile(dir, 222), true);
  assert.ok(!existsSync(serverFilePath(dir)));
  assert.equal(removeServerFile(dir, 222), false); // nothing left
  assert.ok(!existsSync(`${serverFilePath(dir)}.111.tmp`));
  assert.ok(!existsSync(`${serverFilePath(dir)}.222.tmp`));
  writeFileSync(serverFilePath(dir), "{half");
  assert.equal(readServerFile(dir), null);
  for (const bad of [
    { port: "1", hookKey: "t", pid: 1, instance: "i" },
    { port: 1, hookKey: 1, pid: 1, instance: "i" },
    { port: 1, hookKey: "t", instance: "i" },
    { port: 1, hookKey: "t", pid: 1 },
    null,
    [],
  ]) {
    writeFileSync(serverFilePath(dir), JSON.stringify(bad));
    assert.equal(readServerFile(dir), null);
  }
});

test("a file naming a process that ended is no running engine", () => {
  const dir = join(root, "stale-rule");
  publishServerFile(dir, { port: 1, hookKey: "t", pid: 2 ** 22 + 7, instance: "i" }); // no such process
  assert.equal(runningEngine(dir), null);
  publishServerFile(dir, { port: 1, hookKey: "t", pid: process.pid, instance: "i" }); // this process: not some other engine
  assert.equal(runningEngine(dir), null);
  publishServerFile(dir, { port: 1, hookKey: "t", pid: process.ppid, instance: "i" }); // alive, and not this process
  assert.equal(runningEngine(dir)?.pid, process.ppid);
});

const homes = join(root, "homes");
const isolated = engineEnvironment(homes);

function engine(dataDir: string, port: number, script = join("src", "main.ts"), extra: Record<string, string> = {}) {
  const child = spawn(process.execPath, [resolve(import.meta.dirname, "..", script)], {
    env: {
      ...isolated,
      AGENT_CONNECTOR_DATA: dataDir,
      AGENT_CONNECTOR_PORT: String(port),
      CHILD_DATA: dataDir,
      CHILD_PORT: String(port),
      ...extra,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.add(child);
  let output = "";
  child.stdout!.on("data", (c) => (output += c));
  child.stderr!.on("data", (c) => (output += c));
  const exited = new Promise<number | null>((r) =>
    child.on("exit", (code) => {
      children.delete(child);
      r(code);
    }),
  );
  return { child, exited, output: () => output };
}

async function until(what: string, ok: () => boolean, ms = 15_000) {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("while a deployment isn't finished no engine starts, and it says how to settle it", async () => {
  const dataDir = join(root, "gate");
  mkdirSync(dataDir);
  await gate.close(dataDir, "dp-1 isn't finished. Settle it first:\nnode run.ts recover");
  const port = await freePort();
  const kept = engine(dataDir, port);
  assert.equal(await kept.exited, 1);
  assert.match(kept.output(), /not started on this data folder: dp-1 isn't finished\. Settle it first:\s+node run\.ts recover/);
  assert.ok(!existsSync(join(dataDir, "ledger.db")), "the ledger wasn't touched");
  gate.open(dataDir);
  const next = engine(dataDir, port);
  await until("the engine to listen", () => readServerFile(dataDir)?.pid === next.child.pid);
  next.child.kill();
  await next.exited;
});

test("a second engine leaves the running one's server.json alone and reads nothing", async () => {
  const dataDir = join(root, "twice");
  const port = await freePort();
  const first = engine(dataDir, port);
  await until("the first engine to listen", () => readServerFile(dataDir)?.pid === first.child.pid);
  const published = readFileSync(serverFilePath(dataDir), "utf8");

  const second = engine(dataDir, port);
  assert.equal(await second.exited, 1);
  assert.ok(existsSync(serverFilePath(dataDir)), "the second engine removed the running engine's server.json");
  assert.equal(readFileSync(serverFilePath(dataDir), "utf8"), published);
  assert.equal(readServerFile(dataDir)?.port, port);
  assert.ok(readServerFile(dataDir)!.hookKey.length > 0);
  assert.doesNotMatch(second.output(), /\[engine\] \d+ new files/); // stopped before reading any log
  assert.match(second.output(), new RegExp(`already running \\(pid ${first.child.pid}\\)`));

  // The hook must still find the running engine. A deleted server.json makes it say the engine is stopped.
  const hook = spawn(process.execPath, [resolve(import.meta.dirname, "..", "hooks", "claude-hook.mjs"), "--permission-hook", "claude"], {
    env: { ...isolated, AGENT_CONNECTOR_DATA: dataDir },
  });
  children.add(hook);
  const hookExited = new Promise<number | null>((r) =>
    hook.on("exit", (code) => {
      children.delete(hook);
      r(code);
    }),
  );
  hook.stdin.end("{}");
  const hookCode = await Promise.race([hookExited, new Promise<null>((r) => setTimeout(() => r(null), 8000))]);
  if (hookCode === null) hook.kill();
  assert.equal(hookCode ?? (await hookExited), 0);
  const hookLog = readFileSync(join(dataDir, "hook.log"), "utf8");
  assert.match(hookLog, /no answer \(HTTP 400\)/);
  assert.doesNotMatch(hookLog, /engine not running/);

  first.child.kill();
  await first.exited;
});

test("a stale server.json is replaced by the next engine", async () => {
  const dataDir = join(root, "stale");
  publishServerFile(dataDir, { port: 1, hookKey: "old", pid: 2 ** 22 + 7, instance: "i" });
  const port = await freePort();
  const next = engine(dataDir, port);
  await until("the engine to listen", () => readServerFile(dataDir)?.pid === next.child.pid);
  assert.equal(readServerFile(dataDir)?.port, port);
  next.child.kill();
  await next.exited;
});

test("a port another program holds: the engine says so and writes no server.json", async () => {
  const dataDir = join(root, "taken");
  const holder = createServer();
  await new Promise<void>((r) => holder.listen(0, "127.0.0.1", r));
  const { port } = holder.address() as AddressInfo;
  try {
    const blocked = engine(dataDir, port);
    assert.equal(await blocked.exited, 1);
    assert.match(blocked.output(), /in use by another program/);
    assert.doesNotMatch(blocked.output(), /already running/);
    assert.doesNotMatch(blocked.output(), /\[engine\] \d+ new files/);
    assert.ok(!existsSync(serverFilePath(dataDir)));
    assert.ok(!existsSync(join(dataDir, "deepseek-channel", "app.json"))); // never told the plugin it was watching
    assert.ok(!existsSync(join(dataDir, "quotas.json")));
  } finally {
    await new Promise((r) => holder.close(r));
  }
});

test("a failed start leaves a stale server.json in place, even when its port number matches", async () => {
  const holder = createServer();
  await new Promise<void>((r) => holder.listen(0, "127.0.0.1", r));
  const { port } = holder.address() as AddressInfo;
  const dataDir = join(root, "stale-taken");
  publishServerFile(dataDir, { port, hookKey: "old", pid: 2 ** 22 + 9, instance: "i" }); // dead process, same port number
  const stale = readFileSync(serverFilePath(dataDir), "utf8");
  try {
    const blocked = engine(dataDir, port);
    assert.equal(await blocked.exited, 1);
    assert.match(blocked.output(), /in use by another program/);
    assert.doesNotMatch(blocked.output(), /already running/);
    assert.equal(readFileSync(serverFilePath(dataDir), "utf8"), stale);
    assert.ok(!existsSync(join(dataDir, "deepseek-channel", "app.json")));
  } finally {
    await new Promise((r) => holder.close(r));
  }
});

test("a taken port is another program's when the running engine holds a different port", async () => {
  const dataDir = join(root, "other-port");
  const enginePort = await freePort();
  const running = engine(dataDir, enginePort);
  await until("the engine to listen", () => readServerFile(dataDir)?.pid === running.child.pid);
  const published = readFileSync(serverFilePath(dataDir), "utf8");
  const holder = createServer();
  await new Promise<void>((r) => holder.listen(0, "127.0.0.1", r));
  const { port } = holder.address() as AddressInfo;
  try {
    const blocked = engine(dataDir, port);
    assert.equal(await blocked.exited, 1);
    assert.match(blocked.output(), /in use by another program/);
    assert.doesNotMatch(blocked.output(), /already running/);
    assert.equal(readFileSync(serverFilePath(dataDir), "utf8"), published);
    assert.doesNotMatch(blocked.output(), /\[engine\] \d+ new files/);
  } finally {
    await new Promise((r) => holder.close(r));
    running.child.kill();
    await running.exited;
  }
});

test("an unresponsive live legacy owner keeps its directory across ports", async () => {
  const dataDir = join(root, "legacy-owner");
  mkdirSync(dataDir);
  const ledgerPath = join(dataDir, "ledger.db");
  const seed = new DatabaseSync(ledgerPath);
  seed.exec("CREATE TABLE legacy_record(id INTEGER PRIMARY KEY); PRAGMA user_version=1");
  seed.close();
  const legacy = createServer((socket) => socket.on("error", () => {}));
  await new Promise<void>((r) => legacy.listen(0, "127.0.0.1", r));
  try {
    const published = JSON.stringify({ port: (legacy.address() as AddressInfo).port, pid: process.pid, token: "legacy" });
    writeFileSync(serverFilePath(dataDir), published);
    const challenger = engine(dataDir, await freePort());
    assert.equal(await challenger.exited, 1);
    assert.match(challenger.output(), /names a live process/);
    assert.equal(readFileSync(serverFilePath(dataDir), "utf8"), published);
    const ledger = new DatabaseSync(ledgerPath, { readOnly: true });
    try {
      assert.equal(ledger.prepare("PRAGMA user_version").get()?.user_version, 1);
      assert.deepEqual(
        ledger
          .prepare("SELECT name FROM sqlite_schema")
          .all()
          .map((r) => r.name),
        ["legacy_record"],
      );
    } finally {
      ledger.close();
    }
  } finally {
    await new Promise<void>((resolve) => legacy.close(() => resolve()));
  }
});

test("a clean exit removes server.json only while this engine still owns it", async () => {
  const dataDir = join(root, "handoff");
  const portA = await freePort();
  const portB = await freePort();
  const child = join("test", "engine-start-child.ts");
  const first = engine(dataDir, portA, child, { CHILD_EXIT_FILE: join(dataDir, "exit-a") });
  await until("the first engine to listen", () => readServerFile(dataDir)?.pid === first.child.pid);
  const second = engine(dataDir, portB, child, { CHILD_EXIT_FILE: join(dataDir, "exit-b") });
  await until("the second engine to take the file", () => readServerFile(dataDir)?.pid === second.child.pid);
  const owned = readFileSync(serverFilePath(dataDir), "utf8");

  writeFileSync(join(dataDir, "exit-a"), "");
  assert.equal(await first.exited, 0);
  assert.equal(readFileSync(serverFilePath(dataDir), "utf8"), owned); // the engine that lost the port left the new file

  writeFileSync(join(dataDir, "exit-b"), "");
  assert.equal(await second.exited, 0);
  assert.ok(!existsSync(serverFilePath(dataDir)));
});

test("many servers in one process share one exit hook, and each one's server.json is removed on the way out", async () => {
  const dataDir = join(root, "many");
  const child = engine(dataDir, 0, join("test", "engine-start-many-child.ts"), { AC_TEST_HOMES: root });
  assert.equal(await child.exited, 0, child.output());
  assert.match(child.output(), /^hooks: 1$/m);
  assert.doesNotMatch(child.output(), /MaxListenersExceededWarning/);
  for (let i = 0; i < 12; i++) {
    assert.ok(existsSync(join(dataDir, String(i), "ledger.db")), `server ${i} started`);
    assert.ok(!existsSync(serverFilePath(join(dataDir, String(i)))), `server ${i} left its file`);
  }
});

test("the hook sends only the hook key: an old engine's server.json without one gets no request", async () => {
  const dataDir = join(root, "old-engine");
  mkdirSync(dataDir, { recursive: true });
  const { createServer: createHttp } = await import("node:http");
  const seen: string[] = [];
  const http = createHttp((req, res) => {
    seen.push(Object.keys(req.headers).join(","));
    res.end();
  });
  await new Promise<void>((ok) => http.listen(0, "127.0.0.1", ok));
  const port = (http.address() as AddressInfo).port;
  // What an engine from before Stage 7 milestone 2 published: its old token, no hook key.
  writeFileSync(join(dataDir, "server.json"), JSON.stringify({ port, pid: process.pid, token: "old-token" }));
  const hook = spawn(process.execPath, [resolve(import.meta.dirname, "..", "hooks", "claude-hook.mjs"), "--permission-hook", "claude"], {
    env: { ...isolated, AGENT_CONNECTOR_DATA: dataDir },
  });
  children.add(hook);
  hook.stdin.end("{}");
  const code = await new Promise<number | null>((r) => hook.on("exit", r));
  children.delete(hook);
  await new Promise((ok) => http.close(ok));
  assert.equal(code, 0); // never blocks the agent: it asks in its own terminal
  assert.deepEqual(seen, [], "the hook contacted an engine without a hook key");
  assert.match(readFileSync(join(dataDir, "hook.log"), "utf8"), /no hook key/);
});

test("legacy Grok workspace cannot auto-open or expose a helper alongside Trusted Local and Cursor", { skip: process.platform !== "win32" }, async () => {
  const dataDir = join(root, "retired");
  const port = await freePort();
  const instance = engine(dataDir, port, undefined, {
    AGENT_CONNECTOR_GROK_ACP_WORKSPACE: homes,
    // A source file cannot pass the release pin or launch a client.
    AGENT_CONNECTOR_GROK_ACP_EXE: import.meta.filename,
  });
  try {
    await until("engine startup", () => instance.output().includes("Workbench:"));
    const info = readServerFile(dataDir)!;
    assert.equal(info.pid, instance.child.pid);
    const key = readFileSync(join(dataDir, "workbench-key"), "utf8").trim();
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/workbench/launchers`, {
      headers: { authorization: "Bearer " + appBearer(key, info) },
    });
    assert.equal(response.status, 200);
    const { launchers, releaseLists } = await response.json();
    assert.deepEqual(
      launchers.filter((l: { id: string }) => l.id.startsWith("grok")).map((l: { id: string }) => l.id),
      ["grok-local"],
    );
    assert.ok(releaseLists.some((list: { provider: string }) => list.provider === "Grok Build"));
    assert.doesNotMatch(instance.output(), /managed Grok/i);
  } finally {
    instance.child.kill();
    await instance.exited;
  }
});
