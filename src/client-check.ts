// Standalone operator command. Dry runs have no access to the engine ledger.
// Passing an exact digest is a one-time request for an isolated version check.
import { openDb } from "./db.ts";
import { clientAdapters } from "./agents/client-adapters.ts";
import { inspectClient } from "./client-compatibility.ts";

if (import.meta.main) {
  const [channel, flag, digest, ...extra] = process.argv.slice(2);
  const selected = clientAdapters.filter((a) => !channel || a.channel === channel);
  if (
    process.platform !== "win32" ||
    !selected.length ||
    extra.length ||
    (flag !== undefined && (flag !== "--isolated-version" || !selected[0].version || !/^[a-f0-9]{64}$/.test(digest ?? "")))
  ) {
    console.error("Usage: node src/client-check.ts [channel [--isolated-version <sha256>]]");
    process.exitCode = 2;
  } else {
    const db = openDb(":memory:");
    try {
      for (const adapter of selected) {
        try {
          const report = await inspectClient(db, adapter, AbortSignal.timeout(90000), digest);
          console.log(JSON.stringify(report));
          if (!report.imageX64 || !report.stageIntegrity) process.exitCode = 2;
        } catch {
          console.log(JSON.stringify({ channel: adapter.channel, state: "unverified" }));
          process.exitCode = 2;
        }
      }
    } finally {
      db.close();
    }
  }
}
