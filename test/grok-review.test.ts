import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, realpathSync, renameSync } from "node:fs";
import { lookUpStartTimesAsync, ProcessEvidence } from "../src/live.ts";
import { setupGrokTls } from "./grok-tls-fixture.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { grokInstalledAt, installationFile, manageGrok } from "../src/grok-install.ts";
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

test("the Grok installation record keeps the time an entry was first written", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grok-installed-at-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  mkdirSync(home);
  const file = join(home, "config.toml");
  const keyFile = join(dir, "grok-mcp-tls-key");
  await setupGrokTls(t, dir);
  const run = (action: string, now: number, port = 54025) => manageGrok(action, undefined, home, dir, port, now);
  const url = (port: number) => `https://127.0.0.1:${port}/mcp/grok`;
  const record = (entry: object) => writeFileSync(installationFile(dir), JSON.stringify({ schema: "grok-installation/1", installations: [entry] }));
  assert.equal(grokInstalledAt(home, dir), undefined, "nothing is installed");
  assert.match(run("install", 1000)!, /open a new Grok session/);
  assert.equal(grokInstalledAt(home, dir), 1000);
  // Installing over the same entry keeps its first time: sessions opened since then loaded it.
  run("install", 2000);
  assert.equal(grokInstalledAt(home, dir), 1000);
  // Grok's rewrite drops the markers (E15). The adopted entry is the same installation.
  writeFileSync(
    file,
    `[mcp_servers.agent_connector]\nurl = "${url(54025)}"\nbearer_token_file = '${keyFile}'\n\n[mcp_servers.agent_connector.headers]\nx-mcp-session-id = "{{session_id}}"\n`,
  );
  assert.match(run("status", 0)!, /rewrote/);
  run("install", 3000);
  assert.equal(grokInstalledAt(home, dir), 1000);
  // Another URL is a new entry for every session that is open.
  run("install", 4000, 54026);
  assert.equal(grokInstalledAt(home, dir), 4000);
  // Removed and installed again: a new time. So is an entry whose block was taken out of the file by hand.
  run("remove", 5000, 54026);
  assert.equal(grokInstalledAt(home, dir), undefined);
  run("install", 6000, 54026);
  assert.equal(grokInstalledAt(home, dir), 6000);
  writeFileSync(file, "");
  run("install", 7000, 54026);
  assert.equal(grokInstalledAt(home, dir), 7000);
  // A record from before this field says nothing, and installing over its entry doesn't invent a time.
  record({ config: realpathSync.native(file), url: url(54026) });
  assert.equal(grokInstalledAt(home, dir), undefined);
  run("install", 8000, 54026);
  assert.equal(grokInstalledAt(home, dir), undefined);
  // Another home's installation says nothing about this one.
  assert.equal(grokInstalledAt(join(dir, "elsewhere"), dir), undefined);
  // A time that isn't one makes the record unreadable, as any other damage does: nothing is guessed or changed.
  record({ config: realpathSync.native(file), url: url(54026), installedAt: "yesterday" });
  assert.equal(grokInstalledAt(home, dir), undefined);
  assert.throws(() => run("install", 9000, 54026), /Can't read the Grok installation record/);
});

