import "./empty-homes.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, renameSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { before, test, type TestContext } from "node:test";
import { config } from "../src/config.ts";
import { Billing } from "../src/billing.ts";
import { openDb } from "../src/db.ts";
import { profileQuery } from "../src/execution-profile.ts";
import { installedGrokLauncher, separateGrokFolders } from "../src/grok-installed.ts";
import { fingerprint, operations, releaseId, releaseProfile, releaseQualified, trialConfig, trialDisclosure } from "../src/grok-native-policy.ts";
import { nativeDescriptor, trialUnused } from "../src/native-session.ts";
import { AuditLog } from "../src/messaging/audit.ts";
import { fileSha256 } from "../src/knowledge/qualified-builds.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { prepareRelease, recordRelease } from "../src/native-qualification.ts";
import { catalogPath, enabledConversations, nativeReleases, selectionId } from "../src/native-releases.ts";
import { Requests } from "../src/requests.ts";
import { parseAccountModels } from "../src/grok-models.ts";
import { grokPolicy } from "../src/grok-policy.ts";
import { modelGroup, modelName, modelCost } from "../src/grok-model-info.ts";
import { Registry } from "../src/registry/registry.ts";
import { LaunchSlot } from "../src/session-launcher.ts";
import { askAboutTempDrive } from "./temp-drive.ts";

before(askAboutTempDrive);

const windows = { skip: process.platform !== "win32" || process.arch !== "x64" };
async function setup(t: TestContext, signIn = "synthetic noncredential marker") {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-release-")));
  const monitored = config.grokHome;
  const previousDataDir = config.dataDir;
  config.dataDir = root;
  config.grokHome = join(root, "ordinary");
  t.after(() => {
    config.grokHome = monitored;
    config.dataDir = previousDataDir;
  });
  const db = openDb(join(root, "ledger.db")),
    registry = new Registry(db);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const home = join(root, "home"),
    workspace = join(root, "workspace"),
    installation = join(root, "grok.exe");
  mkdirSync(join(home, ".grok"), { recursive: true });
  mkdirSync(workspace);
  const login = join(home, ".grok", "auth.json");
  writeFileSync(join(home, ".grok", "config.toml"), trialConfig);
  writeFileSync(login, signIn);
  writeFileSync(installation, "unexecutable test file");
  const input = {
    home,
    workspace,
    installation,
    version: "2.4.7",
    build: await fileSha256(installation),
    model: "grok-build-2",
    account: "synthetic",
    tenant: "test",
    expires: Date.now() + 60000,
  };
  const preview = await prepareRelease(input);
  const results = Object.fromEntries(operations.map((op) => [op, { passed: true, evidence: "synthetic-" + op }]));
  const report = { ...preview, results, reviewedAt: Date.now() - 1000, reviewer: "test" };
  const options = { db, registry, integrations: new Integrations({ billing: new Billing(db) }), slot: new LaunchSlot(), changed() {} };
  const load = () => nativeReleases(db, registry, root, (r, current) => installedGrokLauncher(options, r, current));
  const record = (raw: unknown = report) => recordRelease(db, root, raw, modes);
  const path = catalogPath(root);
  return { input, preview, report, record, load, registry, login, path, db, options };
}

const modes = ["owner", "collaboration", "coding", "team"] as const;

test("the account menu accepts concrete model names, ignores aliases and keeps billing guidance separate", () => {
  const output = [
    "Login not for display",
    "Available models:",
    " - default",
    " * grok-4.7 (default)",
    " - grok-4.6",
    " - gpt-5.4",
    " - composer-2.5",
    " - claude-opus-4-8",
    " - gemini-4-neon",
    " - other-example",
    " - gpt-5.4",
    " - --flag",
    " - grok-auto",
    " - gpt-latest",
    " - gpt-5/path",
    " - not a model",
  ].join("\r\n");
  const names = parseAccountModels(output);
  assert.deepEqual(names, ["grok-4.7", "grok-4.6", "gpt-5.4", "composer-2.5", "claude-opus-4-8", "gemini-4-neon", "other-example"]);
  assert.deepEqual(names.map(modelGroup), ["grok", "grok", "external", "unknown", "external", "external", "unknown"]);
  assert.equal(modelName(names[0]), "Grok 4.7");
  assert.equal(modelName(names[2]), "GPT 5.4");
  assert.match(modelCost(names[3]), /unverified/);
  assert.throws(() => parseAccountModels(" - grok-4.7"));
  assert.throws(() => parseAccountModels("Available models:\n - default"));
});

