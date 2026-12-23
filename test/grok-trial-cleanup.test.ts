import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Windows PowerShell started from PowerShell 7 inherits a module path it cannot use. Without one it finds its own.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"));

// The account cleanup for the supervised Grok trial is a PowerShell script. Its own tests replace every
// reader of the system and write only inside a temporary folder.
test("the trial account cleanup keeps unknown readings unknown and writes its mark anew", { skip: process.platform !== "win32", timeout: 120_000 }, () => {
  const tests = fileURLToPath(new URL("../experiments/grok-acp/cleanup-account.test.ps1", import.meta.url));
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", tests], {
    encoding: "utf8",
    windowsHide: true,
    env,
  });
  const lines = run.stdout.split(/\r?\n/);
  assert.deepEqual(
    lines.filter((line) => line.startsWith("FAIL")),
    [],
  );
  assert.equal(run.status, 0, run.stderr);
  assert.ok(lines.includes("all cleanup-account tests passed"));
  assert.ok(lines.filter((line) => line.startsWith("ok - ")).length >= 60);
});

test("the sign-in file inspection is read-only and shows no contents", { skip: process.platform !== "win32", timeout: 120_000 }, () => {
  const tests = fileURLToPath(new URL("../experiments/grok-acp/inspect-signin-file.test.ps1", import.meta.url));
  const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", tests], {
    encoding: "utf8",
    windowsHide: true,
    env,
  });
  const lines = run.stdout.split(/\r?\n/);
  assert.deepEqual(
    lines.filter((line) => line.startsWith("FAIL")),
    [],
  );
  assert.equal(run.status, 0, run.stderr);
  assert.ok(lines.includes("all inspect-signin-file tests passed"));
  assert.ok(lines.filter((line) => line.startsWith("ok - ")).length >= 50);
});
