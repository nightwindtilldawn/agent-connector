// The app's side of the engine (app/engine.mjs), against real engines in
// temporary folders with empty agent folders: finding Node, using a running
// engine, starting one, a port another program holds, and stopping, cleanly
// with a hook held open, or by force once the deadline passes.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as httpServer, request } from "node:http";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { answers, appBearer, findNode, readServerFile, readWorkbenchKey, runningEngine, startEngine, startsAgain, stopEngine } from "../app/engine.mjs";
import { DatabaseSync } from "node:sqlite";
import { needsBillingUpgrade, openDb } from "../src/db.ts";
import { MIGRATIONS, SCHEMA_VERSION } from "../src/migrations.ts";
import { CLAUDE_READ_MARKER } from "../src/knowledge/claude-read-deployment.ts";
import { PILOT_AUDIENCE } from "../src/knowledge/claude-read-pilot.ts";
import { WORKBENCH_CLAUDE_READ_PROFILE } from "../src/knowledge/claude-task-launcher.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { ClaudeTaskReads } from "../src/knowledge/task-reads.ts";
import { Projects } from "../src/messaging/projects.ts";
import { engineEnvironment } from "./fixtures/engine-environment.ts";
import { freePort } from "./workbench-client.ts";

const projectDir = resolve(import.meta.dirname, "..");
const root = mkdtempSync(join(tmpdir(), "agent-connector-app-"));
const started: Array<{ child: { kill: () => void } }> = [];
after(() => {
  for (const s of started) s.child.kill();
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
const homes = join(root, "homes");
const isolated = engineEnvironment(homes);

function envFor(dataDir: string, port: number) {
  return {
    ...isolated,
    AGENT_CONNECTOR_DATA: dataDir,
    AGENT_CONNECTOR_PORT: String(port),
  };
}
const node = process.execPath;

test("test engines exclude automatic provider launches and the user's executable search path", () => {
  const env = envFor(join(root, "synthetic"), 1234);
  assert.equal(env.PATH, join(homes, "bin"));
  assert.equal(env.USERPROFILE, homes);
  for (const name of ["AGENT_CONNECTOR_GROK_ACP_EXE", "AGENT_CONNECTOR_GROK_ACP_WORKSPACE", "NODE_OPTIONS", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"])
    assert.equal(Object.hasOwn(env, name), false);
});

test("desktop starts the ordinary engine with a scoped deployment and leaves trust with the owner", { skip: process.platform !== "win32" }, async () => {
  const dataDir = join(root, "pinned-engine"),
    project = join(root, "enrolled-project");
  mkdirSync(project);
  const db = openDb(join(dataDir, "ledger.db"));
  const enrollment = randomUUID();
  try {
    const registered = new Projects(db).register(project);
    assert.ok(registered.ok);
    new KnowledgeEnrollment(db).change({ action: "enroll", id: enrollment, root: registered.root });
    const collection = new ClaudeTaskReads(db).configure(enrollment, { name: "Task evidence", audience: PILOT_AUDIENCE, includeNew: false }, null).collection!
      .id;
    writeFileSync(
      join(dataDir, CLAUDE_READ_MARKER),
      JSON.stringify({
        version: 1,
        profile: WORKBENCH_CLAUDE_READ_PROFILE,
        projectRoot: registered.root,
        enrollment,
        collection,
        collectionName: "Task evidence",
      }),
    );
  } finally {
    db.close();
  }
  const env = {
    ...envFor(dataDir, await freePort()),
    AGENT_CONNECTOR_RELAY_PORT: String(await freePort()),
  };
  const engine = await startEngine({ projectDir, node, env });
  started.push(engine);
  try {
    const origin = "http://127.0.0.1:" + engine.info.port;
    const headers = { authorization: "Bearer " + appBearer(readWorkbenchKey(dataDir)!, engine.info), origin, "content-type": "application/json" };
    const url = origin + "/api/v1/knowledge/claude-task";
    const initial = await fetch(url + "?enrollment=" + enrollment, { headers });
    assert.equal(initial.status, 200);
    const view = await initial.json();
    assert.equal(view.launchProfile, WORKBENCH_CLAUDE_READ_PROFILE);
    assert.equal(view.profile, null);
    assert.deepEqual(view.units, []);
    const change = (action: string, epoch: string | null) =>
      fetch(url, { method: "POST", headers, body: JSON.stringify({ action, launchProfile: WORKBENCH_CLAUDE_READ_PROFILE, epoch }) });
    assert.equal((await change("trust", null)).status, 200);
    const trusted = await (await fetch(url + "?enrollment=" + enrollment, { headers })).json();
    assert.equal(trusted.profile, WORKBENCH_CLAUDE_READ_PROFILE);
    rmSync(join(dataDir, CLAUDE_READ_MARKER));
    assert.equal((await change("trust", trusted.epoch)).status, 409);
    assert.equal((await change("withdraw-trust", trusted.epoch)).status, 200);
  } finally {
    assert.equal(await stopEngine({ child: engine.child, dataDir, exit: engine.exit }), "clean");
  }
});

test("billing upgrade can be deferred before migration, then installs only Subscription Only once", async () => {
  const dataDir = join(root, "upgrade");
  const file = join(dataDir, "ledger.db");
  // A ledger as the version before billing left it: every migration up to 22 and none after.
  const db = openDb(
    file,
    MIGRATIONS.filter((m) => m.version <= 22),
  );
  assert.ok(new Projects(db).register(root).ok);
  db.close();
  const before = readFileSync(file);
  const env = {
    ...envFor(dataDir, await freePort()),
    AGENT_CONNECTOR_RELAY_PORT: String(await freePort()),
  };
  const options = { projectDir, node, env };
  assert.equal(needsBillingUpgrade(file), true);
  const headless = spawnSync(node, ["src/main.ts"], { cwd: projectDir, env, encoding: "utf8", timeout: 15000, windowsHide: true });
  assert.equal(headless.status, 1);
  assert.match(headless.stderr, /Billing upgrade deferred/);
  await assert.rejects(startEngine(options), /Billing upgrade deferred/);
  assert.deepEqual(readFileSync(file), before);
  assert.equal(readServerFile(dataDir), null);
  let prompts = 0;
  for (let i = 0; i < 2; i++) {
    const engine = await startEngine({
      ...options,
      confirmBillingUpgrade: () => {
        prompts++;
        return true;
      },
    });
    started.push(engine);
    assert.equal(await stopEngine({ child: engine.child, dataDir, exit: engine.exit }), "clean");
    assert.equal(prompts, 1);
    assert.equal(needsBillingUpgrade(file), false);
  }
  const upgraded = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(upgraded.prepare("PRAGMA user_version").get()?.user_version, SCHEMA_VERSION);
    assert.equal(upgraded.prepare("SELECT count(*) AS n FROM agent_project_folders").get()?.n, 1);
    const rows = upgraded.prepare("SELECT * FROM billing_policy").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].provider, "");
    assert.equal(JSON.parse(String(rows[0].settings)).mode, "subscription");
  } finally {
    upgraded.close();
  }
});

test("a private billing prototype never migrates as a working-state ledger", () => {
  const file = join(root, "prototype.db");
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE billing_policy (provider TEXT); PRAGMA user_version=20");
  db.close();
  assert.throws(() => needsBillingUpgrade(file), /Incompatible experimental/);
});

test("Node is found on PATH, and an old or missing one is a message to act on", () => {
  const found = findNode({ PATH: dirname(process.execPath) });
  assert.equal(resolve(found.file).toLowerCase(), resolve(process.execPath).toLowerCase());
  assert.match(found.version, /^v\d+\./);
  assert.throws(() => findNode({ PATH: join(root, "nothing-here") }), /needs Node\.js 24 or later, and no node was found on PATH/);
});

test("start, use, then stop cleanly while a hook is held open: the hook gets no answer and server.json goes", async () => {
  const dataDir = join(root, "clean");
  const env = envFor(dataDir, await freePort());
  const engine = await startEngine({ projectDir, node, env });
  started.push(engine);
  assert.equal(engine.info.pid, engine.child.pid);

  // The running engine is found and checked by its process; a file naming another live process isn't it.
  assert.equal((await runningEngine(dataDir))?.pid, engine.child.pid);
  const file = join(dataDir, "server.json");
  const real = readFileSync(file, "utf8");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(real), pid: process.pid }));
  assert.equal(await runningEngine(dataDir), null);
  // The same pid answering for another run (another instance id) isn't the engine the file names either.
  writeFileSync(file, JSON.stringify({ ...JSON.parse(real), instance: "f".repeat(32) }));
  assert.equal(await runningEngine(dataDir), null);
  writeFileSync(file, real);

  // A Claude Code permission request, held open as the hook holds it.
  const { port, hookKey } = engine.info;
  const workbench = { authorization: `Bearer ${appBearer(readWorkbenchKey(dataDir)!, engine.info)}` };
  const body = JSON.stringify({ session_id: "s1", tool_name: "Bash", tool_input: { command: "ls" } });
  const held = new Promise<string>((resolveHeld) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/hook/claude/permission",
        method: "POST",
        headers: { host: `127.0.0.1:${port}`, "content-type": "application/json", "x-hook-key": hookKey, "content-length": Buffer.byteLength(body) },
      },
      (res) => resolveHeld(`answered ${res.statusCode}`),
    );
    req.on("error", (e: NodeJS.ErrnoException) => resolveHeld(`dropped ${e.code}`));
    req.end(body);
  });
  const waiting = async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/requests`, { headers: workbench });
    return ((await res.json()) as unknown[]).length;
  };
  for (let i = 0; i < 50 && (await waiting()) === 0; i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal(await waiting(), 1);

  const t0 = Date.now();
  assert.equal(await stopEngine({ child: engine.child, dataDir, exit: engine.exit }), "clean");
  assert.ok(Date.now() - t0 < 4000, "a held hook must not hold up the shutdown");
  assert.match(await held, /^dropped /); // no allow, no deny: the agent asks on its own
  assert.equal(engine.child.exitCode, 0);
  assert.ok(!existsSync(file), "the engine removes its own server.json on a clean exit");
  assert.equal(await stopEngine({ child: engine.child, dataDir, exit: engine.exit }), "gone");
});

test("when the app that started it is gone, the engine stops cleanly too", async () => {
  const dataDir = join(root, "orphan");
  const engine = await startEngine({ projectDir, node, env: envFor(dataDir, await freePort()) });
  started.push(engine);
  engine.child.disconnect(); // what the engine sees when the app crashes or is ended
  assert.equal(await engine.exit, 0);
  assert.ok(!existsSync(join(dataDir, "server.json")));
});

test("readiness needs a complete matching response and stops waiting even if data keeps arriving", { timeout: 5000 }, async (t) => {
  const identity = { pid: 7, instance: "current" };
  const json = JSON.stringify(identity);
  let mode = "normal";
  const server = httpServer((_, res) => {
    if (mode === "silent") return;
    if (mode === "trickle") {
      const writing = setInterval(() => res.write(" "), 10);
      res.on("close", () => clearInterval(writing));
      return;
    }
    if (mode === "headers" || mode === "partial") {
      res.writeHead(200, { "content-length": json.length + 1 });
      // Even a parseable body isn't an answer when the response ended prematurely.
      res.write(mode === "headers" ? "" : json, () => res.destroy());
      return;
    }
    res.statusCode = mode === "error" ? 500 : 200;
    res.end(mode === "invalid" ? "{" : json);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const { port } = server.address() as AddressInfo;
  const info = { port, ...identity };
  assert.equal(await answers(info), true);
  assert.equal(await answers({ port, pid: identity.pid }), true, "legacy server file");
  assert.equal(await answers({ ...info, pid: 8 }), false);
  assert.equal(await answers({ ...info, instance: "other" }), false);
  for (mode of ["invalid", "error", "headers", "partial", "silent", "trickle"]) {
    assert.equal(await answers(info, 150), false, mode);
  }
});

test("a child that exits while answering readiness reports its own failure", { timeout: 8000 }, async () => {
  const projectDir = join(root, "interrupted");
  mkdirSync(join(projectDir, "src"), { recursive: true });
  writeFileSync(
    join(projectDir, "src", "main.ts"),
    `import { createServer } from "node:http";
     import { writeFileSync } from "node:fs";
     const server = createServer((_, response) => {
       response.write('{"pid":', () => {
         console.error("Interrupted startup");
         process.exit(3);
       });
     });
     server.listen(0, "127.0.0.1", () => {
       writeFileSync("server.json", JSON.stringify({ port: server.address().port, pid: process.pid }));
     });
     setTimeout(() => process.exit(4), 5000).unref();`,
  );
  await assert.rejects(startEngine({ projectDir, node, env: envFor(projectDir, 0), timeoutMs: 4000 }), /Interrupted startup/);
});

test("a stale server.json is no running engine, and the new engine replaces it", async () => {
  const dataDir = join(root, "stale");
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, "server.json"), JSON.stringify({ port: 1, hookKey: "old", pid: 2 ** 22 + 7 }));
  assert.equal(await runningEngine(dataDir), null);
  const engine = await startEngine({ projectDir, node, env: envFor(dataDir, await freePort()) });
  started.push(engine);
  assert.equal(readServerFile(dataDir)?.pid, engine.child.pid);
  assert.equal(await stopEngine({ child: engine.child, dataDir, exit: engine.exit }), "clean");
});

test("a different port cannot take over the same data directory, and a crash releases ownership", async () => {
  const dataDir = join(root, "same-ledger");
  const first = await startEngine({ projectDir, node, env: envFor(dataDir, await freePort()) });
  started.push(first);
  const other = envFor(dataDir, await freePort());
  const second = spawnSync(node, [join(projectDir, "src/main.ts"), "--claude-memory-reads"], {
    env: other,
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
  });
  assert.equal(second.status, 1);
  assert.match(second.stderr, /already running/);
  assert.equal((await runningEngine(dataDir))?.pid, first.child.pid);
  const exit = once(first.child, "exit");
  first.child.kill("SIGKILL");
  await exit;
  const restarted = await startEngine({ projectDir, node, env: other });
  started.push(restarted);
  assert.equal(await stopEngine({ child: restarted.child, dataDir, exit: restarted.exit }), "clean");
});

/** Waits until it is so, for as long as a slow computer may take. */
async function until(so: () => boolean | Promise<boolean>, what: string) {
  for (const end = Date.now() + 30_000; !(await so()); await new Promise((r) => setTimeout(r, 50))) assert.ok(Date.now() < end, what);
}

// What fails on one of the engine's timers used to end its process, and with it the work of every session overnight.
test("an engine whose ledger is out of reach for a while runs on, says once what fails, and works again after it", async () => {
  const dataDir = join(root, "out-of-reach");
  const marker = join(root, "disk-is-full");
  const env = {
    ...envFor(dataDir, await freePort()),
    NODE_OPTIONS: `--import=${pathToFileURL(join(projectDir, "test/fixtures/ledger-out-of-reach.mjs"))}`,
    LEDGER_OUT_OF_REACH: marker,
    AGENT_CONNECTOR_LOG: "1",
  };
  const engine = await startEngine({ projectDir, node, env });
  started.push(engine);
  const log = () => readFileSync(join(dataDir, "engine.log"), "utf8");
  const failed = (what: string) => log().split(`${what} failed: database or disk is full`).length - 1;
  writeFileSync(marker, "");
  const parts = [
    "[engine] reading the sessions' logs",
    "[messages] settling what was sent",
    "[engine] looking for new logs",
    "[usage] reading Grok Build's files",
  ];
  await until(() => parts.every((p) => failed(p) > 0), "every timer has met it");
  // Each of them has come round again by now, and said nothing more.
  await new Promise((r) => setTimeout(r, 3500));
  assert.deepEqual([engine.child.exitCode, parts.map(failed)], [null, parts.map(() => 1)]);
  rmSync(marker);
  await until(() => log().includes("[messages] settling what was sent: it works again"), "it works again");
  assert.equal(await answers(engine.info), true);
  assert.equal(await stopEngine({ child: engine.child, dataDir, exit: engine.exit }), "clean");
});

test("an engine that ended by itself is started again on the same data, and a clean end stays one", async () => {
  const dataDir = join(root, "again");
  const env = envFor(dataDir, await freePort());
  const said: string[] = [];
  const engines: Array<Awaited<ReturnType<typeof startEngine>>> = [];
  const again = startsAgain({
    delays: [10, 10],
    say: (what) => said.push(what),
    start: async () => {
      const engine = await startEngine({ projectDir, node, env });
      started.push(engine);
      engines.push(engine);
      void engine.exit.then(again.ended);
    },
  });
  again.ended(1); // the one before these
  await until(() => engines.length === 1, "the first start");
  engines[0]!.child.kill("SIGKILL");
  await until(() => engines.length === 2, "the second start");
  assert.equal((await runningEngine(dataDir))?.pid, engines[1]!.child.pid);
  assert.equal(await stopEngine({ child: engines[1]!.child, dataDir, exit: engines[1]!.exit }), "clean");
  assert.deepEqual([engines.length, said], [2, ["starting it again in 0.01 s", "starting it again in 0.01 s"]]);
});

test("an engine is started again a few times an hour, a start that fails counts, and then a person has to", async () => {
  let now = 1_000_000;
  let [starts, wanted, fails] = [0, true, false];
  const said: string[] = [];
  const again = startsAgain({
    delays: [1, 2, 3],
    clock: () => now,
    wanted: () => wanted,
    say: (what) => said.push(what),
    start: async () => {
      starts++;
      if (fails) throw new Error("the port is taken");
    },
  });
  const settled = () => new Promise((r) => setTimeout(r, 60));
  again.ended(0);
  await settled();
  assert.deepEqual([starts, said], [0, []], "told to end");
  again.ended(1);
  await settled();
  again.ended(null as unknown as number); // ended by a signal
  await settled();
  assert.equal(starts, 2);
  // The third start fails. That was the last within this hour.
  fails = true;
  again.ended(1);
  await settled();
  assert.deepEqual(
    [starts, said.at(-2), said.at(-1)],
    [3, "couldn't start it again: the port is taken", "it ended 4 times within an hour, and isn't started again by itself"],
  );
  now += 60 * 60_000 + 1;
  fails = false;
  again.ended(1);
  await settled();
  assert.equal(starts, 4, "an hour later it is tried again");
  // Somebody closed the app, or started one meanwhile.
  wanted = false;
  again.ended(1);
  await settled();
  wanted = true;
  again.ended(1);
  again.cancel();
  await settled();
  assert.equal(starts, 4);
});

test("a port another program holds: the engine's own message, and nothing deleted", async () => {
  const dataDir = join(root, "taken");
  mkdirSync(dataDir, { recursive: true });
  // Another engine's file (alive, a different port): it must stay as it is.
  const other = JSON.stringify({ port: 9, hookKey: "theirs", pid: process.pid });
  writeFileSync(join(dataDir, "server.json"), other);
  const holder = createServer();
  await new Promise<void>((r) => holder.listen(0, "127.0.0.1", r));
  try {
    const { port } = holder.address() as AddressInfo;
    await assert.rejects(startEngine({ projectDir, node, env: envFor(dataDir, port) }), /in use by another program/);
    assert.equal(readFileSync(join(dataDir, "server.json"), "utf8"), other);
  } finally {
    await new Promise((r) => holder.close(r));
  }
});

test("standalone startup without app IPC passes through to the engine", () => {
  const lifecycle = new URL("../src/engine-shutdown.ts", import.meta.url).href;
  const script = `import {guardEngineStartup} from ${JSON.stringify(lifecycle)};
    const ready=guardEngineStartup(); await new Promise(r=>setImmediate(r)); ready(); console.log("running");`;
  const result = spawnSync(node, ["--input-type=module", "-e", script], { encoding: "utf8", windowsHide: true, timeout: 5000 });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), "running");
});

for (const action of ["disconnect", "shutdown"]) {
  test("desktop " + action + " during delayed launcher discovery releases the engine lock before startup", {
    skip: process.platform !== "win32",
    timeout: 15000,
  }, async () => {
    const dataDir = join(root, "delayed-" + action);
    const main = new URL("../src/main.ts", import.meta.url).href;
    const profiles = new URL("../src/grok-profiles.ts", import.meta.url).href;
    // Delay the real main module at the asynchronous discovery boundary.
    // No installed client or owner profile is needed.
    const script = `
      import {registerHooks} from "node:module";
      registerHooks({load(url,context,next) {
        if (url!==${JSON.stringify(profiles)}) return next(url,context);
        return {format:"module",shortCircuit:true,source:
          'export async function grokLaunchers(){process.send("discovering"); await new Promise(r=>setTimeout(r,5000)); process.exit(71);}'};
      }});
      await import(${JSON.stringify(main)});
    `;
    const child = spawn(node, ["--input-type=module", "-e", script], {
      env: envFor(dataDir, await freePort()),
      stdio: ["ignore", "ignore", "inherit", "ipc"],
      windowsHide: true,
    });
    started.push({ child });
    const exit = once(child, "exit");
    const [ready] = await Promise.race([once(child, "message"), exit]);
    assert.equal(ready, "discovering");
    if (action === "disconnect") child.disconnect();
    else child.send({ type: "shutdown" });
    assert.deepEqual(await exit, [0, null]);
    assert.equal(existsSync(join(dataDir, "server.json")), false);
    const lock = new DatabaseSync(join(dataDir, "engine-lock.sqlite"));
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } finally {
      lock.close();
    }
  });
}

test("the desktop supervisor reports an engine that rejects task teardown during shutdown", async () => {
  const lifecycle = new URL("../src/engine-shutdown.ts", import.meta.url).href;
  const script = `
    import { createServer } from "node:http";
    import { installEngineShutdown } from ${JSON.stringify(lifecycle)};
    const server = createServer();
    installEngineShutdown(server, async () => { throw Error("Generated unconfirmed teardown."); });
    server.listen(0, "127.0.0.1", () => process.send("ready"));
  `;
  const child = spawn(node, ["--input-type=module", "-e", script], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
  started.push({ child });
  const exit = once(child, "exit");
  await once(child, "message");
  assert.equal(await stopEngine({ child, dataDir: root, exit }), "failed");
  assert.deepEqual(await exit, [1, null]);
});

test("an engine terminated by a signal during shutdown is reported as failed", async () => {
  const script = 'process.on("message", () => process.send("stopping")); process.send("ready");';
  const child = spawn(node, ["-e", script], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
  started.push({ child });
  const exit = new Promise((resolve) => child.once("exit", resolve));
  await once(child, "message");
  const stopping = once(child, "message");
  const outcome = stopEngine({ child, dataDir: root, exit });
  await stopping;
  child.kill("SIGKILL");
  assert.equal(await outcome, "failed");
  assert.equal(child.signalCode, "SIGKILL");
});

test("an engine that ignores shutdown is killed after the deadline, and only its own file is removed", async () => {
  // Stands in for a stuck engine: writes server.json for itself and ignores every message.
  const script = (dataDir: string) =>
    `require("fs").mkdirSync(${JSON.stringify(dataDir)},{recursive:true});` +
    `require("fs").writeFileSync(${JSON.stringify(join(dataDir, "server.json"))},JSON.stringify({port:1,hookKey:"t",pid:process.pid}));` +
    `process.on("message",()=>{});setInterval(()=>{},1000);`;
  const stuck = (dataDir: string) => {
    const child = spawn(node, ["-e", script(dataDir)], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
    started.push({ child });
    const exit = new Promise<number | null>((r) => child.on("exit", r));
    return { child, exit };
  };
  const waitFile = async (dataDir: string, pid: number) => {
    for (let i = 0; i < 100 && readServerFile(dataDir)?.pid !== pid; i++) await new Promise((r) => setTimeout(r, 50));
  };

  const own = join(root, "stuck-own");
  const a = stuck(own);
  await waitFile(own, a.child.pid!);
  assert.equal(await stopEngine({ child: a.child, dataDir: own, exit: a.exit, deadlineMs: 300 }), "killed");
  assert.ok(!existsSync(join(own, "server.json")), "its own leftover file is removed once it has exited");

  const newer = join(root, "stuck-newer");
  const b = stuck(newer);
  await waitFile(newer, b.child.pid!);
  const theirs = JSON.stringify({ port: 2, hookKey: "u", pid: process.pid }); // a newer engine took over
  writeFileSync(join(newer, "server.json"), theirs);
  assert.equal(await stopEngine({ child: b.child, dataDir: newer, exit: b.exit, deadlineMs: 300 }), "killed");
  assert.equal(readFileSync(join(newer, "server.json"), "utf8"), theirs);
});
