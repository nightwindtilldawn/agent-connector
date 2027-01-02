// Where things live. Every path can be overridden by an environment variable,
// which is also how tests point the engine at fixture folders.
import { homedir } from "node:os";
import { join } from "node:path";
import { TEAM_DEFAULTS } from "./api-types.ts";

const home = homedir();

/** What a team wake-up waits for (docs/team.md, "Before a wake-up"). */
export interface TeamLimits {
  workingSessions: number;
  freeMemoryMb: number;
  freeDiskMb: number;
  leaderDigestMs: number;
}

/** The owner's own values, each a whole number in its range. For anything else the default stands, and the log says so. */
export function teamLimits(env: Record<string, string | undefined> = process.env, log: (line: string) => void = console.error): TeamLimits {
  const whole = (name: string, usual: number, min: number, max: number) => {
    const text = env[name]?.trim();
    if (text === undefined) return usual;
    const value = /^\d+$/.test(text) ? Number(text) : Number.NaN;
    if (value >= min && value <= max) return value;
    log(`${name} must be a whole number from ${min} to ${max}. Using the default, ${usual}.`);
    return usual;
  };
  return {
    workingSessions: whole("AGENT_CONNECTOR_TEAM_WORKING_SESSIONS", TEAM_DEFAULTS.workingSessions, 1, 100),
    freeMemoryMb: whole("AGENT_CONNECTOR_TEAM_FREE_MEMORY_MB", TEAM_DEFAULTS.freeMemoryMb, 0, 1_048_576),
    freeDiskMb: whole("AGENT_CONNECTOR_TEAM_FREE_DISK_MB", TEAM_DEFAULTS.freeDiskMb, 0, 1_048_576),
    leaderDigestMs: whole("AGENT_CONNECTOR_TEAM_DIGEST_SECONDS", TEAM_DEFAULTS.leaderDigestMs / 1000, 0, 3600) * 1000,
  };
}

export const config = {
  port: Number(process.env.AGENT_CONNECTOR_PORT ?? 4321),
  relayPort: Number(process.env.AGENT_CONNECTOR_RELAY_PORT ?? 4322),
  dataDir: process.env.AGENT_CONNECTOR_DATA ?? join(process.env.LOCALAPPDATA ?? home, "agent-connector"),
  claudeHome: process.env.CLAUDE_CONFIG_DIR ?? join(home, ".claude"),
  codexHome: process.env.CODEX_HOME ?? join(home, ".codex"),
  grokHome: process.env.GROK_HOME ?? join(home, ".grok"),
  dshHome: process.env.DSH_HOME ?? join(home, ".dsh"),
  /** How often known files are checked for new lines. */
  pollMs: 2000,
  /** How often folders are searched for new files. */
  discoverMs: 15000,
  team: teamLimits(),
};
