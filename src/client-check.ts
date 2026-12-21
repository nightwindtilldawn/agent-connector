// Standalone operator command. Dry runs have no access to the engine ledger.
// Passing an exact digest is a one-time request for an isolated version check.
import { openDb } from "./db.ts";
import { clientAdapters } from "./agents/client-adapters.ts";
import { atInstallation, inspectClient, type ClientAdapter, type OfflineChecks } from "./client-compatibility.ts";
import { withDiagnosticLedger } from "./diagnostics.ts";

export async function checkClient(adapter: ClientAdapter, signal: AbortSignal, digest?: string, checks?: OfflineChecks, identity?: string) {
  if (digest !== undefined) {
    if (!adapter.version || !/^[a-f0-9]{64}$/.test(digest) || !/^[a-f0-9]{64}$/.test(identity ?? "")) throw Error("Unsupported version request.");
    return withDiagnosticLedger((db) => inspectClient(db, adapter, signal, digest, checks, identity));
  }
  const db = openDb(":memory:");
  try {
    return await inspectClient(db, adapter, signal, undefined, checks);
  } finally {
    db.close();
  }
}

export function clientRequest([channel, ...args]: string[]) {
  let selected = clientAdapters.filter((a) => channel === undefined || a.channel === channel);
  if (!selected.length) return;
  if (args[0] === "--installation") {
    if (args.length < 3) return;
    try {
      selected = [atInstallation(selected[0], args[1], args[2])];
    } catch {
      return;
    }
    args.splice(0, 3);
  }
  const [flag, digest, identity] = args;
  if (args.length && (args.length !== 3 || !selected[0].version || flag !== "--isolated-version" || ![digest, identity].every((s) => /^[a-f0-9]{64}$/.test(s))))
    return;
  return { selected, digest, identity };
}

if (import.meta.main) {
  const request = clientRequest(process.argv.slice(2));
  if (process.platform !== "win32" || !request) {
    console.error("Usage: node src/client-check.ts [channel [--installation <id> <absolute-path>] [--isolated-version <sha256> <identity>]]");
    process.exitCode = 2;
  } else {
    for (const adapter of request.selected) {
      try {
        const report = await checkClient(adapter, AbortSignal.timeout(90000), request.digest, undefined, request.identity);
        console.log(JSON.stringify(report));
        if (!report.imageX64 || !report.stageIntegrity) process.exitCode = 2;
      } catch {
        console.log(JSON.stringify({ channel: adapter.channel, state: "unverified" }));
        process.exitCode = 2;
      }
    }
  }
}
