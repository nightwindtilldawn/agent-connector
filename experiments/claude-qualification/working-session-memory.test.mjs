import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { createWorkingSessionMemory } from "./working-session-memory.mjs";

for (const withheld of [false, true]) {
  for (const useKeywords of [false, true]) {
  test(`${useKeywords ? "Keyword" : "Literal"}: ${withheld ? "withheld source stays unavailable" : "proposal cites retrieved passage"}`, () => {
    const temp = realpathSync.native(tmpdir());
    const root = realpathSync.native(mkdtempSync(join(temp, "ac-engine-read-")));
    try {
      const workspace = join(root, "workspace");
      mkdirSync(workspace);
      const sourceText = "Retry policy 🐛. Discard pending work after eight attempts.";
      const memory = createWorkingSessionMemory({ root, workspace, sourceText, withheld, useKeywords });
      const found = memory.call("memory_search", { query: useKeywords ? "settlement retry agreement" : "retry" });
      if (withheld) {
        assert.deepEqual(found, []);
        assert.deepEqual(memory.finish(), { candidate: null, candidates: [], provenanceMatched: false, searchCalls: 1, readCalls: 0, readDebits: 1, proposalAudit: 0, revokedAccessDenied: true });
        return;
      }
      assert.equal(found.length, 1);
      const proposal = { ...found[0], excerpt: "Discard pending work after eight attempts.", observation: "The discard branch runs before scheduling the ninth attempt." };
      assert.equal(memory.call("memory_propose", proposal), null);
      assert.equal(memory.call("memory_get_source", found[0]).quote, sourceText);
      assert.equal(memory.call("memory_propose", { ...proposal, excerpt: "Discard after one attempt." }), null);
      assert.equal(memory.call("memory_propose", { ...proposal, unit: "new-unit" }), null);
      assert.equal(memory.call("memory_propose", proposal).status, "candidate");
      memory.revoke();
      assert.equal(memory.call("memory_propose", proposal), null);
      assert.equal(memory.call("memory_search", { query: "retry" }), null);
      const { candidate, candidates, ...evidence } = memory.finish();
      assert.deepEqual(candidate, { ...proposal, status: "candidate" });
      assert.deepEqual(candidates, [candidate]);
      assert.deepEqual(evidence, { provenanceMatched: true, searchCalls: 1, readCalls: 1, readDebits: 2, proposalAudit: 1, revokedAccessDenied: true });
    } finally {
      assert.equal(realpathSync.native(root), root);
      assert.equal(dirname(root), temp);
      assert.ok(basename(root).startsWith("ac-engine-read-"));
      rmSync(root, { recursive: true, force: true });
    }
  });
  }
}
