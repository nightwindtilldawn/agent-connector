import { mkdirSync } from "node:fs";
import { join } from "node:path";

// The real engine can outlive its first quota tick on a busy test host.
// Give it neither provider paths nor the parent's automatic startup settings.
export function engineEnvironment(homes: string) {
  for (const d of ["claude", "codex", "grok", "dsh", "grok-bot", "antigravity", "bin"]) mkdirSync(join(homes, d), { recursive: true });
  const bin = join(homes, "bin");
  // An empty PATH alone falls back to the user's installed Windows package.
  // A directory shadows that lookup but cannot pass file checks or execute.
  if (process.platform === "win32") mkdirSync(join(bin, "codex.exe"), { recursive: true });
  return {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    ComSpec: process.env.ComSpec,
    PATH: bin,
    HOME: homes,
    USERPROFILE: homes,
    APPDATA: homes,
    LOCALAPPDATA: homes,
    TMP: homes,
    TEMP: homes,
    TMPDIR: homes,
    CLAUDE_CONFIG_DIR: join(homes, "claude"),
    CODEX_HOME: join(homes, "codex"),
    GROK_HOME: join(homes, "grok"),
    DSH_HOME: join(homes, "dsh"),
    GROK_BOT_DIR: join(homes, "grok-bot"),
    ANTIGRAVITY_HOME: join(homes, "antigravity"),
    AGENT_CONNECTOR_NO_CODEX_TRUST: "1",
    AGENT_CONNECTOR_LOG: "0",
  };
}
