import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { openDb } from "../src/db.ts";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { PinnedSourceReads } from "../src/knowledge/pinned-source.ts";
import { Projects } from "../src/messaging/projects.ts";

test("pinned source disclosure intersects live grant, recipient, current project and exact owner revision", { skip: process.platform !== "win32" }, () => {
  const temp = realpathSync.native(tmpdir());
  const workspace = mkdtempSync(join(temp, "knowledge-read-"));
  const db = openDb(":memory:");
  try {
    const projects = new Projects(db);
    const registered = projects.register(workspace);
    assert.ok(registered.ok);
    const nested = join(workspace, "nested");
    mkdirSync(nested);
    const other = projects.register(nested);
    assert.ok(other.ok);
    projects.allow(other.root, registered.root);
    const enrollment = randomUUID();
    const revision = randomUUID();
    const quote = "The synthetic run returned a violet label.";
    const digest = createHash("sha256").update(quote).digest("hex");
    const owner = new KnowledgeEnrollment(db);
    const store = new OwnerCuration(db, owner);
    owner.change({ action: "enroll", root: registered.root, id: enrollment });
    const submission = { action: "submit", enrollment, item: revision, id: revision, predecessor: null, body: quote };
    store.change(submission);
    const pin = new PinnedSourceReads(db);
    const grant = { unit: randomUUID(), audience: randomUUID(), enrollment, revision, digest, expiresAt: Date.now() + 60000 };
    const context = { unit: grant.unit, audience: grant.audience, workspace };
    const source = pin.read(grant, context, revision);
    assert.deepEqual(source, {
      version: 1,
      kind: "project-evidence",
      provenance: "owner-submission",
      source: revision,
      revision,
      digest,
      observedAt: store.read(enrollment, revision).rows[0].observedAt,
      quote,
    });
    // Enrollment alone, stale sessions and unknown identity bring no memory rights. An allowed messaging direction has no effect.
    assert.equal(pin.read(null, context, revision), null);
    assert.equal(pin.read(grant, null, revision), null);
    for (const mismatch of [{ unit: randomUUID() }, { audience: randomUUID() }, { workspace: nested }, { workspace: join(workspace, "absent") }])
      assert.equal(pin.read(grant, { ...context, ...mismatch }, revision), null);
    for (const mismatch of [{ enrollment: randomUUID() }, { expiresAt: Date.now() }, { expiresAt: NaN }, { digest: "0".repeat(64) }])
      assert.equal(pin.read({ ...grant, ...mismatch }, context, revision), null);
    const otherId = randomUUID();
    assert.equal(pin.read(grant, context, otherId), null);
    store.change({ ...submission, id: otherId, item: otherId });
    assert.equal(pin.read(grant, context, otherId), null);
    // A correction invalidates the earlier head. A successor is not implicitly pinned.
    const successor = randomUUID();
    store.change({ ...submission, action: "correct", id: successor, predecessor: revision, grounds: "New synthetic source revision." });
    assert.equal(pin.read(grant, context, revision), null);
    assert.equal(pin.read(grant, context, successor), null);
    const fresh = { ...grant, revision: successor };
    assert.equal(pin.read(fresh, context, successor)?.quote, quote);
    store.change({ ...submission, action: "delete", id: randomUUID(), predecessor: successor });
    assert.equal(pin.read(fresh, context, successor), null);
    const otherGrant = { ...grant, revision: otherId };
    assert.equal(pin.read(otherGrant, context, otherId)?.quote, quote);
    owner.change({ action: "withdraw", id: enrollment });
    assert.equal(pin.read(otherGrant, context, otherId), null);
    owner.change({ action: "enroll", root: registered.root, id: randomUUID() });
    assert.equal(pin.read(otherGrant, context, otherId), null);
  } finally {
    db.close();
    const target = realpathSync.native(workspace);
    assert.ok(target === workspace && dirname(target) === temp && basename(target).startsWith("knowledge-read-"));
    rmSync(target, { recursive: true, force: true });
  }
});
