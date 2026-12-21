import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join, basename, dirname } from "node:path";
import { writeFileSync, rmSync, ReadStream, WriteStream, existsSync, unlinkSync, rmdirSync } from "node:fs";
import { temporaryDirectory } from "../src/windows-installation.ts";
import { inspectClient, watchClients } from "../src/client-compatibility.ts";
import { sample } from "./fixtures/sample-client.ts";
import { checkStaging, isolatedCheck, withWindowsImage } from "../src/windows-check.ts";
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

for (const step of ["copy", "hash"])
  test("shutdown drains stalled " + step + " and removes staging before returning", { skip: process.platform !== "win32", timeout: 20000 }, async (t) => {
    const f = sample(t);
    const fixture = await temporaryDirectory("ac-stall-fixture-");
    const path = join(fixture.path, "sample.exe");
    t.after(() => {
      assert.ok(fixture.current());
      unlinkSync(path);
      rmdirSync(fixture.path);
    });
    writeFileSync(path, "synthetic only");
    f.machine.file = path;
    f.checks.stage = checkStaging;
    const earlyExit = Promise.withResolvers<never>();
    const opened = Promise.withResolvers<string>(),
      stalled = Promise.withResolvers<ReadStream>();
    const emit = WriteStream.prototype.emit;
    t.mock.method(WriteStream.prototype, "emit", function (this: WriteStream, event: string | symbol, ...args: unknown[]) {
      if (event === "open" && basename(String(this.path)) === "client.bin") opened.resolve(dirname(String(this.path)));
      return Reflect.apply(emit, this, [event, ...args]);
    });
    const read = ReadStream.prototype._read;
    t.mock.method(ReadStream.prototype, "_read", function (this: ReadStream, n: number) {
      if (String(this.path) === path ? step === "copy" : step === "hash" && basename(String(this.path)) === "client.bin") {
        stalled.resolve(this);
        return;
      }
      return read.call(this, n);
    });
    const stop = watchClients(
      f.db,
      [f.adapter],
      (db, a, signal) =>
        inspectClient(db, a, signal, undefined, f.checks).then(
          (report) => {
            earlyExit.reject(Error("Staging returned before the deliberate stall"));
            return report;
          },
          (error) => {
            if (!signal.aborted) earlyExit.reject(error);
            throw error;
          },
        ),
      () => f.machine.id,
    );
    try {
      const [scratch, input] = await Promise.race([Promise.all([opened.promise, stalled.promise]), earlyExit.promise]);
      assert.ok(existsSync(scratch));
      const start = Date.now();
      await stop();
      assert.ok(Date.now() - start < 4500);
      assert.ok(input.closed);
      assert.equal(existsSync(scratch), false);
      assert.equal(f.counts.runs, 0);
      assert.deepEqual(
        f.registry.list({ kind: "route-capability" }).map((q) => f.registry.history(q)[0].source.id),
        ["isolated/image-x64/1"],
      );
    } finally {
      await stop();
    }
  });