test("discovery rechecks the exact review and never selects, grants, or crosses scopes", windows, async (t) => {
  const f = await setup(t);
  const preview = await prepareRelease(f.input, "owner");
  const results = Object.fromEntries(Object.keys(preview.results).map((op) => [op, { passed: true, evidence: "synthetic-" + op }]));
  await f.record({ ...preview, results, reviewer: "test", firstExchange: "test", reviewedAt: Date.now() - 200 });
  let reads = 0;
  const gate = Promise.withResolvers<string[]>();
  const engine = nativeReleases(f.db, f.registry, config.dataDir, async () => assert.fail("no launch"), undefined, {
    ...grokPolicy,
    async listModels(r, _dir, mode, valid) {
      assert.equal(r.model, f.input.model);
      assert.equal(mode, "owner");
      assert.ok(valid());
      return ++reads === 1 ? ["gpt-5.4"] : gate.promise;
    },
  });
  const { revision } = engine.view();
  const input = { revision, id: preview.id };
  for (const invalid of [
    { ...input, revision: "old" },
    { ...input, model: "gpt-5.4" },
    { ...input, id: selectionId(preview.release, "team") },
    { ...input, id: null },
  ]) {
    await assert.rejects(engine.listModels!(invalid));
  }
  assert.equal(reads, 0);
  // The actual installation adapter refuses this fixture's unqualified build.
  const actual = f.load();
  await assert.rejects(actual.listModels!({ ...input, revision: actual.revision() }), /Unknown models command/);
  assert.deepEqual(await engine.listModels!(input), ["gpt-5.4"]);
  assert.equal(engine.view().selected, null);
  assert.equal(
    engine.view().choices.some((c) => c.model === "gpt-5.4"),
    false,
  );
  assert.equal(releaseQualified(f.registry, { ...preview.release, model: "gpt-5.4" }, "owner"), false);
  const pending = engine.listModels!(input);
  await assert.rejects(engine.listModels!(input));
  await assert.rejects(engine.change(input));
  writeFileSync(f.path, JSON.stringify({ schema: "native-releases/1", releases: [] }));
  gate.resolve(["gpt-5.4"]);
  await assert.rejects(pending, /Review changed/);
  assert.equal(reads, 2);
});
for (const mode of modes) {
  test(`${mode} needs an independent review, an enabled selector and separate desktop consent`, windows, async (t) => {
    const f = await setup(t);
    await f.record();
    const preview = await prepareRelease(f.input, mode);
    const { id, release } = preview;
    assert.notEqual(id, f.report.id);
    assert.equal(preview.mode, mode);
    const results = Object.fromEntries(Object.keys(preview.results).map((op) => [op, { passed: true, evidence: "offline-" + op }]));
    const report = { ...preview, results, firstExchange: "synthetic reference", reviewer: "independent", reviewedAt: Date.now() - 100 };
    assert.deepEqual([...enabledConversations], ["owner", "coding", "collaboration", "team"]);
    // A session type outside the list is refused before anything is measured or recorded.
    await assert.rejects(recordRelease(f.db, config.dataDir, report, []), /disabled/);
    assert.equal(releaseQualified(f.registry, release, mode), false);
    assert.equal(f.load().view().choices[0].qualified, true);
    await assert.rejects(f.record({ ...report, firstExchange: " " }));
    await assert.rejects(f.record({ ...report, id: f.report.id }));
    await assert.rejects(f.record({ ...report, mode: mode === "owner" ? "coding" : "owner" }));
    await assert.rejects(f.record({ ...report, results: { ...results, cleanup: undefined } }));
    if (mode === "collaboration" || mode === "team") await assert.rejects(f.record({ ...report, results: f.report.results }));
    const dataDir = config.dataDir;
    f.options.integrations = new Integrations({ billing: new Billing(f.db), ownerOf: () => undefined });
    const controller = nativeReleases(
      f.db,
      f.registry,
      dataDir,
      (r, current, selected) => installedGrokLauncher(f.options, r, current, selected && { mode: selected, dataDir, requests: new Requests() }),
      modes,
    );
    const select = (choice: string | null) => controller.change({ revision: controller.view().revision, id: choice });
    await assert.rejects(select(id));
    assert.equal(controller.view().choices.filter((c) => c.qualified).length, 1);
    new AuditLog(f.db).record({ kind: "user" }, "native-trial", f.report.id, "consumed");
    await f.record(report);
    assert.deepEqual(
      controller
        .view()
        .choices.filter((c) => c.qualified)
        .map((c) => c.id),
      [id],
    );
    const shipping = f.load();
    assert.deepEqual(
      shipping.view().choices.map((c) => c.id),
      [f.report.id, ...enabledConversations.map((listed) => selectionId(release, listed))],
    );
    // This selector's launcher is always the trial's, so a choice for another session type is refused.
    await assert.rejects(shipping.change({ revision: shipping.view().revision, id }));
    await assert.rejects(shipping.change({ revision: shipping.view().revision, id: f.report.id, mode }));
    const wrong = nativeReleases(f.db, f.registry, dataDir, (r, current) => installedGrokLauncher(f.options, r, current), modes);
    await assert.rejects(wrong.change({ revision: wrong.view().revision, id }));
    await select(id);
    assert.equal(controller.status()?.mode, mode);
    assert.equal(controller.status()?.trialPrompt, undefined);
    assert.equal(controller.status()?.billingReady, false);
    const launcher = controller.active()!;
    const profile = launcher.view(true).profile!;
    assert.equal(profile.consented, false);
    const peers = mode === "collaboration" || mode === "team";
    assert.equal(profile.disclosure.includes("Owner-initiated startup and replies only"), !peers);
    assert.equal(profile.disclosure.includes("Approved agents can incur charges"), peers);
    assert.equal(profile.id, releaseProfile(release, mode).descriptor.id);
    const consent = (collaboration: boolean) =>
      launcher.decide({
        revision: launcher.view(true).profile!.revision!,
        accept: true,
        options: { collaboration, gracefulRecovery: false, crashRecovery: false },
      });
    await assert.rejects(consent(!peers));
    await consent(peers);
    assert.equal(controller.status()?.current, true);
    await select(null);
    assert.equal(launcher.view(true).profile?.consented, false);
    await select(id);
    assert.equal(controller.active()!.view(true).profile?.consented, false);
    const renewed = { ...release, expires: release.expires + 5000 };
    const changed = { ...report, release: renewed, reviewedAt: Date.now(), id: selectionId(renewed, mode) };
    await assert.rejects(f.record(changed));
    await f.record({ ...changed, results: { ...results, cancel: { passed: false, evidence: "withdrawn" } } });
    assert.equal(controller.status()?.current, false);
    await select(null);
    await assert.rejects(select(id));
    assert.equal(trialUnused(f.db, f.report.id), false);
    assert.equal(releaseQualified(f.registry, release), true);
    assert.equal(f.load().view().choices[0].id, f.report.id);
  });
}

