// What the deployment command does outside its own rules, done for real: it goes on from a copy of itself, starts the
// application through start.cmd, and copies files that Windows has locked. The other deployment tests replace these.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { takeCheckpoint, verifyCheckpoint } from "../src/deployment/checkpoint.ts";
import { clean, LocalHost } from "../src/deployment/host.ts";
import { installed } from "./deployment-app.ts";
import { tempDir } from "./temp-dir.ts";

const windows = { skip: process.platform !== "win32" };
const VARIABLE = "NoDefaultCurrentDirectoryInExePath";

test("the command goes on from a whole copy of itself, and the command it names for later works from there", async (t) => {
  const dataDir = tempDir(t, "ac-tool-");
  const copies = () => readdirSync(join(dataDir, "checkpoints", "tool"));
  const { AGENT_CONNECTOR_DEPLOY_FROM: _, ...env } = process.env;
  const run = (file: string, ...args: string[]) =>
    new Promise<{ code: unknown; out: string; err: string }>((done) =>
      execFile(
        process.execPath,
        ["--no-warnings", file, ...args],
        { env: { ...env, AGENT_CONNECTOR_DATA: dataDir }, timeout: 60_000, windowsHide: true },
        (error, out, err) => done({ code: error ? error.code : 0, out, err }),
      ),
    );
  // Nothing was cut short in an empty data folder, so it only looks.
  const first = await run(resolve(import.meta.dirname, "../src/deployment/run.ts"), "recover");
  assert.deepEqual([first.code, first.err], [0, ""]);
  assert.match(first.out, /Nothing was cut short/);
  const [, file, folder] = /node "([^"]+)" recover --folder "([^"]+)"/.exec(first.out)!;
  assert.deepEqual([copies().length, folder], [1, resolve(import.meta.dirname, "..")]);
  // As somebody types it later: nothing tells the copy where it is from but the command itself.
  const later = await run(file!, "recover", "--folder", folder!);
  assert.deepEqual([later.code, later.out.trim(), later.err, copies().length], [0, "Nothing was cut short.", "", 1]);
});

test("the application starts also from a shell in which cmd doesn't look in its own folder", windows, async (t) => {
  const a = installed(t);
  writeFileSync(join(a.folder, "start.cmd"), '@echo off\r\nstart "" /b node --no-warnings "%~dp0src\\main.ts"\r\nexit /b 0\r\n');
  const before = { [VARIABLE]: process.env[VARIABLE], AGENT_CONNECTOR_DATA: process.env.AGENT_CONNECTOR_DATA };
  a.scope.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  Object.assign(process.env, { [VARIABLE]: "1", AGENT_CONNECTOR_DATA: a.dataDir });
  await new LocalHost(a.dataDir, a.folder).start("app");
  assert.ok(await a.host.running());
  assert.ok(!Object.keys(clean()).some((name) => name.toLowerCase() === VARIABLE.toLowerCase()), "the application doesn't get it");
});

test("a checkpoint leaves out what the app keeps locked, waits for a file that is busy for a moment, and names one that stays so", windows, async (t) => {
  const a = installed(t);
  await a.host.start();
  const storage = join(a.dataDir, "app", "Session Storage");
  mkdirSync(storage, { recursive: true });
  for (const name of ["CURRENT", "LOCK"]) writeFileSync(join(storage, name), name);
  const busy = join(a.dataDir, "app", "Preferences");
  writeFileSync(busy, "{}");
  const take = () =>
    takeCheckpoint({
      ...{ dataDir: a.dataDir, into: join(a.dataDir, "checkpoints") },
      version: { commit: a.versions.one, tree: null, branch: null, schema: 1 },
      runtime: { node: "v", electron: null, packages: null },
    });
  // Each line it is sent lets go of the next one.
  const script = `$all = @($env:AC_BUSY, $env:AC_LOCK) | ForEach-Object { $f = [IO.File]::Open($_, 'Open', 'ReadWrite', 'ReadWrite'); $f.Lock(0, 1000); $f }; 'locked'; foreach ($f in $all) { [void][Console]::In.ReadLine(); $f.Close(); 'free' }`;
  const other = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    ...{ env: { ...process.env, AC_BUSY: busy, AC_LOCK: join(storage, "LOCK") }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
  });
  const gone = new Promise((done) => other.once("exit", done));
  a.scope.after(() => void other.kill());
  await new Promise<void>((done, fail) => {
    other.stdout!.once("data", () => done());
    other.once("exit", () => fail(new Error("It ended before it had them.")));
  });

  await assert.rejects(take(), /app\/Preferences can't be copied\. \(EBUSY/);
  const release = setTimeout(() => other.stdin!.write("\n"), 700);
  a.scope.after(() => clearTimeout(release));
  const { manifest, ...c } = await take();
  assert.equal(other.exitCode, null, "the other program still has LOCK");
  assert.equal(await verifyCheckpoint(c), null);
  assert.deepEqual(
    Object.keys(manifest.files).filter((f) => f.startsWith("app/")),
    ["app/Preferences", "app/Session Storage/CURRENT"],
  );
  assert.ok(existsSync(join(storage, "LOCK")), "it is left where it is");
  other.stdin!.end("\n");
  await gone;
});
