import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as settle } from "node:timers/promises";
import { readFileSync, ReadStream, WriteStream, existsSync, writeFileSync, mkdtempSync, unlinkSync, rmdirSync, realpathSync } from "node:fs";
import { directoryId } from "../src/messaging/project-consent.ts";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { checkStaging } from "../src/windows-check.ts";
import { openDb } from "../src/db.ts";
import { Registry } from "../src/registry/registry.ts";
import { clientAdapters } from "../src/agents/client-adapters.ts";
import { inspectClient, watchClients, type OfflineChecks, type ClientAdapter } from "../src/client-compatibility.ts";

function sample(t: TestContext) {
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
    parent: () => ({ id: machine.parent, current: () => machine.current }),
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

test("a new provider qualifies passive operations and a separately requested version without a build list", async (t) => {
  const f = sample(t);
  const r = await f.scan();
  assert.deepEqual(r, {
    provider: "Example",
    channel: "sample-native",
    sha256: f.machine.sha,
    fileVersion: null,
    imageX64: true,
    stageIntegrity: true,
    isolatedVersion: null,
  });
  await assert.rejects(f.scan("d".repeat(64)));
  assert.equal(f.counts.runs, 0);
  assert.equal((await f.scan(f.machine.sha)).isolatedVersion, "1.2.3");
  assert.deepEqual(f.counts, { layout: 1, stage: 1, runs: 1 });
  assert.equal(f.registry.list({ kind: "account" }).length, 0);
  const rows = f.registry.list({ kind: "route-capability" }).map((q) => f.registry.history(q)[0]);
  assert.deepEqual(rows.map((row) => row.source.id).sort(), ["isolated/image-x64/1", "isolated/isolated-version/1", "isolated/stage-integrity/1"]);
  assert.ok(rows.every((row) => row.validUntil !== null && row.evidence && !JSON.stringify(row).includes("mock")));
});

test("engine shutdown cancels pending package discovery and measurement before waiting for cleanup", async (t) => {
  for (const step of ["lookup", "measurement"]) {
    const f = sample(t);
    const started = Promise.withResolvers<void>();
    let closed = false;
    const pending = async (signal: AbortSignal) => {
      started.resolve();
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
      await settle();
      closed = true;
      signal.throwIfAborted();
    };
    if (step === "lookup")
      f.adapter.locate = async (signal) => {
        await pending(signal);
        return undefined;
      };
    else
      f.checks.measure = async (_exe, _use, signal) => {
        assert.ok(signal);
        await pending(signal);
        throw Error("stopped");
      };
    const stop = watchClients(
      f.db,
      [f.adapter],
      (db, a, signal) => inspectClient(db, a, signal, undefined, f.checks),
      () => f.machine.id,
    );
    await started.promise;
    await stop();
    assert.equal(closed, true);
    assert.equal(f.counts.stage, 0);
    assert.equal(f.registry.list({ kind: "route-capability" }).length, 0);
  }
});

for (const step of ["copy", "hash"])
  test("shutdown drains stalled " + step + " and removes staging before returning", { skip: process.platform !== "win32", timeout: 20000 }, async (t) => {
    const f = sample(t);
    const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "ac-fixture-"));
    const path = join(dir, "sample.exe");
    writeFileSync(path, "synthetic only");
    t.after(() => {
      unlinkSync(path);
      rmdirSync(dir);
    });
    // Resolve the cold Windows volume probe outside the stream mocks. A
    // busy runner can time out the first PowerShell process. Never retry
    // staging itself or skip any assertion when the volume is unavailable.
    assert.ok(directoryId(dir) ?? directoryId(dir), "fixture requires a verified local NTFS volume");
    f.machine.file = path;
    f.checks.stage = checkStaging;
    const earlyExit = Promise.withResolvers<never>();
    const opened = Promise.withResolvers<string>(),
      stalled = Promise.withResolvers<ReadStream>();
    const emit = WriteStream.prototype.emit;
    t.mock.method(WriteStream.prototype, "emit", function (this: WriteStream, event: string | symbol, ...args: unknown[]) {
      if (event === "open" && basename(String(this.path)) === "client.bin") opened.resolve(dirname(String(this.path)));
      return Reflect.apply(emit, this, [event, ...args]);
    });
    const read = ReadStream.prototype._read;
    t.mock.method(ReadStream.prototype, "_read", function (this: ReadStream, n: number) {
      if (String(this.path) === path ? step === "copy" : step === "hash" && basename(String(this.path)) === "client.bin") {
        stalled.resolve(this);
        return;
      }
      return read.call(this, n);
    });
    const stop = watchClients(
      f.db,
      [f.adapter],
      (db, a, signal) =>
        inspectClient(db, a, signal, undefined, f.checks).then(
          (report) => {
            earlyExit.reject(Error("Staging returned before the deliberate stall"));
            return report;
          },
          (error) => {
            if (!signal.aborted) earlyExit.reject(error);
            throw error;
          },
        ),
      () => f.machine.id,
    );
    try {
      const [scratch, input] = await Promise.race([Promise.all([opened.promise, stalled.promise]), earlyExit.promise]);
      assert.ok(existsSync(scratch));
      const start = Date.now();
      await stop();
      assert.ok(Date.now() - start < 4500);
      assert.ok(input.closed);
      assert.equal(existsSync(scratch), false);
      assert.equal(f.counts.runs, 0);
      assert.deepEqual(
        f.registry.list({ kind: "route-capability" }).map((q) => f.registry.history(q)[0].source.id),
        ["isolated/image-x64/1"],
      );
    } finally {
      await stop();
    }
  });

