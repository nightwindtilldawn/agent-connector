import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { Registry } from "../src/registry/registry.ts";

function ledger(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ac-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const file = join(dir, "ledger.db");
  function child(source: string, ...args: string[]) {
    const result = execFileSync(process.execPath, ["--input-type=module", "--eval", source, ...args], {
      cwd: new URL("../", import.meta.url),
      env: { SystemRoot: process.env.SystemRoot, AGENT_CONNECTOR_DATA: dir, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir },
      windowsHide: true,
      timeout: 15000,
      encoding: "utf8",
    });
    return JSON.parse(result);
  }
  return { child, file };
}

test("a move, signer failure and reinstall retire identical unversioned images across restarts", (t) => {
  const { child, file } = ledger(t);
  openDb(file).close();
  for (const channel of ["grok-standalone", "codex-native"]) {
    const run = (folder: string, signer = "original") =>
      child(
        `
 import {openDb} from "./src/db.ts";
 import {inspectClient} from "./src/client-compatibility.ts";
 import {versionFixture} from "./test/fixtures/version-client.ts";
 import {join} from "node:path";
 const [,channel,folder,signer]=process.argv;
 const {adapter,checks,machine}=versionFixture(channel,"");
 const db=openDb(join(process.env.AGENT_CONNECTOR_DATA,"ledger.db"));
 adapter.locate=async()=>join("C:/",folder,adapter.binary);
 const measure=checks.measure;
 if(signer!=="original")checks.measure=(path,use)=>measure(path,img=>use({...img,publisher:signer}));
 const result=await inspectClient(db,adapter,AbortSignal.timeout(5000),undefined,checks).then(r=>r.fileVersion,()=>"refused");
 db.close();
 console.log(JSON.stringify([result,machine.stages,machine.probes]));
 `,
        channel,
        folder,
        signer,
      );
    assert.deepEqual(run("old"), [null, 1, 0]);
    assert.deepEqual(run("old"), [null, 0, 0]);
    assert.deepEqual(run("new"), [null, 1, 0]);
    assert.deepEqual(run("new", "unexpected"), ["refused", 0, 0]);
    assert.deepEqual(run("new"), [null, 1, 0]);
  }
});

test("diagnostic evidence, selective expiry, opposition and downgrade protection survive process restarts", (t) => {
  const { child, file } = ledger(t);
  const run = (version: string, letter: string, day: number) =>
    child(
      `
    import { join } from "node:path";
    import { openDb } from "./src/db.ts";
    import { DiagnosticLifecycle } from "./src/diagnostics.ts";
    const [,harnessVersion, letter, day] = process.argv;
    const db = openDb(join(process.env.AGENT_CONNECTOR_DATA, "ledger.db"));
    const lifecycle = new DiagnosticLifecycle(db, () => Number(day) * 86400000);
    const calls = [];
    const profile = { provider: "Claude Code", harness: "claude-native", installation: "fixture", id: "test",
      installationIdentity: "file", harnessVersion, build: letter.repeat(64), executionEnvironment: "fixture",
      configuration: "empty", destination: "local", disclosure: "none" };
    try {
      const result = await lifecycle.refresh({ profile, current: () => true, checks: ["account-status", "quota-read"].map(operation => ({
        operation, contract: "test/1", run: async () => { calls.push(operation); return true; },
      })) });
      console.log(JSON.stringify([result("account-status"), result("quota-read"), calls]));
    } catch (error) {
      if (!error.message.includes("requires review")) throw error;
      console.log(JSON.stringify(["refused", calls]));
    } finally {
      db.close();
    }
    `,
      version,
      letter,
      String(day),
    );
  const fresh = [true, true, ["account-status", "quota-read"]];
  assert.deepEqual(run("2.1.352", "a", 1), fresh);
  assert.deepEqual(run("2.1.352", "a", 2), [true, true, []]);
  const db = openDb(file);
  try {
    const registry = new Registry(db, { now: () => 3 * 86400000 });
    const quota = registry.list({ kind: "route-capability" }).find((q) => registry.history(q)[0].source.id === "isolated/quota-read/1");
    assert.ok(quota);
    registry.observe({ ...quota, value: false, source: { kind: "qualification", id: "opposition" }, validUntil: 5 * 86400000 });
  } finally {
    db.close();
  }
  assert.deepEqual(run("2.1.352", "a", 4), [true, false, []]);
  assert.deepEqual(run("2.1.352", "a", 8), [true, false, ["account-status"]]);
  assert.deepEqual(run("2.1.353", "b", 9), fresh);
  assert.deepEqual(run("2.1.352", "a", 10), ["refused", []]);
  assert.deepEqual(run("2.1.353", "c", 11), ["refused", []]);
  assert.deepEqual(run("2.1.353", "b", 12), fresh);
});

