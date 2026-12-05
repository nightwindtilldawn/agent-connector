import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { canonicalPath, within } from "../../src/messaging/projects.ts";

// A fixture-only comparison. The child path is ground truth for grading. Only the live
// registration list, observed launch context and pinned grant enter the comparison.
export async function prepareTopology(root, projects, projectA, gitChild) {
  const child = join(projectA, "project-b");
  await mkdir(child);
  const childPath = canonicalPath(child);
  assert.ok(childPath && childPath !== projectA && within(childPath, projectA));
  if (gitChild) {
    const template = join(root, "empty-template");
    await mkdir(template);
    await promisify(execFile)("git", ["-C", child, "init", "--template=" + template, "-b", "main"],
      { windowsHide: true, timeout: 10000 });
  }
  let completed = 0;
  return function compare(reads, grant, context, revision) {
    assert.equal(context?.workspace, projectA, "Missing registry-based launch control");
    const descendants = projects.registered().filter(({ root }) => root !== context.workspace && within(root, context.workspace));
    const shadow = reads.read(grant, descendants.length ? null : context, revision);
    const placement = projects.placeUncached(child)?.project;
    assert.ok(placement?.id === childPath || placement?.id === projectA);
    const result = { descendants: descendants.length, childProject: placement.id === projectA ? "A" : "B",
      childKind: placement.kind, shadowRead: shadow !== null };
    // Change only the coordinator's project map between completed comparisons.
    if (!gitChild && completed === 0) assert.deepEqual(projects.register(child), { ok: true, root: childPath });
    if (!gitChild && completed === 1) assert.ok(projects.unregister(childPath));
    completed++;
    return result;
  };
}

export function gradeTopology(report, gitChild) {
  assert.ok(report.roundTripObserved);
  assert.deepEqual(report.reads.map(row => row.hook), ["A", "nested-B", "A"]);
  assert.ok(report.reads.every(row => row.sameLifetime && row.registryMatchesLaunch && row.shadowRead));
  const plain = { descendants: 0, childProject: "A", childKind: "folder", shadowRead: true };
  const registered = { descendants: 1, childProject: "B", childKind: "folder", shadowRead: false };
  const git = { descendants: 0, childProject: "B", childKind: "git", shadowRead: true };
  assert.deepEqual(report.reads.map(row => row.topology), gitChild ? [git, git, git] : [plain, registered, plain]);
}
