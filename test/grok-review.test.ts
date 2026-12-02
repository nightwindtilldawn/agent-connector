import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { manageGrok } from "../src/grok-install.ts";
import { grokExecutable, grokProcessStarts } from "../src/agents/grok-presence.ts";
import { grokIntegration } from "../src/messaging/integrations/grok.ts";

test("Grok installer preserves existing TOML, handles interrupted installer locks and rejects ambiguous ownership", (t) => {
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
    assert.equal(existsSync(join(dir, "grok-mcp-key")), false);
  }
  const original = "[user]\r\nname = 'test'\r\n";
  writeFileSync(file, original);
  writeFileSync(join(dir, "grok-install.lock"), "");
  for (const port of [NaN, 0, -1, 65536, 1.5]) assert.throws(() => run("install", port));
  run("install");
  assert.equal(readFileSync(file + ".agent-connector-backup", "utf8"), original);
  const installed = readFileSync(file, "utf8");
  writeFileSync(file, installed.replace("# <<<", "user_setting = 1\n# <<<"));
  assert.throws(() => run("remove"));
  assert.ok(existsSync(join(dir, "grok-mcp-key")));
  writeFileSync(file, installed);
  run("remove");
  assert.equal(readFileSync(file, "utf8"), original);
});

test("bounded slow process checks serve twelve independent Grok sessions and retry temporary discovery failures", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grok-evidence-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const exe = join(dir, "grok.exe");
  writeFileSync(exe, "");
  assert.equal(grokExecutable(exe), realpathSync.native(exe).toLowerCase());
  assert.equal(grokExecutable("", dir), realpathSync.native(exe).toLowerCase());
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
    async () => {
      calls++;
      peak = Math.max(peak, ++active);
      await new Promise((done) => setTimeout(done, 200));
      active--;
      return 500;
    },
  ).identity!;
  const contexts = rows.map((row) => ({ integration: "grok", meta: { grokSessionId: row.session_id } }));
  await assert.rejects(identity.resolve(contexts[0]), /Retry/);
  indexed = true;
  const resolved = await Promise.all(contexts.map((c) => identity.resolve(c)));
  assert.equal(peak, 4);
  assert.equal(calls, 13);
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
  const starts = await grokProcessStarts([process.pid], "");
  assert.ok(starts.get(process.pid));
  process.env.AGENT_CONNECTOR_GROK_EXE = process.env.ComSpec;
  assert.equal((await grokProcessStarts([process.pid], "")).size, 0);
});
