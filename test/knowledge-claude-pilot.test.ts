import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { openDb } from "../src/db.ts";
import { CONTEXT_FIRST, ClaudeReadPilot, type ClaudeReadTask, ClaudeTaskGrantEnded, ClaudeTaskTeardownError } from "../src/knowledge/claude-read-pilot.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { EnrollmentError, KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { ClaudeTaskReads } from "../src/knowledge/task-reads.ts";
import { Projects } from "../src/messaging/projects.ts";

const windows = { skip: process.platform !== "win32" };
function setup(
  t: TestContext,
  launch: (task: ClaudeReadTask, store: ClaudeTaskReads) => Promise<string>,
  observations = false,
  operations?: readonly ("search" | "read" | "propose" | "context")[],
) {
  const temp = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(temp, "ac-pilot-"));
  const db = openDb(":memory:");
  t.after(() => {
    db.close();
    const path = realpathSync.native(root);
    assert.ok(path === root && dirname(path) === temp && basename(path).startsWith("ac-pilot-"));
    rmSync(path, { recursive: true });
  });
  const registered = new Projects(db).register(root);
  assert.ok(registered.ok);
  const enrollment = randomUUID();
  const owner = new KnowledgeEnrollment(db);
  owner.change({ action: "enroll", id: enrollment, root: registered.root });
  const item = randomUUID();
  new OwnerCuration(db, owner).change({ action: "submit", enrollment, item, id: item, predecessor: null, body: "Synthetic violet evidence." });
  const profile = "a".repeat(64);
  const store = new ClaudeTaskReads(db);
  const pilot = new ClaudeReadPilot(db, store, profile, (task) => launch(task, store), undefined, undefined, observations, operations);
  pilot.change({ action: "trust", launchProfile: profile, epoch: null });
  pilot.change({ action: "collection", enrollment, collection: null, name: "Trial", includeNew: true });
  const first = pilot.view(enrollment);
  pilot.change({ action: "classify", enrollment, collection: first.collection?.id, items: [item], share: true });
  const state = pilot.view(enrollment);
  assert.ok(state.collection && state.epoch);
  return { pilot, store, profile, enrollment, item, request: { prompt: "Look up violet.", enrollment, collection: state.collection.id, epoch: state.epoch } };
}

test("task authorization issues a fresh read grant only at ready and ends it on completion", windows, async (t) => {
  let caller: Pick<ClaudeReadTask, "unit" | "audience" | "profile"> | null = null;
  const { pilot, store, request, item } = setup(t, async (task, reads) => {
    caller = { unit: task.unit, audience: task.audience, profile: task.profile };
    assert.equal(
      reads.search(caller, "violet", randomUUID(), () => true),
      null,
    );
    const sessionId = randomUUID();
    task.ready(sessionId, () => true);
    assert.throws(() => task.ready(sessionId, () => true));
    const page = reads.search(caller, "violet", randomUUID(), () => true);
    assert.equal(page?.authorizedEnrollment, task.enrollment);
    assert.equal(page?.matches[0]?.revision, item);
    return "Synthetic answer";
  });
  assert.deepEqual(await pilot.run(request, new AbortController().signal, () => {}), { answer: "Synthetic answer" });
  assert.equal(
    store.search(caller, "violet", randomUUID(), () => true),
    null,
  );
  assert.equal(pilot.view(request.enrollment).active, null);
});

test("withdrawal and re-enablement during launch cannot revive the pending task", windows, async (t) => {
  const entered = Promise.withResolvers<ClaudeReadTask>();
  const proceed = Promise.withResolvers<void>();
  const { pilot, profile, request } = setup(t, async (task) => {
    entered.resolve(task);
    await proceed.promise;
    task.ready(randomUUID(), () => true);
    return "Unreachable";
  });
  const pending = pilot.run(request, new AbortController().signal, () => {});
  const task = await entered.promise;
  await assert.rejects(() => pilot.run(request, new AbortController().signal, () => {}));
  pilot.change({ action: "withdraw-trust", launchProfile: profile, epoch: request.epoch });
  const withdrawn = pilot.view(request.enrollment);
  pilot.change({ action: "trust", launchProfile: profile, epoch: withdrawn.epoch });
  assert.equal(task.signal.aborted, true);
  proceed.resolve();
  await assert.rejects(pending);
  assert.deepEqual(pilot.view(request.enrollment).units, []);
});

test("late owner stop discards a buffered result and closes the unit after relay access", windows, async (t) => {
  const entered = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  const { pilot, request } = setup(t, async (task) => {
    task.ready(randomUUID(), () => true);
    entered.resolve();
    await proceed.promise;
    return "Buffered synthetic reply";
  });
  const disconnect = new AbortController();
  const pending = pilot.run(request, disconnect.signal, () => {});
  await entered.promise;
  disconnect.abort();
  assert.deepEqual(pilot.view(request.enrollment).units, []);
  proceed.resolve();
  await assert.rejects(pending);
});

