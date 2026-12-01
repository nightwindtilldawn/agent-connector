// The agent key: what lets a relay ask the engine for a binding, and nothing
// more (docs/stage-7-design.md §7.2). It's kept apart from the workbench token,
// so a relay never holds the workbench's powers. It sits in the data folder,
// readable by processes running as the user: it routes, it doesn't prove.
// "Reset agent access" writes a new one, which ends every relay's ability to
// bind again with the old one.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const AGENT_KEY_FILE = "agent-key";

export const agentKeyPath = (dataDir: string) => join(dataDir, AGENT_KEY_FILE);

/** The agent key, created when there's none yet. */
export function ensureAgentKey(dataDir: string): string {
  try {
    const key = readFileSync(agentKeyPath(dataDir), "utf8").trim();
    if (/^[0-9a-f]{48}$/.test(key)) return key;
  } catch {} // none yet
  return rotateAgentKey(dataDir);
}

/** Writes a new agent key and returns it. */
export function rotateAgentKey(dataDir: string): string {
  const key = randomBytes(24).toString("hex");
  const path = agentKeyPath(dataDir);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${key}\n`, { mode: 0o600 });
  renameSync(temp, path);
  return key;
}

/** Compares a presented key in constant time. */
export function keyMatches(presented: string | undefined, key: string): boolean {
  if (typeof presented !== "string" || presented.length !== key.length) return false;
  return timingSafeEqual(Buffer.from(presented), Buffer.from(key));
}
