import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { PassThrough } from "node:stream";
import { museBrowserAccount } from "../src/messaging/integrations/muse.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { openDb } from "../src/db.ts";
import { scriptedMuseSession, type MuseMode } from "../src/messaging/integrations/muse-session.ts";
import { Requests } from "../src/requests.ts";
import { musePeer, type MusePeer } from "./fixtures/muse-peer.ts";

const model = "muse-test-1";
const stated = "owner@example.invalid";
const right = { state: "accountLogin", label: stated, credentialRequired: true };

// The session against a scripted in-memory host. The account is synthetic, and no client, profile or credential exists.
function setup(
  t: TestContext,
  scenario: Partial<MusePeer["scenario"]> = {},
  options: { mode?: MuseMode; account?: unknown; supervised?: (id?: string) => boolean } = {},
) {
  const workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-muse-account-")));
  const db = openDb(":memory:");
  const peer = musePeer();
  Object.assign(peer.scenario, { account: right }, scenario);
  const lifetime = new AbortController();
  let disconnected = 0;
  const mode = options.mode ?? "owner";
  const opening = scriptedMuseSession({
    input: peer.input,
    output: peer.output,
    workspace,
    db,
    expectedModel: model,
    account: ("account" in options ? options.account : stated) as string,
    mode,
    requests: mode === "coding" ? new Requests() : undefined,
    signal: lifetime.signal,
    disconnected: () => disconnected++,
    supervised: options.supervised ?? (() => true),
  });
  // A test that expects a refusal attaches its own handler.
  opening.catch(() => {});
  t.after(async () => {
    lifetime.abort();
    await opening.then(
      ({ close }) => close(),
      () => {},
    );
    db.close();
    rmSync(workspace, { recursive: true, force: true });
  });
  const count = (method: string) => peer.methods.filter((m) => m === method).length;
  return { workspace, db, peer, opening, lifetime, count, disconnected: () => disconnected };
}
// The whole error, so nothing the host reported can ride along in it.
const REFUSED = /^Error: The MSP host did not confirm the approved account\.$/;

test("the account is read after the handshake and before the session is created, with no parameters", async (t) => {
  const f = setup(t);
  const { integration } = await f.opening;
  assert.deepEqual(f.peer.methods, ["initialize", "initialized", "account/read", "session/start"]);
  assert.deepEqual(f.peer.calls[2].params, {});
  assert.equal(integration.workbench!.list!(1)[0].state, "idle");
});

const differences: Record<string, unknown> = {
  "another account": { ...right, label: "other@example.invalid" },
  "the same account in another case": { ...right, label: stated.toUpperCase() },
  "the same account with a trailing space": { ...right, label: stated + " " },
  "an empty label": { ...right, label: "" },
  "no label": { state: "accountLogin", credentialRequired: true },
  "a null label": { ...right, label: null },
  "a label that is a number": { ...right, label: 7 },
  "a label that is an object": { ...right, label: { value: stated } },
  "a label that is a list": { ...right, label: [stated] },
  "signed out": { state: "loggedOut", credentialRequired: true },
  "signed out with the stated label": { ...right, state: "loggedOut" },
  "a stored key": { ...right, state: "apiKey" },
  "an environment key": { ...right, state: "envKey" },
  "a lane in another case": { ...right, state: "AccountLogin" },
  "an unknown lane": { ...right, state: "delegated" },
  "no lane": { label: stated, credentialRequired: true },
  "a lane that is a list": { ...right, state: ["accountLogin"] },
  "an endpoint that needs no credential": { ...right, credentialRequired: false },
  "no credential field": { state: "accountLogin", label: stated },
  "a credential field that is text": { ...right, credentialRequired: "true" },
  "a credential field that is a number": { ...right, credentialRequired: 1 },
  "an empty answer": {},
  "the state nested under another name": { account: right },
  "only the label": { label: stated },
};
for (const [name, account] of Object.entries(differences)) {
  test("an account reading is a difference, and no session is created: " + name, async (t) => {
    const f = setup(t, { account });
    await assert.rejects(f.opening, REFUSED);
    assert.deepEqual(f.peer.methods, ["initialize", "initialized", "account/read"]);
    // The connection is closed, which is what stops a started host.
    assert.equal(f.disconnected(), 1);
    await setImmediate();
    assert.equal(f.count("session/start"), 0);
  });
}

test("an account reading that is refused, malformed or never arrives is a difference too", async (t) => {
  const refused = setup(t, { refuse: "account/read" });
  await assert.rejects(refused.opening, REFUSED);
  assert.equal(refused.count("session/start"), 0);
  assert.equal(refused.disconnected(), 1);

  for (const account of ["accountLogin", stated, 7, true, null, [right]]) {
    const malformed = setup(t, { account });
    await assert.rejects(malformed.opening, REFUSED, JSON.stringify(account));
    assert.equal(malformed.count("session/start"), 0);
    assert.equal(malformed.disconnected(), 1);
  }

  const silent = setup(t, { stall: "account/read" });
  for (let i = 0; i < 5; i++) await setImmediate();
  assert.deepEqual(silent.peer.methods, ["initialize", "initialized", "account/read"]);
  // Nothing proceeds without the answer. The start's own clock ends the wait.
  silent.lifetime.abort();
  await assert.rejects(silent.opening, REFUSED);
  assert.equal(silent.count("session/start"), 0);
});

