// The everyday setup tool (experiments/grok-acp/grok-setup.mjs), rehearsed with an invented sign-in,
// an unexecutable stand-in client and piped answers. Nothing is started and no real sign-in is read.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { openDb } from "../src/db.ts";
import { conversationMaxAge, releaseQualified, trialMaxAge } from "../src/grok-native-policy.ts";
import { catalogAt, catalogPath, enabledConversations, nativeReleases } from "../src/native-releases.ts";
import { Registry } from "../src/registry/registry.ts";

const windows = { skip: process.platform !== "win32", timeout: 120_000 };
const tool = fileURLToPath(new URL("../experiments/grok-acp/grok-setup.mjs", import.meta.url));

function setup(t: TestContext, account = "auth0|user_SYNTHETIC") {
  // The tool accepts folders only at their real path, and a runner's temporary folder can be a short alias.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "grok-setup-")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const data = join(root, "data");
  const profile = join(root, "local", "AgentConnector", "GrokSessions", "home", ".grok");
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
  const run = (args: string[], answers: string[] = [], patch: Record<string, string> = {}) =>
    spawnSync(process.execPath, [tool, ...args], { encoding: "utf8", env: { ...env, ...patch }, input: answers.join("\n") + "\n", windowsHide: true });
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
  return { root, data, run, qualified };
}

test("the setup tool records the session types a person passes, and only those", windows, (t) => {
  const f = setup(t);
  const check = f.run(["check"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /Sign-in: .*\(signed in\)/);
  assert.match(check.stdout, /Agent Connector is closed/);
  assert.deepEqual(f.qualified().modes, []);

  // tenant, own account, model, reviewer, then owner: pass, coding: skip, collaboration: pass, RECORD.
  const review = f.run(["review"], ["", "yes", "", "Rehearsal", "pass", "skip", "pass", "RECORD"]);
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
  const later = f.run(["review", "coding"], ["", "yes", "", "Rehearsal", "pass", "RECORD"]);
  assert.equal(later.status, 0, later.stdout + later.stderr);
  assert.match(later.stdout, /the current review's time/);
  const second = f.qualified();
  assert.deepEqual(second.modes, ["owner", "coding", "collaboration"]);
  assert.equal(second.releases[0].expires, first.releases[0].expires);
  assert.deepEqual(second.offered, ["owner", "coding", "collaboration"]);
  assert.equal(readdirSync(join(f.root, "local", "AgentConnector", "GrokSessions", "reviews")).length, 2);
});

test("the setup tool records nothing without the typed confirmations", windows, (t) => {
  const f = setup(t);
  for (const answers of [
    ["", "no"],
    ["", "yes", "", "Rehearsal", "skip", "skip", "skip"],
    ["", "yes", "", "Rehearsal", "pass", "pass", "pass", "record"],
    ["", "yes", "", "Rehearsal", "pass", "stop"],
    ["", "yes", "grok-auto"],
  ]) {
    const review = f.run(["review"], answers);
    assert.equal(review.status, 1, answers.join(","));
    assert.equal(review.stdout.includes(": recorded"), false);
  }
  // A person is required outside a rehearsal, and a rehearsal never accepts another account.
  assert.match(
    f.run(["review"], ["", "yes"], { AC_GROK_SETUP_REHEARSAL: "0", AGENT_CONNECTOR_GROK_ACP_EXE: join(f.root, "missing.exe") }).stderr,
    /missing or is not build/,
  );
  const other = setup(t, "auth0|user_OTHER");
  assert.match(other.run(["review"], ["", "yes", "", "Rehearsal", "pass", "pass", "pass", "RECORD"]).stderr, /only with the invented account/);
  assert.match(f.run(["review", "shell"], []).stderr, /unknown session type/);
  assert.deepEqual(f.qualified(), { releases: [], offered: [], modes: [] });
  assert.deepEqual(other.qualified(), { releases: [], offered: [], modes: [] });
});
