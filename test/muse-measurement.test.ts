import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileSha256 } from "../src/knowledge/qualified-builds.ts";
import { MspClient } from "../src/msp-client.ts";
import { measureMuseInstallation } from "../src/muse-installation.ts";
import { museData, museProcessPipes, type MuseApproval } from "../src/muse-native-process.ts";
import { withWindowsImage } from "../src/windows-check.ts";
import { installationFileIdentity } from "../src/windows-installation.ts";
import { prepareNativeMuseFixture } from "./fixtures/native-muse.ts";

// The measured file is a copy of the local test program under the installed file name. Nothing here
// locates, installs or starts Muse Code, and no measured file is executed by a measurement.
const windows = { skip: process.platform !== "win32" || process.arch !== "x64" };
const UNVERIFIED = /^Error: Unverified Muse Code installation\.$/;

// The test program cannot carry the vendor's signature, so the signer's name is supplied here.
// The file identity, the bytes and every pin are the real ones.
const signedBy =
  (publisher: string, patch: object = {}): typeof withWindowsImage =>
  async (exe, use) => {
    const identity = installationFileIdentity(exe)!;
    return use({
      exe,
      identity,
      sha256: await fileSha256(exe),
      publisher,
      product: "",
      version: "",
      current: () => installationFileIdentity(exe) === identity,
      ...patch,
    });
  };
const vendor = signedBy("Meta Platforms, Inc.");

async function setup(t: TestContext) {
  const f = await prepareNativeMuseFixture();
  t.after(() => f.dispose());
  const folder = join(f.root, "installed");
  mkdirSync(folder);
  const executable = join(folder, "muse.exe");
  copyFileSync(f.executable, executable);
  // Every program started while the test runs, by its file and its arguments.
  const started: Array<{ file: string; args: string[] }> = [];
  const events = channel("child_process");
  const capture = (event: unknown) => {
    const child = (event as { process: ChildProcess }).process;
    child.once("spawn", () => started.push({ file: child.spawnfile, args: child.spawnargs }));
  };
  events.subscribe(capture);
  t.after(() => events.unsubscribe(capture));
  const target = { executable, home: f.home, workspace: f.identity.workspace };
  return { ...f, folder, target, started, measure: (measure = vendor, at = target) => measureMuseInstallation(at, undefined, measure) };
}
/** Put a new folder where one was, as a swap would. */
function swap(path: string, fill?: (fresh: string) => void) {
  renameSync(path, path + ".old");
  mkdirSync(path);
  fill?.(path);
}

test("a measurement names the image, its SHA-256, the home and the workspace, and starts and records nothing", windows, async (t) => {
  const f = await setup(t);
  const measured = await f.measure();
  assert.deepEqual(Object.keys(measured).sort(), ["build", "current", "executable", "home", "workspace"]);
  assert.equal(measured.executable, f.target.executable);
  assert.equal(measured.build, await fileSha256(f.target.executable));
  assert.equal(measured.build, f.identity.build);
  assert.deepEqual([measured.home, measured.workspace], [f.home, f.identity.workspace]);
  assert.equal(measured.current(), true);
  assert.ok(Object.isFrozen(measured));
  assert.deepEqual(f.started, []);
  // Nothing was written beside the image, in the profile or in the workspace.
  assert.deepEqual(realpathSync.native(f.folder), f.folder);
  assert.equal(existsSync(join(f.identity.workspace, "muse.exe")), false);
});

test("a measurement ends when the file changes, is replaced by the same bytes or goes away", windows, async (t) => {
  const f = await setup(t);
  const first = await f.measure();
  appendFileSync(f.target.executable, "\0");
  assert.equal(first.current(), false);
  // The changed file is a new measurement with another build. The old one stays ended.
  const second = await f.measure();
  assert.notEqual(second.build, first.build);
  assert.equal(second.current(), true);
  assert.equal(first.current(), false);

  renameSync(f.target.executable, f.target.executable + ".old");
  copyFileSync(f.target.executable + ".old", f.target.executable);
  assert.equal(second.current(), false);
  const third = await f.measure();
  assert.equal(third.build, second.build);
  assert.equal(third.current(), true);
  assert.equal(second.current(), false);

  rmSync(f.target.executable);
  assert.equal(third.current(), false);
  await assert.rejects(f.measure());
});