test("operator version checks share the engine floor across process exits, passive reports remain disposable", (t) => {
  const { child, file } = ledger(t);
  const run = (channel: string, letter: string, output: string, mode = "version") =>
    child(
      `
    import { checkClient } from "./src/client-check.ts";
    import { versionFixture } from "./test/fixtures/version-client.ts";
    const [,channel, letter, output, mode] = process.argv;
    const { adapter, machine, checks } = versionFixture(channel, output);
    machine.sha = letter.repeat(64);
    const preview = await checkClient(adapter, AbortSignal.timeout(5000), undefined,checks);
    machine.stages=0;
    const result = await checkClient(adapter, AbortSignal.timeout(5000), mode === "passive" ? undefined : machine.sha, checks,preview.identity)
      .then(r => r.isolatedVersion, () => "refused");
    console.log(JSON.stringify([result, machine.probes, machine.stages]));
    `,
      channel,
      letter,
      output,
      mode,
    );
  const codex = "codex-native",
    grok = "grok-standalone";
  assert.deepEqual(run(codex, "a", "codex-cli 1.0.0", "passive"), [null, 0, 1]);
  assert.deepEqual(run(codex, "a", "codex-cli 1.0.0"), ["refused", 0, 0]);
  assert.ok(!existsSync(file));
  openDb(file).close();
  assert.deepEqual(run(codex, "a", "codex-cli 1.0.0"), ["1.0.0", 1, 1]);
  assert.deepEqual(run(codex, "a", "codex-cli 1.0.0"), ["1.0.0", 1, 0]);
  assert.deepEqual(run(codex, "b", "codex-cli 2.0.0"), ["2.0.0", 1, 1]);
  assert.deepEqual(run(codex, "a", "codex-cli 1.0.0"), ["refused", 1, 1]);
  assert.deepEqual(run(codex, "c", "codex-cli 2.0.0"), ["refused", 1, 1]);
  assert.deepEqual(run(grok, "a", "grok 1.0.0"), ["1.0.0", 1, 1]);
  assert.deepEqual(run(codex, "b", "codex-cli 2.0.0"), ["2.0.0", 1, 1]);
  assert.deepEqual(run(grok, "a", "codex-cli 1.0.0"), ["refused", 1, 0]);
  const db = openDb(file);
  try {
    const registry = new Registry(db);
    const versions = registry.list({ kind: "route-capability" }).filter((q) => q.scope.harness?.endsWith("/version"));
    assert.equal(versions.length, 5);
    for (const q of versions) {
      const [row] = registry.history(q);
      assert.equal(row.source.id, "isolated/isolated-version/1");
      assert.ok(row.evidence && row.validUntil && row.validUntil > row.fetchedAt);
    }
    assert.equal(registry.list({ kind: "account" }).length, 0);
  } finally {
    db.close();
  }
  assert.deepEqual(run(codex, "d", "codex-cli 2.1.0-alpha.3.11"), ["2.1.0-alpha.3.11", 1, 1]);
  assert.deepEqual(run(codex, "e", "codex-cli 2.1.0-alpha.3.9"), ["refused", 1, 1]);
  assert.deepEqual(run(codex, "a", "codex-cli 3.0.0"), ["refused", 1, 1]);
  assert.deepEqual(run(grok, "d", "grok 1.0.1 (012345abcdef)"), ["1.0.1+012345abcdef", 1, 1]);
  assert.deepEqual(run(grok, "e", "grok 1.0.1 (012345abcdef)"), ["refused", 1, 1]);
  assert.deepEqual(run(grok, "d", "grok 1.0.1 (000000000000)"), ["refused", 1, 1]);
});
