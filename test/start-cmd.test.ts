import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync, unlinkSync } from "node:fs";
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
  // The installer is called, so returns to the launcher. Preparation transfers control to this
  // stub without CALL so a successful check also ends here. No executable is launched.
  writeFileSync(
    join(dir, "node.cmd"),
    [
      "@echo off",
      'if /i "%~nx1"=="prepare.mjs" (echo Reached preparation & exit /b 0)',
      'if /i not "%~nx1"=="install.js" exit /b 9',
      "echo Electron installer",
      "if not defined SKIP_BINARY type nul > node_modules\\electron\\dist\\electron.exe",
      "exit /b 0",
    ].join("\r\n"),
  );
  const run = (badSource = false, skipBinary = false) => {
    const result = spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", "start.cmd"], {
      cwd: dir,
      env: { SystemRoot: process.env.SystemRoot, PATH: dir, PATHEXT: ".CMD", BAD_SOURCE: badSource ? "1" : "", SKIP_BINARY: skipBinary ? "1" : "" },
      windowsHide: true,
      encoding: "utf8",
      timeout: 5000,
      input: "\r\n",
    });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout, /^npm (?:install|ci)/m);
    if (!skipBinary) assert.match(result.stdout, /^npm run build:web/m);
    return result;
  };
  for (const name of ["lowlight", "mermaid"]) {
    const stale = run();
    assert.equal(stale.status, 1);
    assert.ok(stale.stdout.includes("Missing " + name));
    assert.match(stale.stdout, /If .*package-lock\.json.*quit Agent Connector.*npm ci/);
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

  // After npm ci, Electron 45 supplies install.js but hasn't fetched its own binary yet.
  unlinkSync(join(modules, "electron", "dist", "electron.exe"));
  writeFileSync(join(modules, "electron", "install.js"), "");
  const skipped = run(false, true);
  assert.equal(skipped.status, 1);
  assert.match(skipped.stdout, /Electron installer/);
  assert.doesNotMatch(skipped.stdout, /Reached preparation/);
  const restored = run();
  assert.equal(restored.status, 0);
  assert.match(restored.stdout, /Electron installer.*Reached preparation/s);
  assert.doesNotMatch(run().stdout, /Electron installer/);
});
