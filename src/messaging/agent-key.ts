// The agent key: what lets a relay ask the engine for a binding, and nothing
// more (docs/stage-7-design.md §7.2). It's kept apart from the workbench key,
// so a relay never holds the workbench's powers. It sits in the data folder,
// readable by processes running as the user: it routes, it doesn't prove.
// "Reset agent access" writes a new one, which ends every relay's ability to
// bind again with the old one.
import { join } from "node:path";
import { ensureSecret, keyMatches, rotateSecret } from "../secret-file.ts";

export const AGENT_KEY_FILE = "agent-key";

export const agentKeyPath = (dataDir: string) => join(dataDir, AGENT_KEY_FILE);

/** The agent key, created when there's none yet. */
export const ensureAgentKey = (dataDir: string): string => ensureSecret(agentKeyPath(dataDir));

/** Writes a new agent key and returns it. */
export const rotateAgentKey = (dataDir: string): string => rotateSecret(agentKeyPath(dataDir));

export { keyMatches };
