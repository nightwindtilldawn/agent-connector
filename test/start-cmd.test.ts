import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { tempDir } from "./temp-dir.ts";

test("start.cmd explains lockfile recovery after a failed build without installing over an existing checkout", { skip: process.platform !== "win32" }, (t) => {
  const dir = tempDir(t, "ac-start-");
  copyFileSync(join(import.meta.dirname, "..", "start.cmd"), join(dir, "start.cmd"));
  // Both versions have Electron. Only the newer inventory has the packages used for rich text.
  const modules = join(dir, "node_modules");
  mkdirSync(join(modules, "electron", "dist"), { recursive: true });
  writeFileSync(join(modules, "electron", "dist", "electron.exe"), "");
  writeFileSync(
    join(dir, "npm.cmd"),
    [
      "@echo off",
      "echo npm %*",
      'if not "%*"=="run build:web" exit /b 9',
      "if not exist node_modules\\lowlight (echo Missing lowlight & exit /b 1)",
      "if not exist node_modules\\mermaid (echo Missing mermaid & exit /b 1)",
      "if defined BAD_SOURCE (echo Syntax error & exit /b 1)",
      "exit /b 0",
    ].join("\r\n"),
  );
  // Stop at the preparation step. Neither npm nor Electron can run on this PATH.
  writeFileSync(join(dir, "node.cmd"), "@echo Reached preparation\r\n@exit /b 0\r\n");
  const run = (badSource = false) => {
    const result = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "start.cmd"], {
      cwd: dir,
      env: { SystemRoot: process.env.SystemRoot, PATH: dir, PATHEXT: ".CMD", BAD_SOURCE: badSource ? "1" : "" },
      windowsHide: true,
      encoding: "utf8",
      timeout: 5000,
      input: "\r\n",
    });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout, /^npm (?:install|ci)/m);
    assert.match(result.stdout, /^npm run build:web/m);
    return result;
  };
  for (const name of ["lowlight", "mermaid"]) {
    const stale = run();
    assert.equal(stale.status, 1);
    assert.ok(stale.stdout.includes("Missing " + name));
    assert.match(stale.stdout, /If .*package-lock\.json.*npm ci/);
    assert.doesNotMatch(stale.stdout, /Reached preparation/);
    mkdirSync(join(modules, name));
  }
  const current = run();
  assert.equal(current.status, 0);
  assert.match(current.stdout, /Reached preparation/);
  assert.doesNotMatch(current.stdout, /npm ci/);
  const unrelated = run(true);
  assert.equal(unrelated.status, 1);
  assert.match(unrelated.stdout, /Syntax error/);
  assert.doesNotMatch(unrelated.stdout, /Reached preparation/);
});