test("preparation grants nothing and a catalog cannot self-certify an installation", windows, async (t) => {
  const f = await setup(t);
  await assert.rejects(prepareRelease(f.input, "unknown"));
  assert.deepEqual(f.load().view().choices, []);
  await assert.rejects(f.record(f.preview));
  await assert.rejects(f.record({ ...f.report, protocol: undefined }));
  await assert.rejects(f.record({ ...f.report, protocol: "older-contract" }));
  await assert.rejects(f.record({ ...f.report, reviewedAt: Date.now() + 60000 }));
  await assert.rejects(f.record({ ...f.report, release: { ...f.report.release, model: "grok-other" } }));
  await assert.rejects(f.record({ ...f.report, results: { ...f.report.results, cancel: undefined } }));
  await assert.rejects(prepareRelease({ ...f.input, model: "auto" }));
  await assert.rejects(prepareRelease({ ...f.input, model: "grok-build --key" }));
  await assert.rejects(prepareRelease({ ...f.input, build: "0".repeat(64) }));
  writeFileSync(f.path, JSON.stringify({ schema: "native-releases/1", releases: [f.preview.release] }));
  const control = f.load();
  assert.equal(control.view().choices[0].qualified, false);
  await assert.rejects(control.change({ revision: control.view().revision, id: f.report.id }));
  assert.equal(control.active(), undefined);
  writeFileSync(f.path, JSON.stringify({ schema: "native-releases/1", releases: [{ ...f.preview.release, approved: true }] }));
  assert.ok(f.load().view().error);
});

