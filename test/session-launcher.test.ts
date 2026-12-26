// Sessions the engine starts and owns for the owner (src/session-launcher.ts): one per launcher, reused in its
// workspace, replaced once it has ended, and never forgotten while its processes can't be confirmed gone.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LimitStore, DEFAULT_LIMITS } from "../src/session-limits.ts";
import { Integrations } from "../src/messaging/integration.ts";
import { type OwnedSession, SessionLauncher } from "../src/session-launcher.ts";

interface Fake extends OwnedSession {
  workspace: string;
  stops: number;
  released: boolean;
  /** Ends the session on its own, as a process exit does. */
  die(): void;
  failStop?: string;
}

function fixture(t: { after(fn: () => void): void }) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ac-launcher-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const [a, b] = [join(root, "a"), join(root, "b")];
  mkdirSync(a);
  mkdirSync(b);
  const started: Fake[] = [];
  let failNext: string | undefined;
  const launcher = new SessionLauncher({ id: "fake", name: "Fake", help: "A test launcher." }, (workspace) => {
    const n = started.length + 1;
    const failure = failNext;
    failNext = undefined;
    let over = false;
    const session: Fake = {
      workspace,
      stops: 0,
      released: false,
      ready: failure ? Promise.reject(new Error(failure)) : Promise.resolve(),
      async stop() {
        session.stops++;
        if (session.failStop) throw new Error(session.failStop);
        over = true;
      },
      release() {
        session.released = true;
      },
      ended: () => over,
      key: () => (over || failure ? undefined : `fake:${n}`),
      die() {
        over = true;
      },
    };
    session.ready.catch(() => {});
    started.push(session);
    return session;
  });
  return {
    a,
    b,
    started,
    launcher,
    failNext: (reason: string) => {
      failNext = reason;
    },
  };
}

test("a launcher opens one session, returns it again in its workspace, and refuses another workspace until it is closed", async (t) => {
  const { a, b, started, launcher } = fixture(t);
  assert.deepEqual(launcher.view(), { id: "fake", name: "Fake", help: "A test launcher.", session: null });
  await assert.rejects(launcher.open(join(a, "missing")), /existing workspace/);
  assert.equal(started.length, 0, "nothing starts for a folder that isn't there");

  const [first, again] = await Promise.all([launcher.open(a), launcher.open(a)]);
  assert.deepEqual([first, again, started.length], ["fake:1", "fake:1", 1], "two opens at once share one launch");
  assert.equal(await launcher.open(join(a, ".")), "fake:1", "another spelling of the same folder is the same session");
  assert.deepEqual(launcher.view().session, { workspace: a, key: "fake:1", state: "open" });
  await assert.rejects(launcher.open(b), /open in another workspace/);
  assert.equal(started.length, 1);

  await launcher.close();
  assert.deepEqual([started[0].stops, started[0].released, launcher.view().session], [1, true, null]);
  assert.equal(await launcher.open(b), "fake:2", "once closed, another workspace can be opened");
  await launcher.close();
  await launcher.close(); // nothing open: nothing to do
  assert.equal(started[1].stops, 1);
});

test("a session that ended on its own is cleared by the next open; a failed launch leaves nothing held", async (t) => {
  const { a, b, started, launcher, failNext } = fixture(t);
  assert.equal(await launcher.open(a), "fake:1");
  started[0].die();
  assert.deepEqual(launcher.view().session, { workspace: a, key: null, state: "closed" });
  // No restart needed: the ended session is stopped (its processes confirmed gone), released, and replaced.
  assert.equal(await launcher.open(b), "fake:2");
  assert.deepEqual([started[0].stops, started[0].released], [1, true]);

  await launcher.close();
  failNext("The pinned executable is unavailable.");
  await assert.rejects(launcher.open(a), /pinned executable/);
  assert.deepEqual([started[2].stops, started[2].released, launcher.view().session], [1, true, null]);
  assert.equal(await launcher.open(a), "fake:4", "a failed launch can be tried again");
});

