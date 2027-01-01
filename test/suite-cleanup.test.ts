import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

function probe(t: TestContext, code: string) {
  const parent = mkdtempSync(join(tmpdir(), "ac-probe-"));
  t.after(() => rmSync(parent, { recursive: true, force: true, maxRetries: 5 }));
  const keep = join(parent, "owner");
  writeFileSync(keep, "untouched");
  const result = spawnSync(process.execPath, ["test/run.ts", "-e", code], {
    env: { ...process.env, TEMP: parent, TMP: parent, TMPDIR: parent },
    encoding: "utf8",
    windowsHide: true,
    timeout: 45000,
  });
  assert.ifError(result.error);
  assert.deepEqual(readdirSync(parent), ["owner"]);
  assert.equal(readFileSync(keep, "utf8"), "untouched");
  return result;
}

test("the suite reports and reclaims scratch left by a failing child and preserves its exit status", (t) => {
  const result = probe(t, 'require("node:fs").writeFileSync(require("node:path").join(require("node:os").tmpdir(),"file"), "fixture"); process.exitCode = 7');
  assert.equal(result.status, 7, result.stderr);
  assert.match(result.stderr, /temporary entries left for parent: 1/);
});

test("a detached Windows child still belongs to its suite and fails an otherwise green run", { skip: process.platform !== "win32" }, (t) => {
  const result = probe(
    t,
    'const p=require("node:child_process").spawn(process.execPath,["-e","setTimeout(()=>{},20000)"],{detached:true,stdio:"ignore",windowsHide:true}); console.log(p.pid);p.unref()',
  );
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /1 live descendant/);
  const pid = Number(result.stdout.trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