test("a measurement ends when the image's folder is swapped, even for a folder with the same file in it", windows, async (t) => {
  const f = await setup(t);
  const measured = await f.measure();
  swap(f.folder, (fresh) => copyFileSync(join(f.folder + ".old", "muse.exe"), join(fresh, "muse.exe")));
  assert.equal(existsSync(f.target.executable), true);
  assert.equal(await fileSha256(f.target.executable), measured.build);
  assert.equal(measured.current(), false);
});

for (const what of ["home", "data folder", "workspace"] as const) {
  test("a measurement ends when the " + what + " is swapped or removed", windows, async (t) => {
    const f = await setup(t);
    const path = what === "home" ? f.home : what === "data folder" ? f.data : f.identity.workspace;
    const measured = await f.measure();
    swap(path, (fresh) => what === "home" && mkdirSync(museData(fresh)));
    assert.equal(measured.current(), false);
    const again = await f.measure();
    assert.equal(again.current(), true);
    rmSync(path, { recursive: true });
    assert.equal(again.current(), false);
    await assert.rejects(f.measure(), /Unqualified native directory/);
    // Putting the first folder back revives neither measurement.
    renameSync(path + ".old", path);
    assert.equal(again.current(), false);
    assert.equal(measured.current(), false);
    assert.equal((await f.measure()).current(), true);
  });
}

test("an unsigned image is refused by the real signature check, and the measured file is never started", windows, async (t) => {
  const f = await setup(t);
  // A cancelled measurement does not begin.
  await assert.rejects(measureMuseInstallation(f.target, AbortSignal.abort(), withWindowsImage));
  assert.equal(f.started.length, 0);
  await assert.rejects(f.measure(withWindowsImage), /Image verification unavailable/);
  assert.ok(f.started.length > 0);
  // Only the compiler and Connector's own measuring helper ran. The image was an argument, never the program.
  for (const { file } of f.started) {
    assert.notEqual(file.toLowerCase(), f.target.executable.toLowerCase());
    assert.match(basename(file).toLowerCase(), /^(csc|measure)\.exe$/);
  }
});

test("an image another publisher really signed is refused, under the installed file name", windows, async (t) => {
  const f = await setup(t);
  // This Node binary, copied. Its signature is real and is not the vendor's.
  rmSync(f.target.executable);
  copyFileSync(process.execPath, f.target.executable);
  const signer = await withWindowsImage(f.target.executable, async (image) => image.publisher).catch(() => undefined);
  if (signer === undefined) {
    t.diagnostic("This Node binary's signature could not be verified here. The refusal is still required.");
    await assert.rejects(f.measure(withWindowsImage));
  } else {
    assert.notEqual(signer, "Meta Platforms, Inc.");
    await assert.rejects(f.measure(withWindowsImage), UNVERIFIED);
  }
  for (const { file } of f.started) assert.notEqual(file.toLowerCase(), f.target.executable.toLowerCase());
});