test("a changed launch contract invalidates all prior capability evidence without rearming the same trial", windows, async (t) => {
  const f = await setup(t);
  const { release } = f.preview;
  const { identity, base, descriptor } = releaseProfile(release);
  // The first trial's consent names what the owner accepted on 22 December 2026, and what stays fixed.
  assert.ok(base.disclosure.endsWith(trialDisclosure));
  for (const stated of [
    "Connector sends it once.",
    "one session title request",
    "after a connection failure it can send the prompt again",
    "Each of those requests can be charged.",
    "one attempt",
  ])
    assert.ok(trialDisclosure.includes(stated), stated);
  // Since 23 December 2026 every session type that continues a conversation states the resend in its own words, never the trial's.
  for (const mode of ["owner", "coding", "collaboration"] as const) {
    const text = releaseProfile(release, mode).base.disclosure;
    assert.ok(text.includes("multiple potentially billable turns"), mode);
    assert.ok(text.includes("After a connection failure Grok Build can send a prompt again, and each request can be charged."), mode);
    assert.equal(text.includes(trialDisclosure), false, mode);
    assert.equal(text.includes("one attempt"), false, mode);
  }
  assert.equal(operations.length, 5);
  // Before cached login, before repeated prompts and summaries were off, then
  // before the client had to ask for file, shell and MCP tools.
  for (const protocol of ["", "unified-acp/cached-token/1 · ", "unified-acp/cached-token/2 · ", "unified-acp/cached-token/3 · "]) {
    const configuration = "Windows x64 · private ACP · " + protocol + "dedicated native login · one synthetic prompt · zero configured retries";
    const legacy = nativeDescriptor({ ...base, configuration }, { ...identity, configuration }, "grok", "grok-acp", "installed", true);
    for (const operation of operations) {
      const old = profileQuery(legacy, operation);
      const current = profileQuery(descriptor, operation);
      assert.notEqual(current.subject, old.subject);
      f.registry.observe({
        ...old,
        source: { kind: "qualification", id: "native-review/1", locator: "independent" },
        value: true,
        validUntil: release.expires,
        evidence: "prior-" + operation,
      });
      assert.equal(f.registry.resolve(old).value, true);
      assert.equal(f.registry.history(current).length, 0);
    }
    assert.equal(releaseQualified(f.registry, release), false);
  }
  // The historical release schema canonicalized the measured fields in
  // this order before hashing, independently of the operator's JSON order.
  const { file, signIn, directories, ...candidate } = release;
  const oldId = fingerprint([
    "unified-grok-acp/trial-1",
    "Return only AC_GROK_OK_01. Do not use tools.",
    "[models]\nmax_retries=0\n",
    { ...candidate, file, signIn, directories },
  ]);
  new AuditLog(f.db).record({ kind: "user" }, "native-trial", oldId, "consumed");
  assert.equal(releaseId(release), oldId);
  await f.record();
  assert.equal(releaseQualified(f.registry, release), true);
  assert.equal(trialUnused(f.db, releaseId(release)), false);
  assert.equal(f.load().view().choices[0].qualified, false);
});

