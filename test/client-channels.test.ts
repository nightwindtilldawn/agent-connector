import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, writeFileSync, rmSync, renameSync, linkSync, rmdirSync, symlinkSync } from "node:fs";
import { dirname, join, toNamespacedPath } from "node:path";
import { clientRequest } from "../src/client-check.ts";
import { atInstallation, inspectClient } from "../src/client-compatibility.ts";
import { clientAdapters } from "../src/agents/client-adapters.ts";
import { codexExecutable } from "../src/agents/codex-hook-review.ts";
import { antigravityDesktopServer, interactiveClaude, nativeCodexPath, onPath, standaloneGrok } from "../src/agents/native-locations.ts";
import { diagnosticPin, pinInstallation, temporaryDirectory } from "../src/windows-installation.ts";
import { discoverInstalledGrok } from "../src/grok-installed.ts";
import { grokExecutable } from "../src/agents/grok-presence.ts";
import { fileSha256 } from "../src/knowledge/qualified-builds.ts";
import { openDb } from "../src/db.ts";
import { versionFixture } from "./fixtures/version-client.ts";

const signal = new AbortController().signal;
const entry = (channel: string) => clientAdapters.find((a) => a.channel === channel)!;

test("the operator must select one supported channel, stable instance and exact identity", () => {
  const args = ["--isolated-version", "a".repeat(64), "b".repeat(64)];
  for (const channel of ["grok-native", "grok-unified", "claude-path", "claude-native"]) assert.equal(clientRequest([channel, ...args]), undefined);
  assert.equal(clientRequest(["codex-native", ...args.slice(0, 2)]), undefined);
  assert.equal(clientRequest(["codex-native", "--installation", "../x", "C:\\x\\codex.exe"]), undefined);
  const request = clientRequest(["codex-native", "--installation", "preview", "C:\\x\\codex.exe", ...args])!;
  assert.equal(request.selected[0].instance, "preview");
  assert.equal(request.identity, args[2]);
  assert.equal(atInstallation(entry("claude-native"), "copy", "C:\\test\\claude.exe").watchEnrolled, undefined);
});

test("Windows drive paths preserve Claude and Codex precedence across separator styles", { skip: process.platform !== "win32" }, async (t) => {
  const scratch = await temporaryDirectory("ac-drive-path-");
  const root = scratch.path;
  const env = process.env;
  t.after(() => {
    process.env = env;
    if (scratch.current()) rmSync(root, { recursive: true, force: true });
  });
  const first = join(root, "first client");
  const second = join(root, "second");
  const apps = join(root, "WindowsApps");
  for (const dir of [first, second, apps]) {
    mkdirSync(dir);
    for (const binary of ["claude.exe", "codex.exe"]) writeFileSync(join(dir, binary), "fixture");
  }
  const slash = (dir: string) => dir.replaceAll("\\", "/");
  process.env = { PATH: first + ";" + second };
  const pins = [interactiveClaude, codexExecutable].map((select) => pinInstallation(select));
  for (const dir of [slash(first), first.replace("\\", "/")]) {
    process.env.PATH = dir + ";" + second;
    assert.equal(await entry("claude-path").locate(signal), join(first, "claude.exe"));
    assert.equal(await entry("codex-native").locate(signal), join(first, "codex.exe"));
    assert.ok(pins.every((pin) => pin.current()));
  }
  process.env.PATH = slash(second) + ";" + first;
  assert.ok(pins.every((pin) => !pin.current()));
  assert.equal(interactiveClaude(), join(second, "claude.exe"));
  assert.equal(codexExecutable(), join(second, "codex.exe"));
  process.env.PATH = [slash(join(root, "missing")), slash(apps), second].join(";");
  assert.equal(nativeCodexPath(), undefined);
  assert.equal(nativeCodexPath(slash(join(first, "codex.exe"))), join(first, "codex.exe"));
  assert.equal(nativeCodexPath(toNamespacedPath(join(first, "codex.exe"))), undefined);
  assert.equal(
    codexExecutable(slash(join(apps, "codex.exe")), () => ""),
    null,
  );
  for (const unsupported of [first.slice(2), toNamespacedPath(first), ".", "C:relative", slash(join(root, "missing"))])
    assert.equal(onPath("claude.exe", unsupported), undefined);
});