test("shutdown distinguishes a cleanly cancelled launch from unconfirmed native teardown", windows, async (t) => {
  for (const unconfirmed of [false, true]) {
    const launching = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const { pilot, request } = setup(t, async () => {
      launching.resolve();
      await gate.promise;
      throw unconfirmed ? new ClaudeTaskTeardownError() : Error("Cancelled launch.");
    });
    const run = pilot.run(request, new AbortController().signal, () => {});
    await launching.promise;
    const joined = pilot.shutdown();
    gate.resolve();
    await assert.rejects(run);
    if (unconfirmed) await assert.rejects(joined, ClaudeTaskTeardownError);
    else await joined;
  }
});

test("a teardown failure before shutdown prevents another native launch and remains visible to a later join", windows, async (t) => {
  let launches = 0;
  const { pilot, request } = setup(t, async () => {
    launches++;
    throw new ClaudeTaskTeardownError();
  });
  const run = () => pilot.run(request, new AbortController().signal, () => {});
  await assert.rejects(run, ClaudeTaskTeardownError);
  await assert.rejects(run);
  assert.equal(launches, 1);
  await assert.rejects(pilot.shutdown(), ClaudeTaskTeardownError);
});

test("observations are a per-task owner choice, offered only by an engine whose launch profile includes them", windows, async (t) => {
  const BODY = "Synthetic violet evidence.";
  const digest = createHash("sha256").update(BODY).digest("hex");
  const outcomes: Array<string | null> = [];
  const launch = async (task: ClaudeReadTask, reads: ClaudeTaskReads) => {
    const caller = { unit: task.unit, audience: task.audience, profile: task.profile };
    task.ready(randomUUID(), () => true);
    const revision = reads.search(caller, "violet", randomUUID(), () => true)!.matches[0].revision;
    outcomes.push(reads.propose(caller, { revision, digest, start: 10, end: 16 }, randomUUID(), () => true)?.candidate.status ?? null);
    return "Synthetic answer";
  };
  const plain = setup(t, launch);
  assert.equal(plain.pilot.view(plain.enrollment).observations, false);
  for (const observe of [true, "yes"]) await assert.rejects(plain.pilot.run({ ...plain.request, observe }, new AbortController().signal, () => {}));
  await plain.pilot.run(plain.request, new AbortController().signal, () => {});
  const enabled = setup(t, launch, true);
  assert.equal(enabled.pilot.view(enabled.enrollment).observations, true);
  await enabled.pilot.run(enabled.request, new AbortController().signal, () => {});
  await enabled.pilot.run({ ...enabled.request, observe: true }, new AbortController().signal, () => {});
  assert.deepEqual(outcomes, [null, null, "candidate"]);
});

test("an answer finished after the unit's grant ended is withheld as a grant-ended refusal", windows, async (t) => {
  const { pilot, request } = setup(t, async (task, reads) => {
    task.ready(randomUUID(), () => true);
    reads.revoke(task.unit);
    return "Synthetic answer";
  });
  await assert.rejects(
    () => pilot.run(request, new AbortController().signal, () => {}),
    (error) => error instanceof ClaudeTaskGrantEnded && error instanceof EnrollmentError,
  );
  // Any other post-launch failure stays an ordinary refusal.
  const other = setup(t, async (task) => {
    task.ready(randomUUID(), () => true);
    return "x".repeat(32769);
  });
  await assert.rejects(
    () => other.pilot.run(other.request, new AbortController().signal, () => {}),
    (error) => error instanceof EnrollmentError && !(error instanceof ClaudeTaskGrantEnded),
  );
});

test("a context unit's owner turn asks for memory_context first, and its budget defaults to 2,048 bytes", windows, async (t) => {
  let prompt = "";
  let bytes = -1;
  const { pilot, request } = setup(
    t,
    async (task, reads) => {
      prompt = task.prompt;
      task.ready(randomUUID(), () => true);
      const packet = reads.context(task, randomUUID(), () => true);
      assert.ok(packet && packet.entries.length === 1, "the default budget admits the packet");
      bytes = reads.contextRecords(task.unit).slot!.bytes;
      return "Synthetic answer";
    },
    false,
    ["context", "search", "read"],
  );
  // No budget named: the default applies. An explicit budget is still validated.
  await assert.rejects(() => pilot.run({ ...request, context: { query: "violet evidence", budget: 1.5 } }, new AbortController().signal, () => {}));
  assert.deepEqual(await pilot.run({ ...request, context: { query: "violet evidence" } }, new AbortController().signal, () => {}), {
    answer: "Synthetic answer",
  });
  assert.ok(prompt.startsWith(CONTEXT_FIRST), prompt);
  assert.ok(prompt.endsWith(request.prompt));
  assert.ok(bytes > 0 && bytes <= 2048);
});