test("desktop selection uses exact qualified launchers without granting billing, execution or trust", windows, async (t) => {
  const f = await setup(t);
  await f.record();
  const control = f.load();
  const { revision, choices, selected } = control.view();
  assert.equal(selected, null);
  assert.deepEqual(
    choices.map((c) => [c.id, c.qualified]),
    [[f.preview.id, true], ...enabledConversations.map((listed) => [selectionId(f.preview.release, listed), false])],
  );
  const pick = { revision, id: f.preview.id };
  await assert.rejects(control.change({ ...pick, model: "grok-other" }));
  const selecting = control.change(pick);
  await assert.rejects(control.change(pick));
  await selecting;
  assert.equal(control.status()?.billingReady, false);
  assert.equal(control.status()?.current, true);
  const launcher = control.active()!;
  assert.equal(launcher.view(true).profile?.consented, false);
  assert.equal(launcher.view(true).profile?.capabilities.create.qualification, "confirmed");
  await assert.rejects(launcher.open(f.input.workspace), /Review/);
  assert.equal(f.options.integrations.get("grok-acp"), undefined);
  assert.equal(f.load().active(), undefined);
  await assert.rejects(control.change({ revision, id: null }));
  await control.change({ revision: control.view().revision, id: null });
  assert.equal(control.active(), undefined);
  assert.equal(readFileSync(f.login, "utf8"), "synthetic noncredential marker");
});

test("changed models, installations, sign-ins, directories, permissions evidence and expiry cannot inherit a selection", windows, async (t) => {
  const f = await setup(t);
  await f.record();
  const release = f.preview.release;
  for (const patch of [
    { model: "grok-different" },
    { build: "a".repeat(64) },
    { file: "b".repeat(64) },
    { directories: "f".repeat(64) },
    { version: "3.0.0" },
    { account: "other" },
    { tenant: "team" },
    { signIn: "d".repeat(64) },
    { expires: Date.now() - 1 },
  ]) {
    const modified = { ...release, ...patch };
    assert.notEqual(releaseId(modified), f.preview.id);
    assert.equal(releaseQualified(f.registry, modified), false);
  }
  const control = f.load();
  await control.change({ revision: control.view().revision, id: f.preview.id });
  const query = profileQuery(releaseProfile(release).descriptor, "cancel");
  f.registry.observe({ ...query, source: { kind: "qualification", id: "independent" }, value: false });
  assert.equal(control.status()?.current, false);
  f.registry.observe({ ...query, source: { kind: "qualification", id: "independent" }, value: true });
  assert.equal(control.status()?.current, false);
  await control.change({ revision: control.view().revision, id: null });
});

test("a client upgrade requires fresh review and an exact new model may be selected without a code change", windows, async (t) => {
  const f = await setup(t);
  await f.record();
  const control = f.load();
  await control.change({ revision: control.view().revision, id: f.preview.id });
  renameSync(f.input.installation, f.input.installation + ".old");
  copyFileSync(f.input.installation + ".old", f.input.installation);
  assert.equal(control.status()?.current, false);
  const old = f.load();
  await assert.rejects(old.change({ revision: old.view().revision, id: f.preview.id }));
  await assert.rejects(f.record(f.report));
  writeFileSync(f.input.installation, "new synthetic build");
  const next = await prepareRelease({ ...f.input, version: "3.1.2", model: "grok-build-next", build: await fileSha256(f.input.installation) });
  await f.record({ ...f.report, ...next, results: f.report.results, reviewer: "second", reviewedAt: Date.now() });
  const fresh = f.load();
  await fresh.change({ revision: fresh.view().revision, id: next.id });
  assert.equal(fresh.status()?.model, "grok-build-next");
  assert.equal(fresh.active()?.view(true).profile?.consented, false);
  writeFileSync(f.login, "different marker");
  assert.equal(fresh.status()?.current, false);
});

