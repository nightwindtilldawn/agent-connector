import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { lookUpStartTimesAsync, sameStart } from "../../src/live.ts";
import { ancestry, connectionOwnerAsync, processTableAsync } from "../../src/messaging/process-tree.ts";
import { canonicalPath } from "../../src/messaging/projects.ts";

// Only the coordinator supplies candidate harnesses. Request paths and MCP metadata supply no identity.
export async function observePeer(socket, harnesses) {
  const owner = () => connectionOwnerAsync(socket.remotePort, socket.localPort);
  const relayPid = await owner();
  if (typeof relayPid !== "number") throw Error("Socket owner unavailable.");
  const table = await processTableAsync();
  if (!table?.has(relayPid)) throw Error("Process table unavailable.");
  const chain = ancestry(relayPid, table);
  const candidates = harnesses.filter(({ pid }) => chain.includes(pid));
  if (candidates.length !== 1) throw Error("Expected one fixture harness in the observed ancestry.");
  const harness = candidates[0];
  const path = chain.slice(0, chain.indexOf(harness.pid) + 1);
  if (path.length < 2) throw Error("Expected a separate MCP peer process.");
  const starts = await lookUpStartTimesAsync(path);
  const times = path.map(pid => starts?.get(pid)?.start);
  if (times.some(t => !t || !/^\d+$/.test(t))) throw Error("Process creation time unavailable.");
  if (times.some((t, i) => i > 0 && BigInt(t) > BigInt(times[i - 1]))) throw Error("Inconsistent process lifetimes.");

  const entry = JSON.parse(await readFile(join(harness.configDir, "sessions", harness.pid + ".json"), "utf8"));
  if (entry.pid !== harness.pid || typeof entry.sessionId !== "string" || !entry.sessionId ||
      typeof entry.procStart !== "string" || !/^\d+$/.test(entry.procStart) || !sameStart(entry.procStart, times.at(-1))) {
    throw Error("Registry and observed harness lifetime disagree.");
  }
  const workspace = canonicalPath(entry.cwd);
  if (!workspace) throw Error("Registry workspace unavailable.");
  if (socket.destroyed || await owner() !== relayPid || socket.destroyed) throw Error("Socket observation lost continuity.");
  return { sessionId: entry.sessionId, workspace, harnessPid: harness.pid, harnessStart: times.at(-1),
    relayPid, relayStart: times[0], depth: path.length - 1 };
}

// A comparison for this experiment only. No authority is issued or exercised here.
export function samePeerLifetime(first, next) {
  return first.sessionId === next.sessionId &&
    first.harnessPid === next.harnessPid && first.harnessStart === next.harnessStart &&
    first.relayPid === next.relayPid && first.relayStart === next.relayStart;
}

export function samePeer(first, next) {
  return samePeerLifetime(first, next) && first.workspace === next.workspace;
}
