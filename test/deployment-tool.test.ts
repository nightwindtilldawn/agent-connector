// What the deployment command does outside its own rules, done for real: it goes on from a copy of itself, starts the
// application through start.cmd, and copies files that Windows has locked. The other deployment tests replace these.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { MANIFEST, takeCheckpoint, verifyCheckpoint } from "../src/deployment/checkpoint.ts";
import { HISTORY_FILE } from "../src/deployment/history.ts";
import { clean, LocalHost } from "../src/deployment/host.ts";
import { passes } from "../src/deployment/place.ts";
import { installed } from "./deployment-app.ts";
import { tempDir } from "./temp-dir.ts";

const windows = { skip: process.platform !== "win32" };
const VARIABLE = "NoDefaultCurrentDirectoryInExePath";
const INSTALLATION = resolve(import.meta.dirname, "..");
const COMMAND = join(INSTALLATION, "src", "deployment", "run.ts");

/** The command in a shell of its own. Its usual data folder is one in `home`, never the real one. */
function shell(home: string, cwd: string, data?: string) {
  const { AGENT_CONNECTOR_DEPLOY_FROM: _, AGENT_CONNECTOR_DATA: __, ...rest } = process.env;
  const env = { ...rest, LOCALAPPDATA: home, ...(data ? { AGENT_CONNECTOR_DATA: data } : {}) };
  return (file: string, ...args: string[]) =>
    new Promise<{ code: unknown; out: string; err: string }>((done) =>
      execFile(process.execPath, ["--no-warnings", file, ...args], { env, cwd, timeout: 60_000, windowsHide: true }, (error, out, err) =>
        done({ code: error ? error.code : 0, out: out.trim(), err: err.trim() }),
      ),
    );
}
const SETTLE = /node "([^"]+)" (recover --folder "([^"]+)" --data-folder "([^"]+)")/;

for (const [how, given] of [
  ["a whole path", (dir: string) => join(dir, "data")],
  ["a path from where it is run", () => "data"],
] as const)
  test(`the command goes on from a whole copy, and what it names for later works in any shell: a data folder by ${how}`, async (t) => {
    const [dir, home, elsewhere] = [tempDir(t, "ac-tool-"), tempDir(t, "ac-home-"), tempDir(t, "ac-else-")];
    const dataDir = join(dir, "data");
    const copies = () => readdirSync(join(dataDir, "checkpoints", "tool")).length;
    // Nothing was cut short in an empty data folder, so it only looks.
    const first = await shell(home, dir, given(dir))(COMMAND, "recover");
    assert.deepEqual([first.code, first.err], [0, ""]);
    assert.match(first.out, /Nothing was cut short\.$/);
    const [, file, , folder, data] = SETTLE.exec(first.out)!;
    assert.deepEqual([folder, data, copies()], [INSTALLATION, dataDir, 1]);
    // In another shell later, which knows nothing of the first one. Whichever history it opens, it makes it.
    rmSync(join(dataDir, HISTORY_FILE));
    const later = shell(home, elsewhere);
    const settled = await later(file!, "recover", "--folder", folder!, "--data-folder", data!);
    assert.deepEqual(settled, { code: 0, out: "Nothing was cut short.", err: "" });
    assert.deepEqual([existsSync(join(dataDir, HISTORY_FILE)), copies(), readdirSync(home)], [true, 1, []], "its own history, and not the usual one");
    // What it can't know it asks for.
    for (const some of [[], ["--folder", folder!], ["--data-folder", data!]]) {
      const unnamed = await later(file!, "recover", ...some);
      assert.equal(unnamed.code, 2);
      assert.match(unnamed.err, /This is a copy of the command\. Name the installation with --folder/);
    }
    const mistyped = await later(file!, "recover", "--folder", folder!, "--data-folder", `${data}x`);
    assert.equal(mistyped.code, 2);
    assert.match(mistyped.err, /There is no data folder/);
    assert.deepEqual([existsSync(`${data}x`), readdirSync(home)], [false, []]);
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
  // Only the app's own are left out.
  writeFileSync(join(a.dataDir, "claude-channel", "LOCK"), "a helper's");
  const busy = join(a.dataDir, "app", "Preferences");
  writeFileSync(busy, "{}");
  const into = join(a.dataDir, "checkpoints");
  const take = () =>
    takeCheckpoint({
      ...{ dataDir: a.dataDir, into },
      version: { commit: a.versions.one, tree: null, branch: null, schema: 1 },
      runtime: { node: "v", electron: null, packages: null },
    });
  // Each line it is sent lets go of the next one.
  const script = `$all = @($env:AC_BUSY, $env:AC_LOCK) | ForEach-Object { $f = [IO.File]::Open($_, 'Open', 'ReadWrite', 'ReadWrite'); $f.Lock(0, 1000); $f }; 'locked'; foreach ($f in $all) { [void][Console]::In.ReadLine(); $f.Close(); 'free' }`;
  const other = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    ...{ env: { ...process.env, AC_BUSY: busy, AC_LOCK: join(storage, "LOCK") }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
  });
  a.scope.after(() => void other.kill());
  // No wait without an end: one of them would hold up everything after it.
  const gone = once(other, "exit", { signal: AbortSignal.timeout(60_000) });
  gone.catch(() => {});
  const ready = once(other.stdout!, "data", { signal: AbortSignal.timeout(30_000) });
  await Promise.race([ready, gone.then(() => Promise.reject(new Error("It ended before it had them.")))]);

  const began = Date.now();
  await assert.rejects(take(), /app\/Preferences can't be copied\. \(EBUSY/);
  assert.ok(Date.now() - began < 20_000, "it gives up");
  assert.deepEqual(
    readdirSync(into).map((id) => existsSync(join(into, id, MANIFEST))),
    [false],
    "what it had begun isn't a checkpoint",
  );
  const release = setTimeout(() => other.stdin!.write("\n"), 700);
  a.scope.after(() => clearTimeout(release));
  const { manifest, ...c } = await take();
  assert.equal(other.exitCode, null, "the other program still has LOCK");
  assert.equal(await verifyCheckpoint(c), null);
  assert.deepEqual(
    Object.keys(manifest.files).filter((f) => /^app\/|LOCK/.test(f)),
    ["app/Preferences", "app/Session Storage/CURRENT", "claude-channel/LOCK"],
  );
  assert.ok(existsSync(join(storage, "LOCK")), "it is left where it is");
  other.stdin!.end("\n");
  await gone;
});

test("only what may be over in a moment is waited for", () => {
  const error = (code: string) => Object.assign(new Error(code), { code });
  assert.deepEqual(
    ["EBUSY", "EPERM", "EACCES", "ENOENT", "ENOSPC", "EIO", "EROFS"].map((code) => passes(error(code))),
    [true, true, true, true, false, false, false],
  );
});