test("denials, catalog removal and stale reviews fail closed", windows, async (t) => {
  const f = await setup(t);
  await f.record({ ...f.report, results: { ...f.report.results, message: { passed: false, evidence: "failed" } } });
  assert.equal(f.load().view().choices[0].qualified, false);
  await assert.rejects(f.record(f.report));
  await f.record({ ...f.report, reviewedAt: Date.now() });
  const control = f.load();
  await control.change({ revision: control.view().revision, id: f.preview.id });
  writeFileSync(f.path, "{}");
  assert.equal(control.status()?.current, false);
  await control.change({ revision: control.view().revision, id: null });
  assert.equal(control.active(), undefined);
});

test("a completed review of an earlier launch contract cannot be imported for the current settings", windows, async (t) => {
  const f = await setup(t);
  // Selection and attempt ID are unchanged by design. Only the protocol tells the two reviews apart.
  for (const protocol of ["unified-acp/cached-token/1", "unified-acp/cached-token/2", "unified-acp/cached-token/3", undefined])
    await assert.rejects(f.record({ ...f.report, protocol, reviewedAt: Date.now() }));
  assert.equal(releaseQualified(f.registry, f.preview.release), false);
  assert.equal(f.load().view().choices.length, 0);
  await f.record();
  assert.equal(releaseQualified(f.registry, f.preview.release), true);
});

test("a later denial with another expiry supersedes a positive review, even if the earlier catalog is replayed", windows, async (t) => {
  const f = await setup(t);
  const first = { ...f.report, reviewedAt: Date.now() - 1000 };
  await f.record(first);
  const earlier = readFileSync(f.path);
  assert.equal(f.load().view().choices[0].qualified, true);
  const release = { ...first.release, expires: first.release.expires + 60000 };
  assert.equal(releaseQualified(f.registry, release), false);
  await f.record({
    ...first,
    release,
    id: releaseId(release),
    reviewedAt: Date.now(),
    results: { ...first.results, cleanup: { passed: false, evidence: "failed" } },
  });
  assert.deepEqual(
    f
      .load()
      .view()
      .choices.map((c) => c.qualified),
    [false, false, false, false, false],
  );
  writeFileSync(f.path, earlier);
  const control = f.load();
  assert.equal(control.view().choices[0].qualified, false);
  await assert.rejects(control.change({ revision: control.view().revision, id: first.id }));
  await assert.rejects(f.record(first));
});

test("a trial cannot outlast the earliest audit purge or move to another ledger", windows, async (t) => {
  const f = await setup(t);
  const expires = Date.now() + 86_400_000 + 10000;
  await assert.rejects(prepareRelease({ ...f.input, expires }));
  const release = { ...f.report.release, expires };
  await assert.rejects(f.record({ ...f.report, release, id: releaseId(release) }));
  await assert.rejects(f.record({ ...f.report, reviewedAt: f.input.expires - 86_400_000 }));
  await f.record();
  const second = join(config.dataDir, "other");
  const db = openDb(join(second, "ledger.db"));
  try {
    await assert.rejects(recordRelease(db, second, f.report), /changed installation/);
    assert.equal(releaseQualified(new Registry(db), f.report.release), false);
  } finally {
    db.close();
  }
});

