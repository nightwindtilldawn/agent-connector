// Synthetic local I/O and a disposable stand-in for the signature helper.
// No client discovery, native binaries, credentials or network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { readFile, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as settle } from "node:timers/promises";
import { openDb } from "../../src/db.ts";
import { inspectClient, watchClients } from "../../src/client-compatibility.ts";

const mb = 1024 * 1024;
for (const count of [5, 10, 20])
  test("synthetic clients " + count, { skip: process.platform !== "win32", timeout: 120000 }, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ac-cost-"));
    const db = openDb(join(dir, "synthetic.db"));
    t.after(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    });
    t.mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.now() });
    let revision = 1,
      busy = 0,
      peak = 0,
      done = 0,
      children = 0,
      aborted = 0,
      waiting = false,
      blocked = 0;
    const errors = [];
    const metrics = { lookups: 0, stats: 0, reads: 0, bytes: 0, hashes: 0, spawns: 0, stages: 0 };
    const adapters = Array.from({ length: count }, (_, i) => {
      const binary = "mock-" + i + ".exe";
      return {
        provider: "Sample" + i,
        channel: "sample-" + i,
        binary,
        publisher: "Synthetic",
        async locate() {
          metrics.lookups++;
          return join(dir, binary);
        },
      };
    });
    function replace() {
      for (const a of adapters) writeFileSync(join(dir, a.binary), Buffer.alloc(mb, revision));
    }
    replace();
    async function bytes(file) {
      const b = await readFile(file);
      metrics.reads++;
      metrics.bytes += b.length;
      return b;
    }
    function hash(b) {
      metrics.hashes++;
      return createHash("sha256").update(b).digest("hex");
    }
    const checks = {
      parent: () => ({ id: "test-folder", current: () => true }),
      async measure(exe, use, signal) {
        if (waiting) {
          blocked++;
          const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], {
            env: { SystemRoot: process.env.SystemRoot },
            cwd: dir,
            windowsHide: true,
            stdio: "ignore",
          });
          metrics.spawns++;
          children++;
          try {
            await new Promise((resolve, reject) => {
              child.once("error", reject);
              child.once("close", resolve);
              signal.addEventListener(
                "abort",
                () => {
                  if (child.kill()) aborted++;
                },
                { once: true },
              );
            });
          } finally {
            blocked--;
            children--;
          }
          signal.throwIfAborted();
        }
        metrics.spawns++;
        children++;
        try {
          await promisify(execFile)(process.execPath, ["-e", "process.exit(0)"], {
            cwd: dir,
            env: { SystemRoot: process.env.SystemRoot },
            windowsHide: true,
            timeout: 30000,
            signal,
          });
        } finally {
          children--;
        }
        return use({
          exe,
          sha256: hash(await bytes(exe)),
          identity: "file-" + revision,
          current: () => !signal.aborted,
          version: revision + ".0.0",
          publisher: "Synthetic",
          product: "",
        });
      },
      layout: async () => true,
      async stage(image) {
        metrics.stages++;
        const path = image.exe + ".stage";
        await writeFile(path, await bytes(image.exe), { flag: "wx" });
        try {
          return hash(await bytes(path)) === image.sha256;
        } finally {
          await unlink(path);
        }
      },
      probe() {
        throw Error("No client execution");
      },
    };
    const scan = async (db, a, signal) => {
      peak = Math.max(peak, ++busy);
      try {
        const report = await inspectClient(db, a, signal, undefined, checks);
        assert.ok(report.imageX64 && report.stageIntegrity);
      } catch (e) {
        if (!signal.aborted) errors.push(e);
        throw e;
      } finally {
        busy--;
        done++;
      }
    };
    const identity = (file) => {
      metrics.stats++;
      return statSync(file).size + "-" + revision;
    };
    function start() {
      return watchClients(db, adapters, scan, identity);
    }
    async function drain() {
      await settle();
      while (busy) await new Promise((resolve) => setTimeout(resolve, 4));
      await settle();
      assert.deepEqual(errors, []);
    }
    async function phase(label, run) {
      const before = { ...metrics },
        cpu = process.cpuUsage(),
        rss = process.memoryUsage().rss,
        time = performance.now();
      peak = 0;
      await run();
      const cost = process.cpuUsage(cpu);
      const result = {
        count,
        label,
        ms: Math.round(performance.now() - time),
        cpuMs: Math.round((cost.system + cost.user) / 1000),
        rssMiB: Math.round(process.memoryUsage().rss / mb),
        deltaMiB: Math.round((process.memoryUsage().rss - rss) / mb),
        peak,
      };
      for (const k of Object.keys(metrics)) result[k] = metrics[k] - before[k];
      console.log(JSON.stringify(result));
      return result;
    }
    let stop;
    try {
      const cold = await phase("startup", async () => {
        stop = start();
        await drain();
      });
      assert.equal(cold.stages, count);
      assert.equal(cold.peak, count);
      const tick = async () => {
        t.mock.timers.tick(60000);
        await drain();
      };
      const idle = await phase("14 idle polls", async () => {
        for (let i = 0; i < 14; i++) await tick();
      });
      assert.equal(idle.stats, count * 14);
      assert.equal(idle.spawns + idle.bytes, 0);
      const periodic = await phase("periodic", tick);
      assert.equal(periodic.stages, 0);
      assert.equal(periodic.hashes, count);
      revision++;
      replace();
      const upgrade = await phase("upgrade", tick);
      assert.equal(upgrade.stages, count);
      assert.equal(upgrade.peak, count);
      await stop();
      const warm = await phase("restart", async () => {
        stop = start();
        await drain();
      });
      assert.equal(warm.stages, 0);
      assert.equal(done, count * 4);
      waiting = true;
      revision++;
      replace();
      t.mock.timers.tick(60000);
      await settle();
      assert.equal(blocked, count);
      assert.equal(children, count);
      await phase("stop pending", stop);
      assert.equal(aborted, count, "shutdown must interrupt every pending helper before its natural exit");
      assert.equal(blocked + busy + children, 0);
      const before = { ...metrics };
      await tick();
      assert.deepEqual(metrics, before);
    } finally {
      await stop?.();
    }
  });