test("startup, replacement, package move and periodic refresh use the adapter without any client invocation", async (t) => {
  const f = sample(t);
  t.mock.timers.enable({ apis: ["setInterval"] });
  const close = watchClients(
    f.db,
    [f.adapter],
    (db, a, signal, digest) => inspectClient(db, a, signal, digest, f.checks),
    () => f.machine.id,
  );
  await settle();
  const tick = async () => {
    t.mock.timers.tick(60000);
    await settle();
  };
  try {
    assert.equal(f.counts.stage, 1);
    await tick();
    assert.equal(f.counts.stage, 1);
    f.machine.id = "new";
    f.machine.sha = "d".repeat(64);
    await tick();
    assert.equal(f.counts.stage, 2);
    f.machine.file = "C:\\new\\sample.exe";
    await tick();
    assert.equal(f.counts.stage, 3);
    assert.equal(f.counts.runs, 0);
  } finally {
    await close();
  }
  f.machine.id = "closed";
  await tick();
  assert.equal(f.counts.stage, 3);
});

test("shutdown cancels discovery and revalidation before waiting for a slow package lookup", { timeout: 5000 }, async (t) => {
  for (const pauseAt of [1, 2, 3]) {
    const f = sample(t);
    const waiting = Promise.withResolvers<void>();
    let calls = 0;
    let cancelled = false;
    f.adapter.locate = async (signal) => {
      if (++calls !== pauseAt) return f.machine.file;
      waiting.resolve();
      return new Promise((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            cancelled = true;
            resolve(undefined);
          },
          { once: true },
        );
      });
    };
    const close = watchClients(
      f.db,
      [f.adapter],
      (db, adapter, signal) => inspectClient(db, adapter, signal, undefined, f.checks),
      () => "file",
    );
    await waiting.promise;
    await close();
    assert.equal(cancelled, true);
    assert.equal(calls, pauseAt);
    assert.equal(f.registry.list({ kind: "installation" }).length, 0);
    assert.equal(f.counts.runs, 0);
  }
});

test("unchanged version, missing binary, publisher failure, reinstall, restored bytes and parent replacement all retire evidence", async (t) => {
  const f = sample(t);
  f.machine.version = "1.2.3.0";
  await f.scan();
  const old = { ...f.machine };
  f.machine.sha = "e".repeat(64);
  await f.scan();
  Object.assign(f.machine, old);
  await f.scan();
  f.machine.file = "";
  await assert.rejects(f.scan());
  Object.assign(f.machine, old);
  await f.scan();
  f.machine.publisher = "Unknown";
  await assert.rejects(f.scan(f.machine.sha));
  Object.assign(f.machine, old);
  await f.scan();
  f.machine.parent = "replacement";
  await f.scan();
  assert.equal(f.counts.stage, 6);
  assert.equal(f.counts.runs, 0);
  assert.equal(f.registry.list({ kind: "route-capability" }).length, 12);
});

