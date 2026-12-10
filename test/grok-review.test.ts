import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, realpathSync, renameSync } from "node:fs";
import { ProcessEvidence } from "../src/live.ts";
import { setupGrokTls } from "./grok-tls-fixture.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installationFile, manageGrok } from "../src/grok-install.ts";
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

test("Grok installer recognizes its entry after Grok rewrites config.toml without the markers", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grok-rewrite-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  mkdirSync(home);
  const file = join(home, "config.toml");
  const keyFile = join(dir, "grok-mcp-tls-key");
  const run = (action: string) => manageGrok(action, undefined, home, dir, 54023);
  await setupGrokTls(t, dir);
  const original = '[cli]\nauto_update = true\n\n[privacy]\nprivacy_banner_acked = "2026-11-29T01:11:53Z"\n';
  // What Grok 1.0.106 wrote after Shift+Tab saved the permission mode: our tables, unmarked, then its own setting.
  const entry = (extra = "") =>
    `\n[mcp_servers.agent_connector]\nurl = "https://127.0.0.1:54023/mcp/grok"\nbearer_token_file = '${keyFile}'\n${extra}\n[mcp_servers.agent_connector.headers]\nx-mcp-session-id = "{{session_id}}"\n`;
  const ui = '\n[ui]\npermission_mode = "ask"\n';
  writeFileSync(file, original);
  run("install");
  const key = readFileSync(keyFile, "utf8");
  writeFileSync(file, original + entry() + ui);
  assert.match(run("status")!, /rewrote/);
  run("rotate");
  assert.notEqual(readFileSync(keyFile, "utf8"), key, "rotation works on the rewritten entry");
  // Install restores the markers and keeps Grok's own setting and the credential.
  const rotated = readFileSync(keyFile, "utf8");
  run("install");
  const restored = readFileSync(file, "utf8");
  assert.match(restored, /# >>> Agent Connector Grok MCP/);
  assert.match(restored, /permission_mode = "ask"/);
  assert.equal(readFileSync(keyFile, "utf8"), rotated);
  assert.match(run("status")!, /^installed; each session must bind$/);
  // Remove takes out exactly our tables, wherever they sit, and the credential.
  writeFileSync(file, original + entry() + ui);
  run("remove");
  assert.equal(readFileSync(file, "utf8"), original + ui);
  assert.equal(existsSync(keyFile), false);
  assert.equal(run("status"), "not installed");
  run("install");
  writeFileSync(file, original + entry());
  run("remove");
  assert.equal(readFileSync(file, "utf8"), original, "a trailing entry leaves no blank lines behind");
  // A comment before the next table explains that table: removing and reinstalling keep it.
  const note = '\n# Ask before each tool on this machine.\n[ui]\npermission_mode = "ask"\n';
  run("install");
  writeFileSync(file, original + entry() + note);
  run("install");
  assert.match(readFileSync(file, "utf8"), /# Ask before each tool on this machine\.\n\[ui\]/);
  writeFileSync(file, original + entry() + note);
  run("remove");
  assert.equal(readFileSync(file, "utf8"), original + note);
  // A byte-order mark before our tables (the first thing in the file) stays, and the tables still go.
  run("install");
  writeFileSync(file, "\uFEFF" + entry().slice(1) + ui);
  run("remove");
  assert.equal(readFileSync(file, "utf8"), "\uFEFF" + ui.slice(1));
  // Our exact shape without this data folder's installation record (written by hand, or by another data folder)
  // is never adopted: status says so, remove and install refuse, and nothing changes.
  const elsewhere = join(dir, "elsewhere", "config.toml");
  mkdirSync(join(dir, "elsewhere"));
  writeFileSync(elsewhere, "");
  for (const record of [
    null,
    { config: realpathSync.native(elsewhere), url: "https://127.0.0.1:54023/mcp/grok" },
    { config: realpathSync.native(file), url: "https://127.0.0.1:54024/mcp/grok" },
  ]) {
    rmSync(installationFile(dir), { force: true });
    if (record) writeFileSync(installationFile(dir), JSON.stringify({ schema: "grok-installation/1", installations: [record] }));
    writeFileSync(file, original + entry() + ui);
    writeFileSync(keyFile, "k".repeat(48));
    assert.match(run("status")!, /^not managed: .*no record of installing it/);
    assert.throws(() => run("remove"), /Remove that entry .* by hand/);
    assert.throws(() => run("install"), /Remove that entry .* by hand/);
    assert.equal(readFileSync(file, "utf8"), original + entry() + ui);
    assert.ok(existsSync(keyFile), "the credential stays too");
  }
  // A port install can't write isn't our shape at all.
  writeFileSync(file, original + entry().replace(":54023/", ":99999/"));
  assert.equal(run("status"), "not installed");
  writeFileSync(file, original);
  run("remove");
  rmSync(installationFile(dir), { force: true });
  // An entry that differs from ours in any way is someone else's: never adopted or removed.
  run("install");
  for (const foreign of [entry("enabled = false\n"), entry().replace(keyFile, join(dir, "other-key")), entry().replace("{{session_id}}", "fixed")]) {
    writeFileSync(file, original + foreign);
    assert.equal(run("status"), "not installed");
    assert.throws(() => run("install"), /Unmanaged MCP entry already exists/);
    run("remove");
    assert.equal(readFileSync(file, "utf8"), original + foreign);
  }
});

test("one data folder installed into several Grok homes: each home's record and the shared credential survive the others", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grok-homes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await setupGrokTls(t, dir);
  const keyFile = join(dir, "grok-mcp-tls-key");
  const homeA = join(dir, "home-a");
  const homeB = join(dir, "home-b");
  for (const h of [homeA, homeB]) mkdirSync(h);
  const run = (action: string, home: string) => manageGrok(action, undefined, home, dir, 54025);
  const unmark = (home: string) => {
    const f = join(home, "config.toml");
    writeFileSync(f, readFileSync(f, "utf8").replace(/^# (?:>>>|<<<) Agent Connector Grok MCP\r?\n/gm, ""));
  };
  run("install", homeA);
  unmark(homeA);
  assert.match(run("status", homeA)!, /rewrote/);
  // Remove against a home with nothing installed: A's record and the credential stay.
  assert.match(run("remove", homeB)!, /Kept the credential: it is still installed in /);
  assert.match(run("status", homeA)!, /rewrote/);
  assert.ok(existsSync(keyFile));
  // Install and remove in B leave A recognized.
  run("install", homeB);
  unmark(homeB);
  assert.match(run("status", homeA)!, /rewrote/);
  assert.match(run("status", homeB)!, /rewrote/);
  run("remove", homeB);
  assert.equal(run("status", homeB), "not installed");
  assert.match(run("status", homeA)!, /rewrote/);
  assert.ok(existsSync(keyFile), "A still uses the credential");
  // Another spelling of A's home (case, on Windows) is the same file.
  if (process.platform === "win32") assert.match(run("status", homeA.toUpperCase())!, /rewrote/);
  // The same relative spelling from two folders names two files.
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  process.chdir(join(homeA, ".."));
  assert.match(run("status", "home-a")!, /rewrote/);
  mkdirSync(join(homeB, "home-a"));
  writeFileSync(join(homeB, "home-a", "config.toml"), readFileSync(join(homeA, "config.toml")));
  process.chdir(homeB);
  assert.match(run("status", "home-a")!, /^not managed: /, "a copy elsewhere isn't A's installation");
  process.chdir(cwd);
  // A home that is absent for now keeps its entry and the credential through a change elsewhere.
  renameSync(homeA, homeA + "-away");
  assert.match(run("remove", homeB)!, /still installed in .*home-a/);
  renameSync(homeA + "-away", homeA);
  assert.match(run("status", homeA)!, /rewrote/);
  assert.ok(existsSync(keyFile));
  // A record that is there but can't be read stops every change; status still reads a marked installation.
  run("install", homeB);
  const record = readFileSync(installationFile(dir), "utf8");
  for (const broken of ["{", JSON.stringify({ schema: "grok-installation/1", installations: [{ config: 1 }] }), JSON.stringify({ schema: "other" })]) {
    writeFileSync(installationFile(dir), broken);
    const bConfig = readFileSync(join(homeB, "config.toml"), "utf8");
    for (const action of ["remove", "install"]) assert.throws(() => run(action, homeB), /Can't read the Grok installation record .*Nothing was changed/);
    assert.throws(() => run("status", homeA), /Can't read the Grok installation record/);
    assert.equal(run("status", homeB), "installed; each session must bind");
    assert.equal(readFileSync(installationFile(dir), "utf8"), broken);
    assert.equal(readFileSync(join(homeB, "config.toml"), "utf8"), bConfig);
    assert.ok(existsSync(keyFile));
  }
  writeFileSync(installationFile(dir), record);
  // A home that is gone for good is removed by its path; A keeps the credential.
  rmSync(homeB, { recursive: true, force: true });
  assert.match(run("remove", homeB)!, /still installed in .*home-a/);
  assert.ok(!readFileSync(installationFile(dir), "utf8").includes("home-b"));
  assert.match(run("status", homeA)!, /rewrote/);
  // The last installation's removal discards the credential and the record.
  run("remove", homeA);
  assert.equal(run("status", homeA), "not installed");
  assert.equal(existsSync(keyFile), false);
  assert.equal(existsSync(installationFile(dir)), false);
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
