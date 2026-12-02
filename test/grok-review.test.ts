import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, realpathSync } from "node:fs";
import { ProcessEvidence } from "../src/live.ts";
import { setupGrokTls } from "./grok-tls-fixture.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manageGrok } from "../src/grok-install.ts";
import { grokExecutable } from "../src/agents/grok-presence.ts";
import { grokIntegration } from "../src/messaging/integrations/grok.ts";

test("Grok installer preserves existing TOML, handles interrupted installer locks and rejects ambiguous ownership", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grok-installer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  mkdirSync(home);
  const file = join(home, "config.toml");
  const run = (action: string, port = 54022) => manageGrok(action, undefined, home, dir, port);
  for (const toml of [
    '[ "mcp_servers" . "agent_connector" ]\nx=1',
    "mcp_servers.agent_connector = { x=1 }",
    "mcp_servers = { other = {} }",
    "[[mcp_servers]]",
    "bad = [",
  ]) {
    writeFileSync(file, toml);
    assert.throws(() => run("install"));
    assert.equal(readFileSync(file, "utf8"), toml);
    assert.equal(existsSync(join(dir, "grok-mcp-tls-key")), false);
  }
  const original = "\uFEFF[user]\r\nname = 'test'\r\n";
  writeFileSync(file, original);
  const lockFile = join(dir, "grok-install-lock.db");
  const held = new DatabaseSync(lockFile);
  held.exec("BEGIN IMMEDIATE");
  try {
    assert.throws(() => run("install"), /locked|busy/i);
    assert.equal(readFileSync(file, "utf8"), original);
  } finally {
    held.close();
  }
  const interrupted = spawnSync(process.execPath, [
    "-e",
    "const db=new(require('node:sqlite').DatabaseSync)(process.argv[1]);db.exec('BEGIN IMMEDIATE');process.exit(19)",
    lockFile,
  ]);
  assert.equal(interrupted.status, 19);
  for (const port of [NaN, 0, -1, 65536, 1.5]) assert.throws(() => run("install", port));
  await setupGrokTls(t, dir);
  run("install");
  assert.equal(readFileSync(file + ".agent-connector-backup", "utf8"), original);
  const installed = readFileSync(file, "utf8");
  writeFileSync(file, installed.replace("# <<<", "user_setting = 1\n# <<<"));
  assert.throws(() => run("remove"));
  assert.ok(existsSync(join(dir, "grok-mcp-tls-key")));
  writeFileSync(file, installed);
  run("remove");
  assert.equal(readFileSync(file, "utf8"), original);
  const oldKey = join(dir, "grok-mcp-key");
  writeFileSync(oldKey, "a".repeat(48));
  writeFileSync(file, installed.replace("https://", "http://").replace("grok-mcp-tls-key", "grok-mcp-key"));
  assert.match(run("status")!, /legacy/);
  run("install");
  assert.ok(!existsSync(oldKey));
  assert.notEqual(readFileSync(join(dir, "grok-mcp-tls-key"), "utf8").trim(), "a".repeat(48));
  assert.match(readFileSync(file, "utf8"), /https:/);
  run("remove");
  assert.equal(readFileSync(file, "utf8"), original);
});

test("bounded slow process checks serve twelve independent Grok sessions and retry temporary discovery failures", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grok-evidence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exe = join(dir, "grok.exe");
  writeFileSync(exe, "");
  assert.equal(grokExecutable(exe), realpathSync.native(exe));
  assert.equal(grokExecutable("", dir), realpathSync.native(exe));
  const rows = Array.from({ length: 12 }, (_, i) => ({
    pid: i + 1,
    session_id: "aaaaaaaa-0000-4000-8000-" + String(i).padStart(12, "0"),
    cwd: dir,
    opened_at: new Date(1000).toISOString(),
  }));
  writeFileSync(join(dir, "active_sessions.json"), JSON.stringify(rows));
  let peak = 0,
    active = 0,
    calls = 0,
    indexed = false;
  const identity = grokIntegration(
    () => (indexed ? dir : undefined),
    dir,
    new ProcessEvidence({
      isAlive: () => true,
      lookUp: async (pids) => {
        calls++;
        peak = Math.max(peak, ++active);
        await new Promise((done) => setTimeout(done, 200));
        active--;
        return new Map(pids.map((pid) => [pid, { start: "116444736005000000", path: exe }]));
      },
    }),
    () => exe,
  ).identity!;
  const contexts = rows.map((row) => ({ integration: "grok", meta: { grokSessionId: row.session_id } }));
  assert.ok("unavailable" in (await identity.resolve(contexts[0])));
  indexed = true;
  const resolved = await Promise.all(contexts.map((c) => identity.resolve(c)));
  assert.equal(peak, 1);
  assert.ok(calls < 12);
  await Promise.all(
    resolved.map(async (r, i) => {
      assert.ok(r.ok);
      assert.equal(await identity.stillMatches(r.principal, r.anchor, contexts[i]), true);
    }),
  );
});

test("Windows process evidence checks the running image against the configured executable", { skip: process.platform !== "win32" }, async (t) => {
  const original = process.env.AGENT_CONNECTOR_GROK_EXE;
  t.after(() => {
    if (original === undefined) delete process.env.AGENT_CONNECTOR_GROK_EXE;
    else process.env.AGENT_CONNECTOR_GROK_EXE = original;
  });
  process.env.AGENT_CONNECTOR_GROK_EXE = process.execPath;
  const shared = new ProcessEvidence();
  const processInfo = (await shared.get([process.pid])).get(process.pid);
  assert.ok(processInfo?.kind === "start" && processInfo.path);
  assert.equal(realpathSync.native(processInfo.path), grokExecutable());
  process.env.AGENT_CONNECTOR_GROK_EXE = process.env.ComSpec;
  assert.notEqual(realpathSync.native(processInfo.path), grokExecutable());
});