test("a signer, file, name or folder that is not exactly the registered one is refused", windows, async (t) => {
  const f = await setup(t);
  for (const publisher of ["", "Example", "Meta Platforms, Inc", "meta platforms, inc.", "Meta Platforms, Inc. ", "Meta Platforms Ireland Limited"])
    await assert.rejects(f.measure(signedBy(publisher)), UNVERIFIED, publisher);
  // A helper that answers for another file, another identity, a file that changed under it, or without a digest.
  for (const patch of [{ exe: f.executable }, { identity: "other" }, { current: () => false }, { sha256: "" }, { sha256: "A".repeat(64) }])
    await assert.rejects(f.measure(signedBy("Meta Platforms, Inc.", patch)), UNVERIFIED, JSON.stringify(patch));

  // The helper is not even asked about another file name, a relative path or a redirected path.
  const never: typeof withWindowsImage = () => assert.fail("measured");
  await assert.rejects(f.measure(never, { ...f.target, executable: f.executable }), UNVERIFIED);
  await assert.rejects(f.measure(never, { ...f.target, executable: "muse.exe" }), UNVERIFIED);
  await assert.rejects(f.measure(never, { ...f.target, executable: join(f.root, "INSTALLED", "muse.exe") }), /Unverified native selection/);
  symlinkSync(f.folder, join(f.root, "link"), "junction");
  await assert.rejects(f.measure(never, { ...f.target, executable: join(f.root, "link", "muse.exe") }), /Unverified native selection/);
  rmdirSync(join(f.root, "link"));
  await assert.rejects(f.measure(never, { ...f.target, executable: join(f.root, "missing", "muse.exe") }));
  // Folders that do not exist, or that contain one another.
  await assert.rejects(f.measure(never, { ...f.target, home: join(f.root, "missing") }), /Unqualified native directory/);
  await assert.rejects(f.measure(never, { ...f.target, workspace: join(f.root, "missing") }), /Unqualified native directory/);
  const nested = join(f.home, "project");
  mkdirSync(nested);
  await assert.rejects(f.measure(never, { ...f.target, workspace: nested }), UNVERIFIED);
  await assert.rejects(f.measure(never, { ...f.target, workspace: f.home }), UNVERIFIED);
  mkdirSync(join(f.identity.workspace, ".muse"));
  await assert.rejects(f.measure(never, { ...f.target, home: f.identity.workspace }), UNVERIFIED);
  assert.deepEqual(f.started, []);
});

test("a measurement opens nothing by itself, and one made for a workspace cannot start a host in another", windows, async (t) => {
  const f = await setup(t);
  const measured = await f.measure();
  const workspace = f.identity.workspace;
  const other = join(f.root, "other-workspace");
  mkdirSync(other);
  const context = { key: {} as never, signal: new AbortController().signal, promptWindowMs: 30_000, current: () => true, disconnected() {} };
  const approval = (folder: string): MuseApproval => ({
    installation: measured.executable,
    home: f.home,
    workspace: folder,
    build: measured.build,
    expires: Date.now() + 60_000,
  });
  const refused = async (pipes: ReturnType<typeof museProcessPipes>, pattern: RegExp, name: string) => {
    await assert.rejects(pipes.open(context), pattern, name);
    await pipes.stop();
  };
  // No approval, or the fixture kind: a file check is not a permission.
  await refused(museProcessPipes({ ...measured, kind: "installed" }, workspace), /execution is disabled/, "no approval");
  await refused(museProcessPipes({ ...measured, kind: "windows-fixture" }, workspace), /execution is disabled/, "fixture kind");
  // Another workspace, with or without a launch check that names it.
  await refused(museProcessPipes({ ...measured, kind: "installed", approval: approval(other) }, other), /authority changed/, "approved elsewhere");
  await refused(museProcessPipes({ ...measured, kind: "installed", approval: approval(workspace) }, other), /execution is disabled/, "approved here");
  // A measurement that has ended.
  const gone = await f.measure(vendor, { ...f.target, workspace: other });
  swap(other);
  await refused(museProcessPipes({ ...gone, kind: "installed", approval: approval(other) }, other), /authority changed/, "ended");
  assert.deepEqual(
    f.started.map(({ file }) => basename(file)),
    [],
  );

  // With the caller's launch check for the same workspace, the measured values are what the launcher takes.
  const pipes = museProcessPipes({ ...measured, kind: "installed", approval: approval(workspace) }, workspace);
  const { input, output } = await pipes.open(context);
  const client = new MspClient(input, output);
  const host = await client.request("initialize", { clientInfo: { name: "agent-connector", version: "0.1.0" } }, 5000);
  assert.equal(host.museHome, f.data);
  client.close();
  await pipes.stop();
  // The copy that ran was staged from the measured file. The measured file itself was never the program.
  for (const { file, args } of f.started) {
    assert.notEqual(file.toLowerCase(), measured.executable.toLowerCase());
    assert.equal(args.map((a) => a.toLowerCase()).includes(measured.executable.toLowerCase()), false);
  }
});
