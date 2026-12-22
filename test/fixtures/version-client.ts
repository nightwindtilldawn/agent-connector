import assert from "node:assert/strict";
import { clientAdapters } from "../../src/agents/client-adapters.ts";
import type { ClientAdapter, OfflineChecks } from "../../src/client-compatibility.ts";

export function versionFixture(channel: string, output: string) {
  const entry = clientAdapters.find((a) => a.channel === channel);
  assert.ok(entry?.version);
  const adapter: ClientAdapter = { ...entry, conflicts: undefined, locate: async () => "C:\\fixture\\" + entry.binary };
  const machine = { sha: "a".repeat(64), output, probes: 0, stages: 0 };
  const checks: OfflineChecks = {
    parent: async () => ({ id: "dir", current: () => true }),
    measure: async (exe, use) =>
      use({ exe, sha256: machine.sha, identity: "file", current: () => true, version: "", publisher: adapter.publisher, product: "" }),
    layout: async () => true,
    stage: async () => {
      machine.stages++;
      return true;
    },
    probe: async (image, env, args, input) => {
      assert.equal(image.current(), true);
      assert.deepEqual(args, ["--version"]);
      assert.equal(input, undefined);
      assert.equal(env("scratch").HOME, "scratch");
      machine.probes++;
      return { code: 0, output: machine.output };
    },
  };
  return { adapter, machine, checks };
}