test("an open Grok session from before the installation is told to open a new one", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "grok-lifecycle-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const [earlier, later] = ["aaaaaaaa-0000-4000-8000-000000000001", "aaaaaaaa-0000-4000-8000-000000000002"];
  const rows = [
    { pid: 1, session_id: earlier, cwd: dir, opened_at: new Date(5000).toISOString() },
    { pid: 2, session_id: later, cwd: dir, opened_at: new Date(7000).toISOString() },
  ];
  writeFileSync(join(dir, "active_sessions.json"), JSON.stringify(rows));
  const footerWith = (installedAt: number | undefined) => {
    const footer = grokIntegration(
      () => dir,
      dir,
      undefined,
      () => join(dir, "grok.exe"),
      () => installedAt,
    ).workbench!.footer!;
    return (sessionId: string, state = "idle") => footer({ sessionId, state } as Parameters<typeof footer>[0]);
  };
  const installed = footerWith(6000);
  const old = installed(earlier);
  assert.equal(old?.kind, "readonly");
  assert.match(old!.title, /^Open a new session to use Agent Connector/);
  assert.ok(old?.kind === "readonly" && old.help?.some((part) => typeof part === "object" && part.code === "grok"));
  assert.equal(installed(later), undefined, "a session opened after the installation loaded the server");
  assert.equal(installed(earlier, "closed")?.kind, "ended", "an ended session keeps its own footer");
  assert.equal(installed("aaaaaaaa-0000-4000-8000-000000000009"), undefined, "a session the registry doesn't list");
  // Not installed, or installed at a time that isn't known: nothing is said about a session's age.
  assert.equal(footerWith(undefined)(earlier), undefined);
  // No registry to read: nothing is said, and nothing throws.
  rmSync(join(dir, "active_sessions.json"));
  assert.equal(footerWith(6000)(earlier), undefined);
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

test("Grok CLI windows behind one service stay distinct and a worker without a registry entry has no route", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "grok-daemon-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const exe = join(home, "grok.exe");
  writeFileSync(exe, "");
  const rows = ["first", "second"].map((name, i) => {
    const cwd = join(home, name);
    mkdirSync(cwd);
    return { pid: 101 + i, session_id: "aaaaaaaa-0000-4000-8000-00000000000" + i, cwd, opened_at: new Date(1000).toISOString() };
  });
  const file = join(home, "active_sessions.json");
  writeFileSync(file, JSON.stringify(rows));
  const evidence = new ProcessEvidence({
    isAlive: () => true,
    lookUp: async (pids) => new Map(pids.map((pid) => [pid, { start: "116444736005000000", path: exe }])),
  });
  const worker = "aaaaaaaa-0000-4000-8000-000000000009";
  const identity = grokIntegration(
    (id) => rows.find((r) => r.session_id === id)?.cwd ?? home,
    home,
    evidence,
    () => exe,
  ).identity!;
  const context = (id: string) => ({ integration: "grok", meta: { grokSessionId: id } });
  const [a, b] = rows.map((r) => context(r.session_id));
  const one = await identity.resolve(a),
    two = await identity.resolve(b);
  assert.ok(one.ok && two.ok);
  assert.equal(one.principal.trust, "routing");
  assert.notEqual(one.principal.workspace, two.principal.workspace);
  assert.equal(await identity.stillMatches(one.principal, one.anchor, b), false);
  assert.equal((await identity.resolve(context(worker))).ok, false);
  writeFileSync(file, JSON.stringify([rows[1]]));
  assert.notEqual(await identity.stillMatches(one.principal, one.anchor, a), true);
  assert.equal(await identity.stillMatches(two.principal, two.anchor, b), true);
});

test("Windows process evidence checks the running image against the configured executable", { skip: process.platform !== "win32" }, async (t) => {
  const original = process.env.AGENT_CONNECTOR_GROK_EXE;
  t.after(() => {
    if (original === undefined) delete process.env.AGENT_CONNECTOR_GROK_EXE;
    else process.env.AGENT_CONNECTOR_GROK_EXE = original;
  });
  process.env.AGENT_CONNECTOR_GROK_EXE = process.execPath;
  // This checks image identity, not the production deadline. Allow for cold
  // PowerShell startup under CI contention. live.test.ts covers timeouts.
  const shared = new ProcessEvidence({ lookUp: (pids) => lookUpStartTimesAsync(pids, 30_000) });
  const processInfo = (await shared.get([process.pid])).get(process.pid);
  assert.ok(processInfo?.kind === "start" && processInfo.path);
  assert.equal(realpathSync.native(processInfo.path), grokExecutable());
  process.env.AGENT_CONNECTOR_GROK_EXE = process.env.ComSpec;
  assert.notEqual(realpathSync.native(processInfo.path), grokExecutable());
});