test("a conversation review can last thirty days, a trial still one", windows, async (t) => {
  const f = await setup(t);
  const day = 86_400_000;
  const input = { ...f.input, expires: Date.now() + 29 * day };
  // The trial keeps its limit for the same release.
  await assert.rejects(prepareRelease(input));
  await assert.rejects(prepareRelease({ ...input, expires: Date.now() + 30 * day + 10_000 }, "owner"));
  const preview = await prepareRelease(input, "owner");
  const results = Object.fromEntries(Object.keys(preview.results).map((op) => [op, { passed: true, evidence: "offline-" + op }]));
  const report = { ...preview, results, firstExchange: "synthetic reference", reviewer: "independent", reviewedAt: Date.now() - 100 };
  await assert.rejects(f.record({ ...report, reviewedAt: input.expires - 30 * day - 10_000 }));
  await f.record(report);
  assert.equal(releaseQualified(f.registry, preview.release, "owner"), true);
  assert.equal(releaseQualified(f.registry, preview.release), false);
  assert.equal(releaseQualified(f.registry, preview.release, "coding"), false);
  const choices = nativeReleases(f.db, f.registry, config.dataDir, async () => assert.fail("nothing is prepared by a view"), ["owner"]).view().choices;
  assert.deepEqual(
    choices.map((c) => [c.mode, c.qualified]),
    [
      [undefined, false],
      ["owner", true],
    ],
  );
});

test("the monitored CLI and scoped desktop transcripts must remain disjoint", windows, async (t) => {
  const f = await setup(t);
  const profile = join(f.input.home, ".grok");
  assert.equal(separateGrokFolders(profile, f.input.workspace, profile), false);
  assert.equal(separateGrokFolders(profile, profile, config.grokHome), false);
  assert.equal(separateGrokFolders(profile, f.input.home, config.grokHome), false);
  const activeRoot = join(profile, "sessions");
  mkdirSync(activeRoot);
  assert.equal(separateGrokFolders(profile, f.input.workspace, activeRoot), false);
  await f.record();
  const c = f.load();
  await c.change({ revision: c.view().revision, id: f.preview.id });
  config.grokHome = profile;
  assert.equal(c.status()?.current, false);
  await assert.rejects(prepareRelease(f.input));
});

// Synthetic sign-ins with invented values. No service would accept them.
const signInFor = (user_id: string) =>
  JSON.stringify({ ["https://auth.x.ai::" + user_id]: { key: "fixture", refresh_token: "fixture", user_id, expires_at: Date.now() + 600_000 } });