test("the comparison is made in every mode, and a missing owner-stated account is refused before any frame", async (t) => {
  for (const mode of ["owner", "collaboration", "coding"] as const) {
    const other = setup(t, { account: { ...right, label: "other@example.invalid" } }, { mode });
    await assert.rejects(other.opening, REFUSED, mode);
    assert.equal(other.count("session/start"), 0);
    const same = setup(t, {}, { mode });
    await same.opening;
    assert.equal(same.count("session/start"), 1);
  }
  for (const account of [undefined, null, "", "   ", 7, {}, ["x"]]) {
    const f = setup(t, {}, { account });
    await assert.rejects(f.opening, /Invalid supervised/, JSON.stringify(account));
    assert.deepEqual(f.peer.methods, []);
  }
  // A host that happens to report no label never matches an owner who stated none.
  const blank = setup(t, { account: { state: "accountLogin", credentialRequired: true } }, { account: undefined });
  await assert.rejects(blank.opening, /Invalid supervised/);
});

test("an account change around the reading or the opening never leaves a usable session", async (t) => {
  const change = (peer: MusePeer) => peer.notify("account/changed", right);
  // Before the reading is answered.
  const early = setup(t);
  early.peer.scenario.onMethod = (method) => method === "account/read" && change(early.peer);
  await assert.rejects(early.opening, REFUSED);
  assert.equal(early.count("session/start"), 0);

  // After a matching reading, before the session is confirmed.
  const between = setup(t);
  between.peer.scenario.onMethod = (method) => method === "session/start" && change(between.peer);
  await assert.rejects(between.opening);
  assert.equal(between.count("turn/start"), 0);

  // Right behind the session/start result, in the same write and one frame later.
  for (const packed of [true, false]) {
    const f = setup(t);
    f.peer.scenario.afterStart = () => change(f.peer);
    f.peer.scenario.afterStartPacked = packed;
    const opened = await f.opening.catch(() => undefined);
    await setImmediate();
    await setImmediate();
    if (opened) {
      const row = opened.integration.workbench!.list!(1)[0];
      assert.equal(row.state, "closed");
      assert.ok("error" in (await opened.integration.replies!.send(row.sessionId, "owner text")));
    }
    assert.equal(f.count("turn/start"), 0);
    assert.equal(f.disconnected(), 1);
  }
});

test("a matching account does not stand in for the supervision check", async (t) => {
  // Authority is withdrawn while the host answers with the right account.
  const authority = { current: true };
  const f = setup(t, {}, { supervised: () => authority.current });
  f.peer.scenario.onMethod = (method) => {
    if (method === "account/read") authority.current = false;
  };
  await assert.rejects(f.opening, /closed/);
  assert.deepEqual(f.peer.methods, ["initialize", "initialized", "account/read"]);

  // Authority that never covers the new session id: the account matched, and the session still is not handed out.
  const partial = setup(t, {}, { supervised: (id) => id === undefined });
  await assert.rejects(partial.opening, /identity unavailable/);
  assert.equal(partial.count("session/start"), 1);
  assert.equal(partial.disconnected(), 1);

  // An open session with the right account gets no peer route, tools or identity from it.
  const open = setup(t);
  const { integration } = await open.opening;
  for (const key of ["delivery", "sessions", "tools", "identity", "projectTrust"]) assert.equal(Reflect.get(integration, key), undefined);
});

test("nothing of the host's account answer is kept, shown or put in an error", async (t) => {
  const marker = "kept-nowhere-4f1c";
  const answer = { ...right, avatarUrl: "https://example.invalid/" + marker, organization: marker, plan: marker };
  const f = setup(t, { account: answer });
  const { integration } = await f.opening;
  const id = integration.workbench!.list!(1)[0].sessionId;
  assert.ok("id" in (await integration.replies!.send(id, "owner text")));
  f.peer.say("answer");
  f.peer.finish();
  await setImmediate();
  const tables = f.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
  const stored = tables.map(({ name }) => f.db.prepare('SELECT * FROM "' + name + '"').all());
  const shown = [
    integration.workbench!.list!(1),
    integration.workbench!.conversation!(id, 50),
    integration.workbench!.footer!(integration.workbench!.list!(1)[0]),
    integration.billing,
  ];
  assert.equal(JSON.stringify([stored, shown, f.peer.calls]).includes(marker), false);
  // The owner-stated account is not written to the ledger by the comparison either.
  assert.equal(JSON.stringify(stored).includes(stated), false);

  const other = "other-" + marker + "@example.invalid";
  const wrong = setup(t, { account: { ...answer, label: other } });
  const error = await wrong.opening.then(
    () => assert.fail("opened"),
    (e: Error) => e,
  );
  assert.match(String(error), REFUSED);
  assert.equal((error.message + error.stack + JSON.stringify(error)).includes(marker), false);
  assert.equal(JSON.stringify(wrong.peer.calls).includes(marker), false);
});

test("Muse browser approval rejects a same-chunk change immediately after account/read", async () => {
  const input = new PassThrough(),
    output = new PassThrough();
  const frame = (x: object) => JSON.stringify({ jsonrpc: "2.0", ...x }) + "\n";
  input.on("data", (chunk) => {
    const { method, id } = JSON.parse(chunk.toString());
    if (method === "initialize") output.write(frame({ id, result: { experimentalApi: true, museHome: tmpdir() } }));
    if (method === "account/read") output.write(frame({ id, result: right }) + frame({ method: "account/changed", params: { state: "loggedOut" } }));
  });
  await assert.rejects(museBrowserAccount(input, output, tmpdir(), new AbortController().signal), /Account changed/);
});
