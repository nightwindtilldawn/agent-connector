// Provider-specific origins, discovery and strictly local command contracts.
// No release lists, quota readers, shell wrappers or launch configuration.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { ClientAdapter } from "../client-compatibility.ts";
import { claudeSlot, watchClaudeDiagnostics } from "./claude-diagnostics.ts";
import {
  antigravityCli,
  antigravityDesktopServer,
  codexAppLocation,
  nativeCodexPath,
  packagedCodex,
  packageShell,
  interactiveClaude,
  museCode,
  standaloneGrok,
  unifiedGrok,
  overlaps,
  conflictsWithStandalone,
} from "./native-locations.ts";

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

// Distinct from the interactive and dedicated installations. Never borrow a
// subscription enrollment or fall back to a PATH executable for the SDK.
export const claudeSdkClient: ClientAdapter = {
  provider: claudeSlot().provider,
  channel: "claude-agent-sdk",
  binary: "claude.exe",
  publisher: "Anthropic, PBC",
  product: "Claude Code",
  locate: async () => {
    if (process.platform !== "win32" || process.arch !== "x64") return;
    try {
      const path = fileURLToPath(import.meta.resolve("@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe"));
      if (existsSync(path)) return path;
    } catch {
      // The SDK's native platform package is optional.
    }
  },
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
    conflicts: conflictsWithStandalone,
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
  {
    provider: "Antigravity Desktop",
    channel: "antigravity-desktop",
    binary: "language_server.exe",
    publisher: "Google LLC",
    locate: async () => {
      const server = antigravityDesktopServer();
      return /^[a-z]:\\/i.test(server) && existsSync(server) ? server : undefined;
    },
  },
  {
    provider: "Antigravity CLI",
    channel: "antigravity-cli",
    binary: "agy.exe",
    publisher: "Google LLC",
    // Passive file checks only. Its version command could update the client or use the shared sign-in.
    locate: async () => antigravityCli(),
  },
  {
    provider: "Muse Code",
    channel: "muse-native",
    binary: "muse.exe",
    publisher: "Meta Platforms, Inc.",
    // Passive file checks only. No version contract, so no route here can
    // start the client. The MSP host needs its own reviewed qualification.
    locate: async () => museCode(),
  },
  claudeSdkClient,
];
