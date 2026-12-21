// Provider-specific origins, discovery and strictly local command contracts.
// No release lists, quota readers, shell wrappers or launch configuration.
import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ClientAdapter } from "../client-compatibility.ts";
import { installationFileIdentity } from "../windows-installation.ts";
import { claudeSlot, watchClaudeDiagnostics } from "./claude-diagnostics.ts";
import { codexAppLocation, nativeCodexPath, packagedCodex, packageShell, interactiveClaude, standaloneGrok, unifiedGrok } from "./native-locations.ts";

async function codexLocation(signal: AbortSignal) {
  signal.throwIfAborted();
  const path = nativeCodexPath();
  if (path) return path;
  // The active package can move while the previous copy still exists.
  const ps = packageShell();
  const run = await promisify(execFile)(ps, ["-NoProfile", "-NonInteractive", "-Command", codexAppLocation], {
    signal,
    windowsHide: true,
    timeout: 15000,
    maxBuffer: 4096,
  });
  const folder = run.stdout.trim();
  return packagedCodex(folder);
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

// A configured channel is an operator claim. Refuse even passive attribution
// when both routes resolve to one file, including two hard links.
const overlaps = (other: () => string | undefined) => (path: string, file: string) => {
  const target = other();
  return !!target && (target.toLowerCase() === path.toLowerCase() || installationFileIdentity(target) === file);
};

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
    channel: "grok-standalone",
    conflicts: overlaps(unifiedGrok),
    ledgerChannel: "grok-native",
    binary: "grok.exe",
    publisher: "X Corp.",
    locate: async () => standaloneGrok(),
    version: {
      revision: "grok-standalone-version/2",
      environment: (home) => ({ ...emptyHome(home), GROK_HOME: home }),
      parse: (output) => {
        const match = /^grok (\d+\.\d+\.\d+)(?: \(([a-f0-9]{12})\))?$/.exec(output);
        if (match) return match[2] ? match[1] + "+" + match[2] : match[1];
      },
    },
  },
  {
    provider: "Grok Build",
    channel: "grok-unified",
    conflicts: overlaps(standaloneGrok),
    binary: "grok.exe",
    publisher: "X Corp.",
    // Only a candidate. Never use the standalone resolver or assume its
    // version grammar proves the separate ACP distribution.
    locate: async () => unifiedGrok(),
  },
  {
    provider: claudeSlot().provider,
    channel: "claude-path",
    binary: "claude.exe",
    publisher: "Anthropic, PBC",
    product: "Claude Code",
    locate: async () => interactiveClaude(),
  },
];