test("Antigravity Desktop is found under the letter case on disk, and a redirected folder is still refused", {
  skip: process.platform !== "win32",
}, async (t) => {
  const scratch = await temporaryDirectory("ac-letter-case-");
  const root = scratch.path;
  const previous = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = root;
  t.after(() => {
    if (previous === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previous;
    if (scratch.current()) rmSync(root, { recursive: true, force: true });
  });
  const programs = join(root, "Programs");
  const server = (folder: string) => join(programs, folder, "resources", "bin", "language_server.exe");
  const desktop = entry("antigravity-desktop");
  assert.equal(await desktop.locate(signal), undefined);

  // As found on an installed copy: the folder is in small letters.
  mkdirSync(dirname(server("antigravity")), { recursive: true });
  writeFileSync(server("antigravity"), "synthetic, never executed");
  assert.equal(await desktop.locate(signal), server("antigravity"));
  const pin = pinInstallation(antigravityDesktopServer);
  assert.equal(pin.exe, server("antigravity"));
  assert.ok(pin.current());
  assert.ok((await diagnosticPin(dirname(pin.exe), signal)).current());

  // The same files reached through a link, whatever the link's letter case.
  renameSync(join(programs, "antigravity"), join(programs, "elsewhere"));
  assert.ok(!pin.current());
  for (const link of ["Antigravity", "antigravity"]) {
    symlinkSync(join(programs, "elsewhere"), join(programs, link), "junction");
    const path = (await desktop.locate(signal))!;
    assert.ok(!path.includes("elsewhere"));
    assert.throws(() => pinInstallation(antigravityDesktopServer), /Unverified native selection/);
    await assert.rejects(diagnosticPin(dirname(path), signal), /Unqualified native directory/);
    assert.ok(!pin.current());
    rmdirSync(join(programs, link));
  }
});

test("changed PATH invalidates selection for all three clients while original files remain", { skip: process.platform !== "win32" }, async (t) => {
  // Qualify the scratch volume before replacing PATH. On a cold Windows
  // runner the first OS volume query can time out under parallel load.
  const scratch = await temporaryDirectory("ac-channels-").catch(() => temporaryDirectory("ac-channels-"));
  const root = scratch.path;
  const env = process.env;
  process.env = { PATH: "" };
  t.after(() => {
    process.env = env;
    if (scratch.current()) rmSync(root, { recursive: true, force: true });
  });
  const [a, b] = ["a", "b"].map((name) => join(root, name));
  for (const dir of [a, b]) {
    mkdirSync(dir);
    for (const name of ["grok", "claude", "codex"]) writeFileSync(join(dir, name + ".exe"), "synthetic");
  }
  process.env.PATH = a + ";" + b;
  const channels = ["codex-native", "grok-standalone", "claude-path"].map(entry);
  const pins = [codexExecutable, standaloneGrok, interactiveClaude].map((fn) => pinInstallation(fn));
  for (const [i, pin] of pins.entries()) assert.equal(await channels[i].locate(signal), pin.exe);
  const unified = entry("grok-unified");
  assert.equal(await unified.locate(signal), undefined);
  const other = join(b, "grok.exe");
  process.env.AGENT_CONNECTOR_GROK_ACP_EXE = other;
  assert.equal(await unified.locate(signal), other);
  assert.equal(unified.conflicts!(other, pinInstallation(() => other).file), false);
  const alias = join(root, "grok.exe");
  linkSync(pins[1].exe, alias);
  assert.equal(unified.conflicts!(alias, pins[1].file), true);
  const digest = await fileSha256(other);
  assert.equal(await discoverInstalledGrok(alias, digest), undefined);
  const selected = await discoverInstalledGrok(other, digest);
  assert.equal(selected?.executable, other);
  assert.equal(selected?.current(), true);
  process.env.PATH = b + ";" + a;
  for (const [i, pin] of pins.entries()) {
    assert.equal(pin.current(), false);
    assert.notEqual(await channels[i].locate(signal), pin.exe);
  }
  assert.equal(unified.conflicts!(other, pinInstallation(() => other).file), true);
  assert.equal(selected?.current(), false);
  assert.equal(await discoverInstalledGrok(other, digest), undefined);
  // The ordinary Windows launcher also accepts slash-separated drive paths.
  process.env.PATH = b.replaceAll("\\", "/") + ";" + a;
  assert.equal(grokExecutable(), other);
  assert.equal(unified.conflicts!(other, pinInstallation(() => other).file), true);
  assert.equal(selected?.current(), false);
  assert.equal(await discoverInstalledGrok(other, digest), undefined);
  process.env.PATH = toNamespacedPath(b) + ";" + a;
  assert.equal(grokExecutable(), other);
  assert.equal(standaloneGrok(), undefined);
  assert.equal(selected?.current(), false);
  process.env.PATH = a + ";" + b;
  process.env.AGENT_CONNECTOR_GROK_EXE = toNamespacedPath(other);
  assert.equal(grokExecutable(), other);
  assert.equal(selected?.current(), false);
  delete process.env.AGENT_CONNECTOR_GROK_EXE;
  process.env.AGENT_CONNECTOR_GROK_ACP_EXE = toNamespacedPath(pins[1].exe);
  assert.equal(channels[1].conflicts!(pins[1].exe, pins[1].file), true);
  process.env.AGENT_CONNECTOR_GROK_ACP_EXE = other;
  assert.equal(selected?.current(), true);
  for (const pin of pins) {
    assert.ok(pin.current());
    renameSync(pin.exe, pin.exe + ".old");
    writeFileSync(pin.exe, "synthetic");
    assert.equal(pin.current(), false);
  }
});

test("Standalone and Unified never share image passes or version authority in the same ledger", async (t) => {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const { adapter, machine, checks } = versionFixture("grok-standalone", "grok 1.0.0");
  const unified = { ...entry("grok-unified"), locate: async () => "C:\\other\\grok.exe", conflicts: undefined };
  const standalone = await inspectClient(db, adapter, signal, undefined, checks);
  const candidate = await inspectClient(db, unified, signal, undefined, checks);
  assert.equal(standalone.sha256, candidate.sha256);
  assert.notEqual(standalone.identity, candidate.identity);
  assert.equal(machine.stages, 2);
  await assert.rejects(inspectClient(db, unified, signal, machine.sha, checks, candidate.identity), /authorization/);
  await assert.rejects(inspectClient(db, adapter, signal, machine.sha, checks, candidate.identity), /selection/);
  assert.equal(machine.probes, 0);
  assert.equal((await inspectClient(db, unified, signal, undefined, checks)).isolatedVersion, null);
  assert.equal(machine.stages, 2);
});

for (const [channel, output] of [
  ["codex-native", "codex-cli 1.0.0"],
  ["grok-standalone", "grok 1.0.0"],
]) {
  test(channel + " keeps identical copies independent and revokes during staging", async (t) => {
    const db = openDb(":memory:");
    t.after(() => db.close());
    const { adapter, machine, checks } = versionFixture(channel, output);
    let folder = "first";
    adapter.locate = async () => "C:\\" + folder + "\\" + adapter.binary;
    const second = atInstallation(adapter, "second", "C:\\second\\" + adapter.binary);
    const firstReport = await inspectClient(db, adapter, signal, undefined, checks);
    const other = await inspectClient(db, second, signal, undefined, checks);
    assert.equal(firstReport.fileVersion, null);
    assert.notEqual(firstReport.identity, other.identity);
    assert.equal(machine.stages, 2);
    await assert.rejects(inspectClient(db, second, signal, machine.sha, checks, firstReport.identity));
    assert.equal(machine.probes, 0);
    const run = () => inspectClient(db, adapter, signal, machine.sha, checks, firstReport.identity);
    const probe = checks.probe;
    checks.probe = async (...args) => {
      folder = "second";
      await args[5]!();
      return probe(...args);
    };
    await assert.rejects(run(), /Changed installation/);
    assert.equal(machine.probes, 0);
    await assert.rejects(run(), /selection/);
    checks.probe = probe;
    folder = "first";
    const measure = checks.measure;
    checks.measure = (exe, use) => measure(exe, (image) => use({ ...image, publisher: "Different publisher" }));
    await assert.rejects(run(), /Unverified/);
    assert.equal(machine.probes, 0);
    checks.measure = measure;
    assert.equal((await run()).isolatedVersion, "1.0.0");
    machine.output = output.replace("1.0.0", "0.9.0");
    assert.equal((await inspectClient(db, second, signal, machine.sha, checks, other.identity)).isolatedVersion, "0.9.0");
  });
}