test("an unusable sign-in is refused without spending the attempt or starting the client", windows, async (t) => {
  for (const signIn of ["synthetic noncredential marker", signInFor("other")]) {
    const f = await setup(t, signIn);
    await f.record();
    const c = f.load();
    await c.change({ revision: c.view().revision, id: f.preview.id });
    const launcher = c.active()!;
    const targets = [{ id: launcher.info.id, billing: launcher.billing }];
    const billing = new Billing(f.db);
    const rule = { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };
    assert.equal(
      billing.change({ kind: "user" }, { provider: "grok", revision: billing.view(targets).revision, rule, acceptProviderBilling: true }, targets),
      undefined,
    );
    const rev = () => launcher.view(true).profile!.revision!;
    await launcher.decide({ revision: rev(), accept: true, options: { collaboration: false, gracefulRecovery: false, crashRecovery: false } });
    await assert.rejects(launcher.open(f.input.workspace, rev()), /attempt wasn't used/);
    assert.equal(trialUnused(f.db, f.preview.id), true);
  }
});

test("the installed trial refuses changed retry policy and never restores a consumed release", windows, async (t) => {
  const f = await setup(t, signInFor("synthetic"));
  await f.record();
  const c = f.load();
  const id = f.preview.id;
  await c.change({ revision: c.view().revision, id });
  assert.equal(c.status()?.trialPrompt, "Return only AC_GROK_OK_01. Do not use tools.");
  const path = join(f.input.home, ".grok", "config.toml");
  writeFileSync(path, trialConfig.replace("max_retries=0", "max_retries=1"));
  assert.equal(c.status()?.current, false);
  await assert.rejects(prepareRelease(f.input));
  writeFileSync(path, trialConfig);
  assert.equal(c.status()?.current, false);
  await c.change({ revision: c.view().revision, id: null });
  const fresh = f.load();
  await fresh.change({ revision: fresh.view().revision, id });
  const launcher = fresh.active()!;
  const billing = new Billing(f.db);
  const targets = [{ id: launcher.info.id, billing: launcher.billing }];
  assert.equal(
    billing.change(
      { kind: "user" },
      {
        provider: "grok",
        revision: billing.view(targets).revision,
        rule: { mode: "provider", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] },
        acceptProviderBilling: true,
      },
      targets,
    ),
    undefined,
  );
  const rev = () => launcher.view(true).profile!.revision!;
  await launcher.decide({ revision: rev(), accept: true, options: { collaboration: false, gracefulRecovery: false, crashRecovery: false } });
  // The sign-in is usable, but the installation is a text file that cannot start.
  await assert.rejects(launcher.open(f.input.workspace, rev()));
  assert.equal(trialUnused(f.db, id), false);
  assert.equal(fresh.status()?.current, false);
  await fresh.change({ revision: fresh.view().revision, id: null });
  const restart = f.load();
  assert.equal(restart.view().choices[0].qualified, false);
  await assert.rejects(restart.change({ revision: restart.view().revision, id }));
  // A replacement must not inherit consent, or revive the old attempt
  // when the original file is put back.
  const exe = f.input.installation;
  renameSync(exe, exe + ".held");
  writeFileSync(exe, "changed synthetic installation");
  await assert.rejects(f.record(f.report));
  const next = await prepareRelease({ ...f.input, build: await fileSha256(exe), version: "3.1.3" });
  assert.notEqual(next.id, id);
  await f.record({
    ...next,
    results: Object.fromEntries(operations.map((op) => [op, { passed: true, evidence: "replacement-" + op }])),
    reviewer: "second",
    reviewedAt: Date.now(),
  });
  const upgraded = f.load();
  await upgraded.change({ revision: upgraded.view().revision, id: next.id });
  assert.equal(upgraded.active()?.view(true).profile?.consented, false);
  renameSync(exe, exe + ".new");
  renameSync(exe + ".held", exe);
  assert.equal(upgraded.status()?.current, false);
  const restored = f.load();
  await assert.rejects(restored.change({ revision: restored.view().revision, id }));
});

test("failed removal immediately invalidates the lease and leaves only cleanup retry", windows, async (t) => {
  const f = await setup(t);
  await f.record();
  let tries = 0,
    heldLease: (() => boolean) | undefined;
  const c = nativeReleases(f.db, f.registry, join(f.path, ".."), async (release, current) => {
    heldLease = current;
    const p = await installedGrokLauncher(f.options, release, current);
    const shutdown = p.launcher.shutdown.bind(p.launcher);
    p.launcher.shutdown = async () => {
      if (!current() && tries++ === 0) throw Error("Simulated cleanup failure");
      await shutdown();
    };
    return p;
  });
  const decide = (id: string | null) => c.change({ revision: c.view().revision, id });
  await decide(f.preview.id);
  const old = c.active()!;
  await old.decide({
    revision: old.view(true).profile!.revision,
    accept: true,
    options: { collaboration: false, gracefulRecovery: false, crashRecovery: false },
  });
  assert.equal(old.view(true).profile?.consented, true);
  await assert.rejects(decide(null), /cleanup/i);
  assert.equal(old.view(true).profile?.consented, false);
  assert.equal(c.status()?.current, false);
  assert.equal(heldLease?.(), false);
  assert.equal(c.active(), old);
  await assert.rejects(decide(f.preview.id));
  await decide(null);
  assert.equal(c.active(), undefined);
  await decide(f.preview.id);
  assert.notEqual(c.active(), old);
  assert.equal(c.active()?.view(true).profile?.consented, false);
});
