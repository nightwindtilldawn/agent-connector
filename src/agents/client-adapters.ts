// Provider-specific origins, discovery and strictly local command contracts.
// No release lists, quota readers, shell wrappers or launch configuration.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import type { ClientAdapter } from "../client-compatibility.ts";
import { claudeSlot, watchClaudeDiagnostics } from "./claude-diagnostics.ts";
import { codexAppLocation } from "./codex-hook-review.ts";

function onPath(binary: string) {
  return (process.env.PATH ?? "")
    .split(delimiter)
    .filter((dir) => /^[a-z]:\\/i.test(dir))
    .map((dir) => join(dir, binary))
    .find(existsSync);
}

async function codexLocation(signal: AbortSignal) {
  signal.throwIfAborted();
  const path = onPath("codex.exe");
  if (path && !/\\WindowsApps\\/i.test(path)) return path;
  // The active package can move while the previous copy still exists.
  const ps = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const run = await promisify(execFile)(ps, ["-NoProfile", "-NonInteractive", "-Command", codexAppLocation], {
    signal,
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 4096,
  });
  const folder = run.stdout.trim();
  return folder ? join(folder, "app", "resources", "codex.exe") : path;
}

function emptyHome(home: string): NodeJS.ProcessEnv {
  const system = process.env.SystemRoot!;
  return {
    SystemRoot: system,
    WINDIR: system,
    PATH: join(system, "System32"),
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    TEMP: home,
    TMP: home,
  };
}

export const clientAdapters: readonly ClientAdapter[] = [
  {
    provider: claudeSlot().provider,
    channel: "claude-native",
    binary: "claude.exe",
    publisher: "Anthropic, PBC",
    product: "Claude Code",
    locate: async () => claudeSlot().installation,
    watchEnrolled: watchClaudeDiagnostics,
  },
  {
    provider: "Codex",
    channel: "codex-native",
    binary: "codex.exe",
    publisher: "OpenAI OpCo, LLC",
    locate: codexLocation,
    version: {
      revision: "codex-version/2",
      environment: (home) => ({ ...emptyHome(home), CODEX_HOME: home }),
      parse: (output) => /^codex-cli (\d+\.\d+\.\d+(?:-alpha\.\d+(?:\.\d+)?)?)$/.exec(output)?.[1],
    },
  },
  {
    provider: "Grok Build",
    channel: "grok-native",
    binary: "grok.exe",
    publisher: "X Corp.",
    locate: async () => process.env.AGENT_CONNECTOR_GROK_EXE || onPath("grok.exe"),
    version: {
      revision: "grok-version/2",
      environment: (home) => ({ ...emptyHome(home), GROK_HOME: home }),
      parse: (output) => {
        const match = /^grok (\d+\.\d+\.\d+)(?: \(([a-f0-9]{12})\))?$/.exec(output);
        if (match) return match[2] ? match[1] + "+" + match[2] : match[1];
      },
    },
  },
];