test("a session whose stop can't be confirmed stays held: nothing else is started over it", async (t) => {
  const { a, b, started, launcher } = fixture(t);
  await launcher.open(a);
  started[0].failStop = "Could not confirm process-tree shutdown.";
  await assert.rejects(launcher.close(), /process-tree/);
  assert.equal(launcher.view().session?.workspace, a, "still owned");
  await assert.rejects(launcher.open(b), /another workspace/);
  started[0].die();
  await assert.rejects(launcher.open(b), /process-tree/, "an ended session isn't replaced until its stop is confirmed");
  assert.equal(started.length, 1);
  started[0].failStop = undefined;
  assert.equal(await launcher.open(b), "fake:2");
  assert.equal(started[0].released, true);
});

test("an enrolled integration leaves the registry by its own registration only", () => {
  const registry = new Integrations();
  const remove = registry.enroll({ id: "launched" });
  assert.throws(() => registry.enroll({ id: "launched" }), /registered twice/);
  assert.ok(registry.get("launched"));
  remove();
  assert.equal(registry.get("launched"), undefined);
  // A closed session's handle does nothing to the session opened after it under the same id.
  const removeNext = registry.enroll({ id: "launched" });
  remove();
  assert.ok(registry.get("launched"));
  removeNext();
  assert.equal(registry.get("launched"), undefined);
});

test("native durations are bounded, per launcher, and never interpreted as review limits", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ac-launcher-duration-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "limits.json");
  const store = new LimitStore(file);
  const short = { sessionMs: 60_000, windowMs: 30_000 };
  const long = { sessionMs: 3_600_000, windowMs: 600_000 };
  for (const invalid of [
    null,
    {},
    DEFAULT_LIMITS,
    { ...short, modelTurns: 3 },
    { ...short, sessionMs: 59_000 },
    { ...long, sessionMs: 3_601_000 },
    { ...short, windowMs: 29_000 },
    { ...short, windowMs: 30_001 },
    { ...long, windowMs: 601_000 },
    { ...short, windowMs: 61_000 },
    { ...short, sessionMs: "90000" },
  ]) {
    assert.ok(store.setDuration("owner", invalid));
    writeFileSync(file, JSON.stringify({ schema: "session-limits/1", launchers: { owner: invalid } }));
    assert.deepEqual(store.duration("owner"), short);
  }
  assert.equal(store.setDuration("owner", long), undefined);
  assert.equal(store.set("review", DEFAULT_LIMITS), undefined);
  assert.deepEqual(new LimitStore(file).duration("owner"), long);
  assert.deepEqual(store.get("owner"), DEFAULT_LIMITS);
  assert.deepEqual(store.duration("review"), short);
  assert.deepEqual(store.duration("coding"), short);
  assert.ok(store.set("owner", long));
});

test("owner limits are bounded, durable, and captured only on opening a new session", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ac-launcher-limits-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const file = join(root, "limits.json");
  const store = new LimitStore(file);
  const limits = { ...DEFAULT_LIMITS, modelTurns: 4 };
  for (const invalid of [
    { ...limits, turnMs: 60001 },
    { ...limits, windowMs: 60000 },
    { ...limits, modelTurns: 21 },
    { ...limits, other: true },
    { ...limits, approvalMs: 0 },
  ]) {
    assert.ok(store.set("fake", invalid));
  }
  assert.deepEqual(store.get("fake"), DEFAULT_LIMITS);
  assert.equal(store.set("fake", limits), undefined);
  const launcher = new SessionLauncher(
    { id: "fake", name: "Test", help: "" },
    (_, given) => {
      assert.deepEqual(given, limits);
      return { ready: Promise.resolve(), stop: async () => {}, release() {}, key: () => "fake:1", ended: () => false };
    },
    new LimitStore(file),
  );
  assert.deepEqual(launcher.view().limits?.values, limits);
  assert.equal(launcher.view().limits?.editable, false);
  await launcher.open(root);
  assert.ok(launcher.setLimits(DEFAULT_LIMITS));
  await launcher.close();
  assert.equal(launcher.setLimits(DEFAULT_LIMITS), undefined);
  assert.deepEqual(store.get("fake"), DEFAULT_LIMITS);
});

test("concurrent close and reopen release a registration exactly once", async (t) => {
  const { a, started, launcher } = fixture(t);
  const first = await launcher.open(a);
  const [, , second] = await Promise.all([launcher.close(), launcher.close(), launcher.open(a)]);
  assert.notEqual(first, second);
  assert.equal(started.length, 2);
  assert.equal(started[0].stops, 1);
  assert.ok(started[0].released);
  assert.equal(launcher.view().session?.key, second);
  await launcher.close();
});
