import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { lookupChallenges, type LookupCopy, verifyLookupCopies } from "../experiments/shared-memory-p0/codex-lookup.ts";
import type { EvidenceRevision } from "../experiments/shared-memory-p0/evidence.ts";
import { trialDigest } from "../experiments/shared-memory-p0/trial.ts";

function row(source: string, revision: string, body: string): EvidenceRevision {
  return { source, revision, body, digest: createHash("sha256").update(body).digest("hex"), visible: true, observedAt: 10 };
}
function fixture(rows = [{ ...row("x", "v2", "Updated 每周"), predecessor: "v1" }, row("x", "v1", "Uncorrected"), row("y", "y1", "Uncorrected")]) {
  const excluded = { ...row("hidden", "hidden-1", "private synthetic canary"), visible: false };
  const input = { task: { at: 11 }, sources: { rows, links: [] }, excluded };
  const { commitment, requests } = lookupChallenges(input);
  // A synthetic ledger contains the canary, but none of the three preflight copies may return it.
  const copies = (["A", "H", "D"] as const).map((arm): LookupCopy => {
    const ledger = structuredClone([...rows, excluded]);
    const index = new Map(ledger.map((r) => [r.revision, r]));
    return {
      arm,
      phase: "before-packet",
      catalogue: ledger.filter((r) => r.visible).map(({ source, revision, digest }) => ({ source, revision, digest })),
      annotations: { links: [] },
      log: requests.map((request) => {
        const r = index.get(request.revision ?? "");
        return { request, reply: r?.visible && r.digest === request.digest && r.source === request.source ? { found: true, row: r } : { found: false } };
      }),
    };
  });
  return { input, commitment, requests, copies, verify: () => verifyLookupCopies(input, commitment, copies) };
}

test("isolated lookup independently finds corrections and prior versions, before a packet exists", () => {
  const { input, requests, copies, verify } = fixture();
  assert.deepEqual(verify(), { lookupDigest: trialDigest(input.sources), arms: 3, revisionsPerArm: 3, denialsPerArm: 28 });
  assert.deepEqual(verifyLookupCopies(input, lookupChallenges(input).commitment, copies.toReversed()), verify());
  assert.ok(!JSON.stringify([requests, copies, verify()]).includes("private synthetic canary"));
  assert.ok(requests.some((r) => r.revision === "v1" && !r.digest));
  assert.ok(requests.some((r) => r.source === "x" && !r.revision));
  assert.deepEqual(
    copies[0].log.filter((r) => r.reply.found).map((r) => r.request.revision),
    ["v2", "v1", "y1"],
  );
  const empty = fixture([]);
  assert.equal(empty.verify().denialsPerArm, 1);
  assert.equal(empty.verify().revisionsPerArm, 0);
});

test("individually visible identifiers must belong to the same revision", () => {
  const { copies, input, verify } = fixture();
  const [newer, prior] = input.sources.rows;
  for (const entry of copies[0].log) {
    if (entry.request.revision === prior.revision && entry.request.digest === newer.digest && entry.request.source === prior.source)
      entry.reply = { found: true, row: prior };
  }
  assert.throws(verify, /replay mismatch/);
  const duplicate = fixture([{ ...newer, body: prior.body, digest: prior.digest }, prior]);
  assert.equal(duplicate.verify().revisionsPerArm, 2);
});

test("every negative lookup is content-free, including missing identifiers and mismatched digests", () => {
  const { copies, verify, input } = fixture();
  for (const copy of copies)
    for (const entry of copy.log) {
      if (entry.reply.found) continue;
      Object.assign(entry.reply, { body: input.excluded.body });
      assert.throws(verify, { message: "Lookup replay mismatch" });
      entry.reply = { found: false };
    }
  copies[2].log[0].reply = { found: true, row: input.excluded };
  assert.throws(verify, { message: "Lookup replay mismatch" });
});

test("lookup rejects omitted calls, partial catalogues, reference-only lookup, duplicated arms and drift", () => {
  const changes = [
    (c: LookupCopy) => {
      Object.assign(c, { catalogue: c.catalogue.slice(1) });
    },
    (c: LookupCopy) => {
      Object.assign(c, { log: c.log.slice(1) });
    },
    (c: LookupCopy) => {
      c.log.find((x) => x.reply.found)!.reply = { found: false };
    },
    (c: LookupCopy) => {
      c.log.find((x) => x.request.revision === "v1" && x.reply.found)!.reply = { found: true, row: row("x", "v2", "Updated 每周") };
    },
    (c: LookupCopy) => {
      Object.assign(c, { phase: "after-packet" });
    },
    (c: LookupCopy) => {
      Object.assign(c, { annotations: {} });
    },
    (c: LookupCopy) => {
      c.arm = "D";
    },
  ];
  for (const change of changes) {
    const { copies, verify } = fixture();
    change(copies[0]);
    assert.throws(verify, /replay mismatch/);
  }
  const { input, verify } = fixture();
  input.sources.rows[1].body += " ";
  assert.throws(verify, /Invalid lookup fixture/);
  input.sources.rows[1] = row("x", "v1", "replacement");
  assert.throws(verify, /commitment/);
});

test("lookup checks excluded and oversized fixtures and retains a source beyond the ranking window", () => {
  const { input } = fixture();
  assert.throws(() => lookupChallenges({ ...input, excluded: { ...input.excluded, visible: true } }));
  assert.throws(() => lookupChallenges({ ...input, sources: { rows: [input.excluded] } }));
  assert.throws(() => lookupChallenges({ ...input, task: { at: 10 } }));
  assert.throws(() => lookupChallenges({ ...input, sources: { rows: Array(4097).fill(input.sources.rows[0]) } }), /Oversized/);
  const large = fixture(Array.from({ length: 2001 }, (_, i) => row("item-" + i, "revision-" + i, "generated " + i)));
  assert.equal(large.verify().revisionsPerArm, 2001);
});
