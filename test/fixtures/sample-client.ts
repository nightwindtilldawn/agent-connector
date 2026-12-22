import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { openDb } from "../../src/db.ts";
import { Registry } from "../../src/registry/registry.ts";
import { inspectClient, type OfflineChecks, type ClientAdapter } from "../../src/client-compatibility.ts";

export function sample(t: TestContext) {
  const db = openDb(":memory:");
  t.after(() => db.close());
  const registry = new Registry(db);
  const signal = new AbortController();
  const machine = {
    file: "C:\\mock\\sample.exe",
    sha: "c".repeat(64),
    id: "file",
    parent: "folder",
    version: "",
    publisher: "Example",
    stage: true,
    current: true,
    output: "sample 1.2.3",
  };
  const counts = { layout: 0, stage: 0, runs: 0 };
  // A fourth provider exists only in tests. Nothing in shared code names it.
  const adapter: ClientAdapter = {
    provider: "Example",
    channel: "sample-native",
    binary: "sample.exe",
    publisher: "Example",
    locate: async () => machine.file,
    version: { revision: "sample/1", environment: (home) => ({ HOME: home }), parse: (s) => /^sample (\d+\.\d+\.\d+)$/.exec(s)?.[1] },
  };
  const checks: OfflineChecks = {
    parent: async () => ({ id: machine.parent, current: () => machine.current }),
    measure: async (exe, use) =>
      use({
        exe,
        sha256: machine.sha,
        identity: machine.id,
        current: () => machine.current,
        version: machine.version,
        publisher: machine.publisher,
        product: "",
      }),
    layout: async () => {
      counts.layout++;
      return true;
    },
    stage: async () => {
      counts.stage++;
      return machine.stage;
    },
    probe: async (image, env, args, input) => {
      assert.equal(image.current(), true);
      assert.deepEqual(args, ["--version"]);
      assert.equal(input, undefined);
      assert.deepEqual(env("fresh"), { HOME: "fresh" });
      counts.runs++;
      return { code: 0, output: machine.output };
    },
  };
  const scan = (digest?: string) => inspectClient(db, adapter, signal.signal, digest, checks);
  return { db, registry, signal, machine, counts, checks, adapter, scan };
}
