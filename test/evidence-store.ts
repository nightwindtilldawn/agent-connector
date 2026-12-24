// What every test of the engine's own knowledge store starts from: one real folder registered and enrolled, an owner
// to submit and correct records, and the store agents read through, on a clock the test holds. Generated data only.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { OwnerCuration } from "../src/knowledge/curation.ts";
import { KnowledgeEnrollment } from "../src/knowledge/enrollment.ts";
import { ClaudeTaskReads, type ProposalLimits } from "../src/knowledge/task-reads.ts";
import type { ReadLimits } from "../src/knowledge/read-budget.ts";
import { Projects } from "../src/messaging/projects.ts";
import { freshLedger } from "./ledger.ts";

export const sha = (text: string) => createHash("sha256").update(text).digest("hex");

export interface EvidenceOptions {
  /** The temporary folder's name starts with this. */
  prefix: string;
  /** Any text; the profile is its digest. */
  profile: string;
  limits?: ReadLimits;
  proposalLimits?: ProposalLimits;
  /** Shares a collection of this name with the audience and trusts the profile. Without it the test does both itself. */
  collection?: { name: string; includeNew: boolean };
}

export function evidenceStore(t: TestContext, { prefix, profile: words, limits, proposalLimits, collection }: EvidenceOptions) {
  const temp = realpathSync.native(tmpdir());
  const dir = mkdtempSync(join(temp, prefix));
  const path = join(dir, "test.db"),
    workspace = join(dir, "workspace");
  mkdirSync(workspace);
  const db = freshLedger(path);
  t.after(() => {
    db.close();
    const target = realpathSync.native(dir);
    assert.ok(target === dir && dirname(target) === temp && basename(target).startsWith(prefix));
    rmSync(target, { recursive: true, maxRetries: 3, retryDelay: 200 });
  });
  const p = new Projects(db).register(workspace);
  assert.ok(p.ok);
  const enrollment = randomUUID(),
    audience = randomUUID(),
    profile = sha(words);
  const owner = new KnowledgeEnrollment(db);
  owner.change({ action: "enroll", id: enrollment, root: p.root });
  const curation = new OwnerCuration(db, owner);
  let now = Date.now();
  const clock = () => now;
  const store = new ClaudeTaskReads(db, limits, clock, proposalLimits);
  if (collection) {
    store.configure(enrollment, { name: collection.name, audience, includeNew: collection.includeNew }, null);
    store.setTrust(profile, null);
  }
  /** Moves the clock to `at`; it stands still otherwise. */
  const setClock = (at: number) => {
    now = at;
  };
  return { path, workspace, root: p.root, db, owner, curation, enrollment, audience, profile, store, clock, setClock };
}
