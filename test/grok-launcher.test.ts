import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { execFileSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { openDb } from "../src/db.ts";
import { GROK_BUILD, GROK_LAUNCH, HOSTED_BLOCK, startManagedGrok } from "../src/grok-managed.ts";
import { fileSha256 } from "../src/knowledge/qualified-builds.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { Requests } from "../src/requests.ts";
import { SessionLauncher } from "../src/session-launcher.ts";

// A real executable on the private pipes. No provider, account or model.
const fixture = String.raw`
using System;
using System.IO;
using System.Diagnostics;
using System.Threading;
class Client {
  static string Flag(string file) { return Path.Combine(AppDomain.CurrentDomain.BaseDirectory, file); }
  static void Main(string[] args) {
    if (Array.IndexOf(args, "usage") >= 0) { File.WriteAllText(Flag("usage-called"),"yes"); Console.WriteLine("{}"); return; }
    if (args[0] == "brief") {
      try { using (File.Create(Flag("brief"))) {} } catch (IOException) {}
      Thread.Sleep(60); return;
    }
    if (args[0] == "survivor") {
      File.WriteAllText(Flag("alive.tmp"), Process.GetCurrentProcess().Id.ToString());
      File.Move(Flag("alive.tmp"), Flag("alive"));
      for (int i=0; i<600 && !File.Exists(Flag("finish")); i++) Thread.Sleep(50);
      return;
    }
    File.WriteAllText(Flag("client.pid"),Process.GetCurrentProcess().Id.ToString());
    var mode = File.ReadAllText(Flag("mode"));
    if (mode == "fail") Environment.Exit(3);
    Console.ReadLine();
    Console.WriteLine("{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":1}}");
    Console.ReadLine();
    if (mode == "orphan") {
      Process.Start(new ProcessStartInfo(Flag("client.exe"), "survivor") { UseShellExecute = false, CreateNoWindow = true });
    }
    if (mode == "bad" || mode=="bad-wait") {
      Console.WriteLine("{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{}}");
      if(mode=="bad-wait") Thread.Sleep(30000);
      return;
    }
    if(mode=="churn"){
      for(int i=0;i<2;i++){
        var worker=new Thread(()=>{
          for(int j=0;j<300;j++){
            using(Process.Start(new ProcessStartInfo(Flag("client.exe"),"brief") { UseShellExecute=false, CreateNoWindow=true })) {}
            Thread.Sleep(20);
          }
        });
        worker.IsBackground=true;
        worker.Start();
      }
    }
    Console.WriteLine("{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"sessionId\":\"local\",\"models\":{\"currentModelId\":\"grok-4.7\"}}}");
    for (int i=0; i<600 && !File.Exists(Flag("exit")); i++) Thread.Sleep(50);
  }
}`;

test("managed launcher recovers real Windows children", { skip: process.platform !== "win32" }, async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-grok-life-")));
  const executable = join(root, "client.exe"),
    scratch = join(root, "scratch");
  const save = (name: string, value = "yes") => writeFileSync(join(root, name), value);
  const { LOCALAPPDATA, TEMP, TMP } = process.env,
    hash = GROK_BUILD.sha256;

  const db = openDb(":memory:"),
    integrations = new Integrations();
  let starts = 0,
    blockStop = false;
  let wrapper: ChildProcess | undefined;
  // Observe only this test's real wrapper. Simulate an unavailable stop without
  // terminating the process, then restore the original handle for the retry.
  const children = channel("child_process");
  const capture = (event: unknown) => {
    const child = (event as { process: ChildProcess }).process;
    child.once("spawn", () => {
      if (!child.spawnfile.startsWith(scratch) || !child.spawnfile.endsWith("grok-job.exe")) return;
      wrapper = child;
      const kill = child.kill.bind(child);
      child.kill = (signal) => (blockStop ? false : kill(signal));
    });
  };
  children.subscribe(capture);
  t.after(() => {
    children.unsubscribe(capture);
  });
  const launcher = new SessionLauncher(GROK_LAUNCH, (workspace, limits) => {
    starts++;
    return startManagedGrok({ workspace, limits, executable, dataDir: root, db, integrations, requests: new Requests(), changed() {} });
  });
  t.after(async () => {
    save("finish");
    save("exit");
    try {
      await launcher.close();
    } finally {
      db.close();
      GROK_BUILD.sha256 = hash;
      for (const [key, value] of Object.entries({ LOCALAPPDATA, TEMP, TMP })) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
    }
  });
  save("client.cs", fixture);
  execFileSync(
    join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    ["/nologo", "/out:" + executable, join(root, "client.cs")],
    { windowsHide: true },
  );
  mkdirSync(join(root, "AgentConnector", "GrokQualification", ".grok"), { recursive: true });
  mkdirSync(scratch);
  process.env.LOCALAPPDATA = root;
  process.env.TEMP = process.env.TMP = scratch;
  GROK_BUILD.sha256 = await fileSha256(executable);
  const clean = () => {
    assert.equal(launcher.view().session, null);
    assert.equal(integrations.get(GROK_LAUNCH.id), undefined);
    assert.deepEqual(
      readdirSync(scratch).filter((s) => s.startsWith("ac-grok-")),
      [],
    );
  };
  await t.test("a real managed launcher refuses hosted turns even with the old supervised file and switch", async () => {
    const key = "AGENT_CONNECTOR_GROK_SUPERVISED",
      prior = process.env[key];
    const file = "grok-premium-once.json";
    save("mode", "stay");
    save(
      file,
      JSON.stringify({
        schema: "grok-supervised-prepaid/1",
        autoTopUp: false,
        prepaidBalanceCents: 0,
        codexSession: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
        text: "fixture",
        expiresAt: Date.now() + 60000,
      }),
    );
    process.env[key] = "1";
    try {
      await launcher.open(root);
      const agent = integrations.get(GROK_LAUNCH.id)!;
      const session = agent.workbench!.list!(1)[0];
      assert.equal(agent.workbench!.footer!(session)?.kind, "readonly");
      assert.equal((await agent.delivery!.dispatch(session.sessionId, { id: "fixture", text: "fixture" }, { mayWake: false })).state, "refused");
      assert.deepEqual(await agent.replies!.send(session.sessionId, "fixture"), { error: HOSTED_BLOCK });
      assert.ok(existsSync(join(root, file)));
      assert.ok(!existsSync(join(root, "usage-called")));
    } finally {
      if (prior === undefined) delete process.env[key];
      else process.env[key] = prior;
      await launcher.close();
    }
    clean();
  });
  await t.test("normal close and reopen", async () => {
    save("mode", "stay");
    const first = await launcher.open(root);
    await Promise.all([launcher.close(), launcher.close()]);
    clean();
    assert.notEqual(await launcher.open(root), first);
    await launcher.close();
    clean();
  });
  await t.test("a failed tree stop while the client is alive can be retried", async () => {
    save("mode", "stay");
    await launcher.open(root);
    blockStop = true;
    try {
      await assert.rejects(launcher.close(), /process-tree shutdown/);
      assert.ok(integrations.get(GROK_LAUNCH.id));
      assert.equal(launcher.view().session?.state, "closed");
    } finally {
      blockStop = false;
    }
    await launcher.close();
    clean();
  });
  await t.test("unexpected exit after handshake allows a fresh session", async () => {
    save("mode", "stay");
    const first = await launcher.open(root);
    save("exit");
    await waitUntil(() => launcher.view().session?.state === "closed");
    rmSync(join(root, "exit"));
    assert.notEqual(await launcher.open(root), first);
    await launcher.close();
    clean();
  });
  await t.test("exit during startup keeps the handshake error and permits retry", async () => {
    save("mode", "fail");
    await assert.rejects(launcher.open(root), /ACP pipe closed/);
    clean();
    save("mode", "bad");
    await assert.rejects(launcher.open(root), /valid session ID/);
    clean();
    save("mode", "stay");
    await launcher.open(root);
    await launcher.close();
    clean();
  });
  await t.test("failed startup keeps the original error and ownership until the wrapper can be stopped", async (t) => {
    const errors: unknown[][] = [];
    t.mock.method(console, "error", (...args: unknown[]) => errors.push(args));
    const count = starts;
    save("mode", "bad-wait");
    blockStop = true;
    try {
      await assert.rejects(launcher.open(root), /valid session ID/);
      assert.ok(errors.some((args) => args.some((a) => String(a).includes("process-tree shutdown"))));
      assert.equal(launcher.view().session?.state, "closed");
      assert.ok(integrations.get(GROK_LAUNCH.id));
      assert.ok(readdirSync(scratch).some((s) => s.startsWith("ac-grok-")));
      await assert.rejects(launcher.open(root), /process-tree shutdown/);
      assert.equal(starts, count + 1);
    } finally {
      blockStop = false;
    }
    await launcher.close();
    clean();
  });
  async function waitUntil(check: () => boolean) {
    for (let i = 0; i < 200 && !check(); i++) await delay(50);
    assert.ok(check());
  }
  function gone(pid: number) {
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    try {
      process.kill(pid, 0);
      return false;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "ESRCH";
    }
  }
  await t.test("an externally terminated wrapper releases its client and allows reopen", async () => {
    save("mode", "stay");
    const key = await launcher.open(root);
    const pid = Number(readFileSync(join(root, "client.pid"), "utf8"));
    assert.ok(!gone(pid));
    assert.ok(wrapper!.kill());
    await waitUntil(() => launcher.view().session?.state === "closed");
    await waitUntil(() => gone(pid));
    assert.notEqual(await launcher.open(root), key);
    await launcher.close();
    clean();
  });
  await t.test("client exit ends a long-lived descendant without waiting for it to quit", async () => {
    save("mode", "orphan");
    await launcher.open(root);
    await waitUntil(() => existsSync(join(root, "alive")));
    const pid = Number(readFileSync(join(root, "alive"), "utf8"));
    assert.ok(!gone(pid));
    save("exit");
    await waitUntil(() => launcher.view().session?.state === "closed");
    await launcher.close();
    await waitUntil(() => gone(pid));
    rmSync(join(root, "exit"));
    clean();
  });
  await t.test("close repeatedly during short-lived child churn without relying on a process snapshot", async () => {
    save("mode", "churn");
    for (let i = 0; i < 12; i++) {
      await launcher.open(root);
      await waitUntil(() => existsSync(join(root, "brief")));
      await delay(80 + i * 7);
      await launcher.close();
      clean();
      rmSync(join(root, "brief"));
    }
  });
});
