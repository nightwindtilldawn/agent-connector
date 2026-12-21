import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { writeFileSync, rmSync } from "node:fs";
import { temporaryDirectory } from "../src/windows-installation.ts";
import { isolatedCheck, withWindowsImage } from "../src/windows-check.ts";
import { fileSha256 } from "../src/knowledge/qualified-builds.ts";
import { diagnosticEnvironment } from "../src/agents/claude-diagnostics.ts";
import { inspectGrok } from "../experiments/grok-acp/inspect-installation.mjs";

const windows = { skip: process.platform !== "win32" };
test("Grok passive measurement is never a release or a qualification", windows, async () => {
  const path = "C:\\example\\grok.exe";
  const report = await inspectGrok(path, async (exe, use) =>
    use({ exe, sha256: "c".repeat(64), publisher: "synthetic", product: "fixture", version: "1.2.3", identity: "opaque", current: () => true }),
  );
  assert.equal(report.qualified, false);
  assert.equal(Object.hasOwn(report, "exe"), false);
  await assert.rejects(inspectGrok("grok.exe"));
});

test("Windows checks refuse unsigned discovery and use an isolated, bounded native job for scripted probes", windows, async (t) => {
  const dir = await temporaryDirectory("ac-check-test-");
  t.after(() => {
    if (dir.current()) rmSync(dir.path, { recursive: true, maxRetries: 3 });
  });
  const exe = join(dir.path, "client.exe");
  const source = join(dir.path, "client.cs");
  writeFileSync(
    source,
    String.raw`
using System;
class Check {
 static int Main(string[] args){
   if (Environment.GetEnvironmentVariable("CLAUDE_CONFIG_DIR") == null) return 2;
   if (args[0] == "large") { Console.WriteLine(new string('x',70000)); return 0; }
   if (args.Length != 3 || args[1] != "" || args[2] != "{\"tools\":[]}") return 3;
   Console.WriteLine(Console.ReadLine());
   return 1;
 }
}`,
  );
  execFileSync(join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"), ["/nologo", "/platform:x64", "/out:" + exe, source], {
    windowsHide: true,
  });
  let admitted = false;
  await assert.rejects(
    withWindowsImage(exe, async () => {
      admitted = true;
    }),
  );
  assert.equal(admitted, false);
  const image = { exe, current: () => true, sha256: await fileSha256(exe), identity: "synthetic", publisher: "fixture", product: "fixture", version: "1.0.0" };
  const result = await isolatedCheck(image, diagnosticEnvironment, ["status", "", '{"tools":[]}'], "control");
  assert.equal(result.code, 1);
  assert.equal(result.output.trim(), "control");
  await assert.rejects(isolatedCheck(image, diagnosticEnvironment, ["large"]));
  await assert.rejects(isolatedCheck({ ...image, sha256: "0".repeat(64) }, diagnosticEnvironment, ["status"]));
});