test("withdrawal, failed cleanup, redirected location and identity drift cannot publish a staging pass", async (t) => {
  for (const fail of ["abort", "cleanup", "redirect", "current"]) {
    const f = sample(t);
    f.checks.stage = async () => {
      if (fail === "abort") f.signal.abort();
      if (fail === "cleanup") throw Error("unconfirmed shutdown");
      if (fail === "redirect") f.machine.file = "C:\\other\\sample.exe";
      if (fail === "current") f.machine.current = false;
      return true;
    };
    await assert.rejects(f.scan(f.machine.sha));
    assert.equal(f.counts.runs, 0);
    assert.deepEqual(
      f.registry.list({ kind: "route-capability" }).map((q) => f.registry.history(q)[0].source.id),
      ["isolated/image-x64/1"],
    );
  }
});

test("concurrent refresh cannot revoke the winner or publish late staging after replacement", async (t) => {
  const f = sample(t);
  const pause = Promise.withResolvers<boolean>();
  f.checks.stage = () => pause.promise;
  const first = f.scan();
  await settle();
  await assert.rejects(f.scan(), /in progress/);
  pause.resolve(true);
  assert.equal((await first).stageIntegrity, true);
  const second = Promise.withResolvers<boolean>();
  f.machine.sha = "e".repeat(64);
  f.checks.stage = () => second.promise;
  const delayed = f.scan();
  await settle();
  f.machine.sha = "d".repeat(64);
  f.checks.stage = async () => true;
  await f.scan();
  second.resolve(true);
  await assert.rejects(delayed);
  const before = f.counts.layout;
  await f.scan();
  assert.equal(f.counts.layout, before);
});

test("missing layout or staging and mismatched or malformed release output never approve execution", async (t) => {
  for (const fail of ["layout", "stage", "version", "extra", "code"]) {
    const f = sample(t);
    if (fail === "layout") f.checks.layout = async () => false;
    if (fail === "stage") f.machine.stage = false;
    if (fail === "version") f.machine.version = "1.2.4.0";
    if (fail === "extra") f.machine.output += "\nother";
    if (fail === "code") f.checks.probe = async () => ({ code: 1, output: f.machine.output });
    await assert.rejects(f.scan(f.machine.sha));
    if (fail === "layout" || fail === "stage") assert.equal(f.counts.runs, 0);
    assert.equal(f.registry.list({ kind: "route-capability" }).length, 2);
  }
});

test("one isolated process per slot, no version replay after failure or changed claims for identical bytes", async (t) => {
  const f = sample(t);
  const digest = f.machine.sha;
  const pending = Promise.withResolvers<void>();
  const run = f.checks.probe;
  f.checks.probe = async (...args) => {
    await pending.promise;
    return run(...args);
  };
  const first = f.scan(digest);
  await settle();
  await assert.rejects(f.scan(digest), /unavailable/);
  pending.resolve();
  assert.equal((await first).isolatedVersion, "1.2.3");
  assert.equal(f.counts.runs, 1);
  f.machine.output = "sample 2.0.0";
  await assert.rejects(f.scan(digest), /review/);
  f.machine.output = "malformed";
  await assert.rejects(f.scan(digest));
  f.machine.output = "sample 1.2.3";
  assert.equal((await f.scan(digest)).isolatedVersion, "1.2.3");
  assert.equal(f.registry.list({ kind: "route-capability" }).length, 4);
});

test("installed adapters scope origins and version contracts, and cannot inherit secrets", () => {
  const [claude, codex, grok] = clientAdapters;
  assert.ok(claude.watchEnrolled && !claude.version);
  assert.equal(codex.version!.parse("codex-cli 1.2.3"), "1.2.3");
  assert.equal(grok.version!.parse("grok 3.0.0"), "3.0.0");
  for (const a of [codex, grok]) {
    assert.equal(a.watchEnrolled, undefined);
    assert.equal(a.version!.parse("unexpected 1.2.3"), undefined);
    assert.equal(
      Object.keys(a.version!.environment("empty")).some((k) => /TOKEN|API_KEY|PROXY|GATEWAY/.test(k)),
      false,
    );
  }
  for (const name of ["client-compatibility", "diagnostics", "agents/client-adapters"]) {
    const source = readFileSync(new URL("../src/" + name + ".ts", import.meta.url), "utf8");
    assert.doesNotMatch(source, /GROK_BUILD|builds\.json|qualified(Claude|Codex)Executable|\b[a-f0-9]{64}\b/);
    if (!name.includes("/")) assert.doesNotMatch(source, /claude|codex|grok|sample-native/i);
  }
});
