import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { createStudyAccess, preflightStudyLookup } from "../experiments/codex-qualification/study-access.ts";
import { studyWire } from "../experiments/codex-qualification/study-wire.ts";
import { lookupChallenges, verifyLookupCopies } from "../experiments/shared-memory-p0/codex-lookup.ts";
import { trialDigest } from "../experiments/shared-memory-p0/trial.ts";
import { assemble } from "../experiments/shared-memory-p0/packet.ts";

function row(body: string) {
  return { source: randomUUID(), revision: randomUUID(), body, digest: createHash("sha256").update(body).digest("hex"), visible: true, observedAt: 1 };
}
function fixture(toolLimit = 8) {
  const prior = row("Calendar before");
  const latest = { ...row("Calendar now"), source: prior.source, predecessor: prior.revision };
  const sources = { rows: [latest, prior, row("Time")] };
  const identity = { unit: randomUUID(), enrollment: randomUUID() };
  const cancel = new AbortController();
  let live = true;
  const guard = { current: () => live, signal: cancel.signal, lookupDigest: trialDigest(sources), deadlineAtMs: performance.now() + 60_000, toolLimit };
  const open = () => createStudyAccess({ ...identity, sources, ...guard });
  const key = ({ source, revision, digest }: typeof prior) => ({ source, revision, digest });
  return {
    prior,
    latest,
    key,
    sources,
    identity,
    cancel,
    guard,
    open,
    revoke: () => {
      live = false;
    },
    resume: () => {
      live = true;
    },
  };
}

test("free-order generated access returns complete frozen history without requiring a catalogue or a frame", () => {
  const { prior, latest, key, sources, identity, open } = fixture();
  const access = open();
  const expected = structuredClone(latest);
  latest.body = "changed";
  const call = (id: string, args: unknown) => JSON.parse(access.call(identity, id, "study_lookup", args));
  assert.deepEqual(call("prior", key(prior)), { found: true, row: prior });
  assert.deepEqual(call("mixed", { ...key(prior), digest: latest.digest }), { found: false });
  assert.deepEqual(call("partial", { revision: prior.revision }), { found: false });
  assert.deepEqual(call("extra", { ...key(prior), unit: identity.unit }), { found: false });
  assert.deepEqual(call("latest", key(latest)), { found: true, row: expected });
  assert.deepEqual(JSON.parse(access.call(identity, "list", "study_catalogue", {})), { catalogue: sources.rows.map(key), annotations: {} });
  assert.deepEqual(call("again", key(prior)), { found: true, row: prior });
  assert.throws(() => access.release(identity));
});

test("free-order preflight uses the same handler for all historical revisions and denial challenges", () => {
  const { sources } = fixture();
  const input = { sources, task: { at: 2 }, excluded: { ...row("hidden"), visible: false } };
  const { commitment, requests } = lookupChallenges(input);
  const copies = (["A", "D", "H"] as const).map((arm) => preflightStudyLookup(arm, sources, requests));
  assert.equal(verifyLookupCopies(input, commitment, copies).lookupDigest, trialDigest(sources));
  assert.ok(copies.every((copy) => copy.log.filter((l) => l.reply.found).length === sources.rows.length));
});

test("access is bound to one unit, enrollment, projection, budget and use of each invocation", () => {
  const { open, guard, identity, sources } = fixture(2);
  assert.throws(() => createStudyAccess({ ...identity, sources, ...guard, lookupDigest: trialDigest({}) }));
  const access = open();
  for (const bad of [{ unit: randomUUID() }, { enrollment: randomUUID() }]) {
    const altered = { ...identity, ...bad };
    assert.throws(() => access.release(altered));
    assert.throws(() => access.call(altered, "one", "study_catalogue", {}));
  }
  access.release(identity);
  assert.throws(() => access.release(identity));
  const deliver = access.prepare(identity, "one", "study_catalogue", {});
  assert.throws(() => access.call(identity, "one", "study_catalogue", {}));
  deliver();
  assert.throws(deliver);
  assert.equal(access.call(identity, "two", "study_lookup", {}), '{"found":false}');
  assert.throws(() => access.call(identity, "three", "study_catalogue", {}));
  for (const [name, args] of [
    ["other", {}],
    ["study_catalogue", { x: 1 }],
    ["study_catalogue", new Date()],
    ["study_lookup", Object.defineProperty({}, "secret", { value: 1 })],
  ] as const)
    assert.throws(() => open().call(identity, "fresh", name, args));
});

test("stopped, revoked, expired and closed assignments cannot release pending replies or emit more data", (t) => {
  let clock = 1000;
  t.mock.method(performance, "now", () => clock);
  for (const cause of ["cancel", "revoke", "expire", "close", "identity"] as const) {
    const { open, identity, cancel, guard, revoke, resume } = fixture();
    const access = open();
    const pending = access.prepare(identity, "one", "study_catalogue", {});
    if (cause === "cancel") cancel.abort();
    if (cause === "revoke") revoke();
    if (cause === "expire") clock = guard.deadlineAtMs;
    if (cause === "close") access.close();
    if (cause === "identity") identity.unit = randomUUID();
    assert.throws(pending);
    resume();
    assert.throws(() => access.call(identity, "two", "study_catalogue", {}));
    assert.throws(() => access.release(identity));
    assert.throws(pending);
  }
});

test("the actual scripted turn checks the host before releasing the packet and every result", () => {
  for (const before of [true, false]) {
    const { identity, guard, sources, revoke } = fixture();
    const task = { at: 2 };
    const args = { ...identity, task, sources, objective: "Calendar", taskRevision: "1", nominations: [] };
    const frame = assemble(sources, task, { ...identity, taskRevision: "1", query: "Calendar", delivery: "push", selector: "fts5-bm25-v1", budget: 2048 }).text;
    const wire = studyWire({ ...args, frame, arm: "D" }, guard);
    if (before) revoke();
    else {
      const input = wire.input;
      assert.equal(input[0].text, frame);
      const message = (role: string, ...texts: string[]) => ({
        type: "message",
        id: randomUUID(),
        role,
        content: texts.map((text) => ({ type: "input_text", text })),
      });
      const request = wire.respond([
        message("developer", "startup"),
        message("developer", "skills", "settings"),
        message("user", "environment"),
        message("user", ...input.map((i) => i.text)),
      ]);
      assert.equal(request.name, "study_catalogue");
      revoke();
      assert.throws(() => wire.reply(request.call_id!, request.name!, {}), /access denied/);
    }
    assert.throws(() => wire.input);
    assert.throws(wire.check);
  }
});
