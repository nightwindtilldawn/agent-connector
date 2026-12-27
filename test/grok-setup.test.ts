// The everyday setup tool (experiments/grok-acp/grok-setup.mjs), rehearsed with an invented sign-in,
// an unexecutable stand-in client and piped answers. Nothing is started and no real sign-in is read.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { makeScratch, runClient } from "../experiments/grok-acp/client-scratch.mjs";
import { openDb } from "../src/db.ts";
import { conversationMaxAge, releaseQualified, trialConfig, trialMaxAge } from "../src/grok-native-policy.ts";
import { catalogAt, catalogPath, enabledConversations, nativeReleases } from "../src/native-releases.ts";
import { Registry } from "../src/registry/registry.ts";

const windows = { skip: process.platform !== "win32", timeout: 180_000 };
const tool = fileURLToPath(new URL("../experiments/grok-acp/grok-setup.mjs", import.meta.url));
const qualification = fileURLToPath(new URL("../src/native-qualification.ts", import.meta.url));
// tenant, own account, model: the answers every review starts with. A rehearsal asks for no name.
const start = ["", "yes", ""];

function setup(t: TestContext, account = "auth0|user_SYNTHETIC") {
  // The tool accepts folders only at their real path, and a runner's temporary folder can be a short alias.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "grok-setup-")));
  const data = join(root, "data");
  const sessions = join(root, "local", "AgentConnector", "GrokSessions");
  const profile = join(sessions, "home", ".grok");
  t.after(() => {
    try {
      chmodSync(catalogPath(data), 0o666);
    } catch {}
    rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  mkdirSync(data);
  mkdirSync(profile, { recursive: true });
  openDb(join(data, "ledger.db")).close();
  const client = join(root, "grok.exe");
  writeFileSync(client, "unexecutable test file");
  const expires_at = Date.now() + 60 * 86_400_000;
  const login = {
    auth_mode: "oidc",
    user_id: account,
    key: "placeholder",
    refresh_token: "fake-refresh",
    email: null,
    coding_data_retention_opt_out: true,
    expires_at,
  };
  writeFileSync(join(profile, "auth.json"), JSON.stringify({ "cursor::session": { ...login, oidc_issuer: "https://cursor.com" } }));
  const env = {
    ...process.env,
    LOCALAPPDATA: join(root, "local"),
    AGENT_CONNECTOR_DATA: data,
    AGENT_CONNECTOR_PORT: "47993",
    AGENT_CONNECTOR_GROK_ACP_EXE: client,
    GROK_HOME: join(root, "ordinary"),
    AC_GROK_SETUP_REHEARSAL: "1",
  };
  const run = (args: string[], answers: string[] = [], patch: Record<string, string> = {}, cwd?: string) =>
    spawnSync(process.execPath, [tool, ...args], { encoding: "utf8", env: { ...env, ...patch }, input: answers.join("\n") + "\n", windowsHide: true, cwd });
  const qualified = () => {
    const db = openDb(join(data, "ledger.db"));
    try {
      const registry = new Registry(db);
      const releases = catalogAt(catalogPath(data));
      // What the app's own selector would offer after a restart, by session type. Nothing is prepared or started.
      const offered = nativeReleases(db, registry, data, async () => assert.fail("a view prepares nothing"))
        .view()
        .choices.filter((c) => c.qualified)
        .map((c) => c.mode ?? "trial");
      return { releases, offered, modes: enabledConversations.filter((mode) => releases.length === 1 && releaseQualified(registry, releases[0], mode)) };
    } finally {
      db.close();
    }
  };
  const reports = () => {
    const folder = join(sessions, "reviews");
    const found: Record<string, any>[] = [];
    for (const sitting of existsSync(folder) ? readdirSync(folder) : [])
      for (const file of readdirSync(join(folder, sitting)))
        if (file.startsWith("reviewed-")) found.push(JSON.parse(readFileSync(join(folder, sitting, file), "utf8")));
    return found;
  };
  // A review that stays open: answers are typed as the test goes on.
  const open = (args: string[]) => {
    const child = spawn(process.execPath, [tool, ...args], { env, windowsHide: true, stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const ended = new Promise<number | null>((resolve) => child.once("exit", resolve));
    t.after(() => void child.kill());
    return {
      type: (...answers: string[]) => void child.stdin.write(answers.join("\n") + "\n"),
      async shows(text: string) {
        const until = Date.now() + 60_000;
        while (!stdout.includes(text)) {
          assert.ok(Date.now() < until && child.exitCode === null, "waiting for: " + text + "\n" + stdout + stderr);
          await wait(50);
        }
      },
      ended: async () => ({ status: await ended, stdout, stderr }),
    };
  };
  return { root, data, sessions, client, env, run, open, qualified, reports };
}
const none = { releases: [], offered: [], modes: [] };

test("Cursor models keep separate reviews even for the same account, session type and folder", windows, (t) => {
  const f = setup(t);
  const record = (model: string) =>
    f.run(["review", "team", "--model", model, "--client", f.client], [...start, "pass", "peers", "RECORD"], { AGENT_CONNECTOR_GROK_ACP_EXE: "" });
  for (const alias of ["default", "grok-auto", "gpt-auto", "gpt-5.4 --help", "some/key", "a".repeat(45)]) {
    assert.equal(record(alias).status, 1);
  }
  assert.deepEqual(f.qualified(), none);
  const first = record("grok-4.7");
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.match(first.stdout, /included allowance/);
  const second = record("gpt-5.4");
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.match(second.stdout, /billed separately/);
  const { releases, offered } = f.qualified();
  assert.deepEqual(
    releases.map((r) => r.model),
    ["grok-4.7", "gpt-5.4"],
  );
  assert.deepEqual(offered, ["team", "team"]);
});
test("Team review is separate and needs explicit peer acceptance", windows, (t) => {
  const f = setup(t);
  const refused = f.run(["review", "team"], [...start, "pass", "no", "RECORD"]);
  assert.notEqual(refused.status, 0);
  assert.deepEqual(f.qualified(), none);
  const review = f.run(["review", "team"], [...start, "pass", "peers", "RECORD"]);
  assert.equal(review.status, 0, review.stdout + review.stderr);
  assert.deepEqual(f.qualified().modes, ["team"]);
  assert.deepEqual(f.qualified().offered, ["team"]);
  const report = f.reports().find((r) => r.mode === "team")!;
  for (const op of ["create", "message", "cancel", "cleanup"]) {
    assert.match(report.results[op].evidence, /grok-workbench-trial\.test\.ts: .*Team/);
    assert.match(report.results[op].evidence, /Live run not checked/);
  }
  assert.match(report.results.collaboration.evidence, /team-plans\.test\.ts: Grok Team roles, grok-team\.test\.ts: frames/);
});

test("the setup tool records the session types a person passes, and only those", windows, (t) => {
  const f = setup(t);
  const check = f.run(["check"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /Sign-in: .*\(signed in\)/);
  assert.match(check.stdout, /REHEARSAL stand-in, never started/);
  assert.match(check.stdout, /Agent Connector is closed/);
  assert.deepEqual(f.qualified().modes, []);

  // owner: pass, coding: skip, collaboration: pass and the separate acceptance of agent-started turns, RECORD.
  const review = f.run(["review"], [...start, "pass", "skip", "pass", "peers", "RECORD"]);
  assert.equal(review.status, 0, review.stdout + review.stderr);
  assert.match(review.stdout, /owner: recorded/);
  assert.match(review.stdout, /collaboration: recorded/);
  assert.equal(review.stdout.includes("coding: recorded"), false);
  assert.equal(review.stdout.includes("placeholder") || review.stdout.includes("fake-refresh"), false);
  const first = f.qualified();
  assert.deepEqual(first.modes, ["owner", "collaboration"]);
  assert.equal(first.releases[0].model, "grok-4.7");
  // The review lasts as long as a conversation review may: far beyond the trial's day, under thirty days.
  const lasts = first.releases[0].expires - Date.now();
  assert.ok(lasts > conversationMaxAge - 2 * 3_600_000 && lasts < conversationMaxAge, String(lasts));
  assert.ok(lasts > 29 * trialMaxAge);
  // The product's own selector offers exactly the passed types for that long-lived release, and never the trial.
  assert.deepEqual(first.offered, ["owner", "collaboration"]);

  // A later sitting adds the skipped type under the current review's expiry.
  const later = f.run(["review", "coding"], [...start, "pass", "RECORD"]);
  assert.equal(later.status, 0, later.stdout + later.stderr);
  assert.match(later.stdout, /the current review's time/);
  const second = f.qualified();
  assert.deepEqual(second.modes, ["owner", "coding", "collaboration"]);
  assert.equal(second.releases[0].expires, first.releases[0].expires);
  assert.deepEqual(second.offered, ["owner", "coding", "collaboration"]);
});

test("what the setup tool records says what supports each operation and what this review did not check", windows, (t) => {
  const f = setup(t);
  // A model the supervised exchange never used, with the longest name the product accepts.
  const model = "grok-" + "x".repeat(35);
  const review = f.run(["review"], ["", "yes", model, "pass", "pass", "pass", "peers", "RECORD"]);
  assert.equal(review.status, 0, review.stdout + review.stderr);
  assert.ok(review.stdout.includes("That exchange did not use " + model + "."));
  assert.equal(review.stdout.includes("No exchange has been made"), false);
  assert.match(review.stdout, /TO BE RECORDED AS A REHEARSAL/);
  // The review says what it is, and does not describe the earlier exchange's account as this one.
  assert.match(review.stdout, /This review is offline only\. It does not check whether sessions have run or charges were made/);
  assert.equal(/your Cursor account|No session of these types has run|not yet run/i.test(review.stdout), false);
  const reports = f.reports();
  assert.deepEqual(reports.map((r) => r.mode).sort(), ["coding", "collaboration", "owner"]);
  const suite = readFileSync(fileURLToPath(new URL("./grok-workbench-trial.test.ts", import.meta.url)), "utf8");
  for (const report of reports) {
    assert.equal(report.release.model, model);
    // The reference to the earlier exchange is history: it names its own model, never this setup's, and no account.
    assert.match(report.firstExchange, /^History only: .*another Windows account.*grok-4\.7/);
    assert.equal(report.firstExchange.includes(model) || /your|account auth0/i.test(report.firstExchange), false);
    // Piped input is a rehearsal and is never recorded as a person's decision.
    assert.equal(report.reviewer, "rehearsal");
    const ops = Object.keys(report.results);
    assert.equal(ops.includes("collaboration"), report.mode === "collaboration");
    const texts = ops.map((op) => report.results[op].evidence as string);
    assert.equal(new Set(texts).size, texts.length, "each operation has its own evidence");
    for (const text of texts) {
      assert.match(text, /^REHEARSAL \d{4}-\d\d-\d\d, no owner decision\. /);
      assert.equal(text.includes("Owner in person"), false);
      // The owner's prefix is shorter than the rehearsal's, and no text depends on the model's name.
      assert.ok(text.length <= 200, text);
      assert.equal(text.includes(model), false);
      // Scoped to this review: no claim about what has or has not happened on the setup.
      assert.equal(/not run on this setup|no charge seen/i.test(text), false);
    }
    assert.match(
      report.results.billing.evidence,
      /Accepts Provider Managed charges per turn and a resend after a dropped connection\. Charges not checked in this review\.$/,
    );
    for (const op of ops.filter((name) => name !== "billing"))
      assert.match(report.results[op].evidence, /Offline: grok-workbench-trial\.test\.ts: .+\. Live run not checked in this review\.$/);
    if (report.mode === "collaboration") assert.match(report.results.collaboration.evidence, /Accepts agent-started paid turns\. Offline: /);
    // Stopping is recorded on a check that presses Stop during a turn, not on a declined card.
    assert.match(report.results.cancel.evidence, /: Stop /);
  }
  // The cited checks exist in the cited file.
  for (const title of [
    "offline follow-up uses one authenticated process across serial owner turns, cancellation and revocation",
    "Stop during a running coding turn cancels it, and Stop while an edit waits settles the card",
    "Stop while a peer's message waits for approval settles the card and sends nothing",
    "a qualified peer round trip uses Messenger, owner approval, the real MCP relay and a synthetic recipient",
  ])
    assert.ok(suite.includes('test("' + title + '"'), title);
  // Agent-started turns need their own typed acceptance: without it collaboration is not recorded.
  const g = setup(t);
  const declined = g.run(["review", "collaboration"], [...start, "pass", "no", "RECORD"]);
  assert.equal(declined.status, 1);
  assert.match(declined.stdout, /Collaboration is skipped/);
  assert.deepEqual(g.qualified(), none);
});

test("the setup tool records nothing without the typed confirmations", windows, (t) => {
  const f = setup(t);
  for (const answers of [
    ["", "no"],
    [...start, "skip", "skip", "skip"],
    [...start, "pass", "pass", "pass", "peers", "record"],
    [...start, "pass", "stop"],
    ["", "yes", "grok-auto"],
  ]) {
    const review = f.run(["review"], answers);
    assert.equal(review.status, 1, answers.join(","));
    assert.equal(review.stdout.includes(": recorded"), false);
  }
  // Outside a rehearsal the client must be the verified build, and a rehearsal never accepts another account.
  assert.match(f.run(["check"], [], { AC_GROK_SETUP_REHEARSAL: "0" }).stderr, /missing or is not build/);
  const other = setup(t, "auth0|user_OTHER");
  assert.match(other.run(["review"], [...start, "pass", "pass", "pass", "peers", "RECORD"]).stderr, /only with the invented account/);
  assert.match(f.run(["review", "shell"], []).stderr, /unknown session type/);
  assert.deepEqual(f.qualified(), none);
  assert.deepEqual(other.qualified(), none);
});

test("a rehearsal never starts the client, and a command's temporary folder is its own", windows, async (t) => {
  const f = setup(t);
  for (const command of ["login", "models"]) {
    const refused = f.run([command]);
    assert.equal(refused.status, 1);
    assert.match(refused.stderr, /a rehearsal never starts the client/);
    assert.equal(refused.stdout, "");
    // An unverified client is refused outside a rehearsal as well.
    assert.match(f.run([command], [], { AC_GROK_SETUP_REHEARSAL: "0" }).stderr, /missing or is not build/);
  }

  // A folder left by something else under the old fixed name is never removed.
  const old = join(f.sessions, "client-scratch");
  mkdirSync(old, { recursive: true });
  writeFileSync(join(old, "kept.txt"), "x");
  const one = makeScratch(f.sessions);
  const two = makeScratch(f.sessions);
  assert.notEqual(one.path, two.path);
  assert.ok(one.path.startsWith(join(f.sessions, "client-scratch-")));
  writeFileSync(join(one.path, "temporary.txt"), "x");
  assert.equal(one.remove(), true);
  assert.equal(existsSync(one.path), false);
  assert.equal(existsSync(two.path), true);
  assert.equal(readFileSync(join(old, "kept.txt"), "utf8"), "x");
  // A folder that cannot be removed is reported, not hidden: here another process still works in it.
  const holder = spawn(process.execPath, ["-e", "process.stdout.write('ready'); setTimeout(() => {}, 60000)"], {
    cwd: two.path,
    stdio: ["ignore", "pipe", "ignore"],
  });
  try {
    await new Promise((resolve) => holder.stdout.once("data", resolve));
    assert.equal(two.remove(), false);
    assert.equal(existsSync(two.path), true);
  } finally {
    holder.kill();
    await new Promise((resolve) => holder.once("exit", resolve));
  }
  await wait(200);
  assert.equal(two.remove(), true);
});

test("a review that is about to end stops the tool before any decision is asked for", windows, (t) => {
  const f = setup(t);
  // The folders and settings exist once the tool has run.
  assert.equal(f.run(["check"]).status, 0);
  assert.equal(readFileSync(join(f.sessions, "home", ".grok", "config.toml"), "utf8"), trialConfig);
  // An owner review of exactly this setup with five minutes left, recorded through the product's importer.
  const product = (...args: string[]) => spawnSync(process.execPath, [qualification, ...args], { encoding: "utf8", env: f.env, windowsHide: true });
  const candidate = join(f.root, "candidate.json");
  writeFileSync(
    candidate,
    JSON.stringify({
      installation: f.client,
      home: join(f.sessions, "home"),
      workspace: join(f.sessions, "workspace"),
      version: "2.0.15",
      build: createHash("sha256").update(readFileSync(f.client)).digest("hex"),
      model: "grok-4.7",
      account: "auth0|user_SYNTHETIC",
      tenant: "personal",
      expires: Date.now() + 300_000,
    }),
  );
  const prepared = product("prepare", candidate, "owner");
  assert.equal(prepared.status, 0, prepared.stderr);
  const draft = JSON.parse(prepared.stdout);
  const results = Object.fromEntries(Object.keys(draft.results).map((op) => [op, { passed: true, evidence: "synthetic-" + op }]));
  const reviewed = join(f.root, "reviewed.json");
  writeFileSync(reviewed, JSON.stringify({ ...draft, firstExchange: "synthetic", reviewer: "test", reviewedAt: Date.now() - 1000, results }));
  const recorded = product("record", reviewed);
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.deepEqual(f.qualified().modes, ["owner"]);

  // Adding coding now would need a new expiry, which the importer refuses. The tool says so before asking for a decision.
  const review = f.run(["review", "coding"], [...start, "pass", "RECORD"]);
  assert.equal(review.status, 1);
  assert.match(review.stderr, /the current review of this setup ends at .+Run this again after that time\. Nothing was recorded\./s);
  assert.equal(review.stdout.includes("CODING"), false);
  assert.equal(review.stdout.includes("Type pass"), false);
  assert.deepEqual(f.qualified().modes, ["owner"]);
  assert.deepEqual(f.reports(), []);
});

test("an import that ends with an error stops the rest and must be reconciled first", windows, (t) => {
  const f = setup(t);
  const first = f.run(["review", "owner"], [...start, "pass", "RECORD"]);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  // The release list can no longer be replaced, so the next import fails after its decisions are in the Registry.
  chmodSync(catalogPath(f.data), 0o444);
  const review = f.run(["review", "coding", "collaboration"], [...start, "pass", "pass", "peers", "RECORD"]);
  assert.equal(review.status, 2, review.stdout + review.stderr);
  assert.match(review.stdout, /coding: THE IMPORT ENDED WITH AN ERROR\. Its decisions may or may not be recorded\./);
  assert.match(review.stdout, /Recorded before it: none\. {3}Not attempted: collaboration\./);
  assert.match(review.stdout, /Report in question: .*reviewed-coding\.json/);
  assert.equal(review.stdout.includes("collaboration: recorded"), false);
  // The case is real: coding's decisions were recorded although the command failed. Collaboration's were never sent.
  assert.deepEqual(f.qualified().modes, ["owner", "coding"]);
  const marker = JSON.parse(readFileSync(join(f.sessions, "rehearsal-unreconciled.json"), "utf8"));
  assert.equal(marker.uncertain, "coding");
  assert.deepEqual(marker.notAttempted, ["collaboration"]);
  assert.match(f.run(["check"]).stdout, /an earlier review's import ended with an error/);

  // The next review waits for the owner to check, then goes on with what is missing.
  chmodSync(catalogPath(f.data), 0o666);
  const blocked = f.run(["review", "collaboration"], [...start, "pass", "peers", "RECORD"]);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /may or may not be recorded.*add --reconciled/s);
  assert.deepEqual(f.qualified().modes, ["owner", "coding"]);
  // A sitting that stops before RECORD leaves the warning in place, also with --reconciled.
  assert.equal(f.run(["review", "collaboration", "--reconciled"], [...start, "pass", "peers", "no"]).status, 1);
  assert.equal(existsSync(join(f.sessions, "rehearsal-unreconciled.json")), true);
  const resumed = f.run(["review", "collaboration", "--reconciled"], [...start, "pass", "peers", "RECORD"]);
  assert.equal(resumed.status, 0, resumed.stdout + resumed.stderr);
  assert.deepEqual(f.qualified().modes, ["owner", "coding", "collaboration"]);
  assert.equal(existsSync(join(f.sessions, "rehearsal-unreconciled.json")), false);
});

test("a rehearsal never removes the owner's warning about an unfinished import", windows, (t) => {
  // An invented account the rehearsal refuses, and an owner's marker left by an earlier review.
  const other = setup(t, "auth0|user_OTHER");
  const marker = join(other.sessions, "review-unreconciled.json");
  writeFileSync(marker, JSON.stringify({ uncertain: "coding" }));
  const refused = other.run(["review", "--reconciled"], [...start, "pass", "pass", "pass", "peers", "RECORD"]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /only with the invented account/);
  assert.equal(readFileSync(marker, "utf8"), JSON.stringify({ uncertain: "coding" }));
  // A rehearsal that records does not touch it either.
  const f = setup(t);
  const owners = join(f.sessions, "review-unreconciled.json");
  writeFileSync(owners, JSON.stringify({ uncertain: "owner" }));
  const review = f.run(["review", "owner", "--reconciled"], [...start, "pass", "RECORD"]);
  assert.equal(review.status, 0, review.stdout + review.stderr);
  assert.equal(readFileSync(owners, "utf8"), JSON.stringify({ uncertain: "owner" }));
  assert.deepEqual(f.qualified().modes, ["owner"]);
});

test("the client is named once by its full path, and a failed start still clears its temporary folder", windows, async (t) => {
  const f = setup(t);
  // A relative name, given from the folder that holds the stand-in. The tool works in other folders.
  const check = f.run(["check", "--client", "grok.exe"], [], {}, f.root);
  assert.equal(check.status, 0, check.stderr);
  assert.ok(check.stdout.includes("Client:     " + f.client + "  (REHEARSAL"), check.stdout);
  const review = f.run(["review", "owner", "--client", "grok.exe"], [...start, "pass", "RECORD"], {}, f.root);
  assert.equal(review.status, 0, review.stdout + review.stderr);
  // What was measured and recorded is the full path, not the name as typed.
  assert.equal(f.qualified().releases[0].installation, f.client);
  assert.equal(f.reports()[0].release.installation, f.client);
  // The same name from another folder is another file: it is not found there.
  assert.match(f.run(["check", "--client", "grok.exe"], [], {}, f.sessions).stderr, /missing or is not build/);

  // The one function that starts the client refuses a relative path and starts the full path from any folder.
  assert.throws(() => runClient("grok.exe", [], {}), /must be absolute/);
  const elsewhere = makeScratch(f.sessions);
  const ran = await runClient(process.execPath, ["--version"], { cwd: elsewhere.path, stdio: "ignore" });
  assert.deepEqual(ran, { code: 0 });
  // A start that fails is reported and the command's folder is still removed.
  const failed = await runClient(join(f.root, "absent.exe"), ["models"], { cwd: elsewhere.path, stdio: "ignore" });
  assert.equal(failed.code, null);
  assert.equal(failed.error.code, "ENOENT");
  assert.equal(elsewhere.remove(), true);
  assert.equal(existsSync(elsewhere.path), false);
});

test("a review cannot clear a warning that arrived while it was open, and one review records at a time", windows, async (t) => {
  const f = setup(t);
  const marker = join(f.sessions, "rehearsal-unreconciled.json");
  assert.equal(f.run(["review", "owner"], [...start, "pass", "RECORD"]).status, 0);
  // A coding review waits at its last question. It began without any warning and without --reconciled.
  const coding = f.open(["review", "coding"]);
  coding.type(...start, "pass");
  await coding.shows("Type RECORD");
  // Meanwhile another review's import ends with an error and leaves its warning.
  chmodSync(catalogPath(f.data), 0o444);
  const other = f.run(["review", "collaboration"], [...start, "pass", "peers", "RECORD"]);
  assert.equal(other.status, 2, other.stdout + other.stderr);
  chmodSync(catalogPath(f.data), 0o666);
  const left = readFileSync(marker, "utf8");
  assert.equal(JSON.parse(left).uncertain, "collaboration");
  // The waiting review is confirmed. It records nothing and the warning it never saw stays.
  coding.type("RECORD");
  const late = await coding.ended();
  assert.equal(late.status, 1, late.stdout + late.stderr);
  assert.match(late.stderr, /appeared or changed while this review was open\. Nothing was recorded\./);
  assert.equal(late.stdout.includes("coding: recorded"), false);
  assert.equal(readFileSync(marker, "utf8"), left);
  assert.deepEqual(f.qualified().modes, ["owner", "collaboration"]);

  // The same holds for a review that began with --reconciled on one warning and meets another at the end.
  const reconciling = f.open(["review", "coding", "--reconciled"]);
  reconciling.type(...start, "pass");
  await reconciling.shows("Type RECORD");
  const changed = JSON.stringify({ ...JSON.parse(left), uncertain: "coding", at: "later" });
  writeFileSync(marker, changed);
  reconciling.type("RECORD");
  const stale = await reconciling.ended();
  assert.equal(stale.status, 1, stale.stdout + stale.stderr);
  assert.match(stale.stderr, /appeared or changed while this review was open/);
  assert.equal(readFileSync(marker, "utf8"), changed);

  // While one review records, another stops before it looks at the warning or imports anything.
  const recording = new DatabaseSync(join(f.sessions, "rehearsal-recording.sqlite"));
  recording.exec("BEGIN EXCLUSIVE");
  try {
    const busy = f.run(["review", "coding", "--reconciled"], [...start, "pass", "RECORD"]);
    assert.equal(busy.status, 1, busy.stdout + busy.stderr);
    assert.match(busy.stderr, /another review is recording its decisions/);
    assert.equal(readFileSync(marker, "utf8"), changed);
  } finally {
    recording.exec("ROLLBACK");
    recording.close();
  }
  // With the warning it saw at its start, and nothing in its way, the review goes through and clears that warning.
  const done = f.run(["review", "coding", "--reconciled"], [...start, "pass", "RECORD"]);
  assert.equal(done.status, 0, done.stdout + done.stderr);
  assert.equal(existsSync(marker), false);
  assert.deepEqual(f.qualified().modes, ["owner", "coding", "collaboration"]);
});
