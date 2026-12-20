// Installation evidence for the scripted Windows route only. This module
// supplies adapter facts to the shared profile, never a trust decision.
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import { ExecutionProfile, type ExecutionProfileDescriptor, profileQuery } from "./execution-profile.ts";
import { coreCapabilities } from "./execution-profile-types.ts";
import { startLocalGrok } from "./grok-local.ts";
import { GROK_BUILD, GROK_LAUNCH, startManagedGrok } from "./grok-managed.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { Registry } from "./registry/registry.ts";
import { LaunchSlot, SessionLauncher } from "./session-launcher.ts";
import { LimitStore } from "./session-limits.ts";

export const LOCAL_LAUNCH = {
  id: "grok-local",
  integration: GROK_LAUNCH.id,
  name: "Grok Build · Trusted Local",
  help: "Offline rehearsal with scripted replies. The folder is a label. Only generated markers reach the native client.",
};

export function localDescriptor(installation: string): ExecutionProfileDescriptor {
  return {
    id: LOCAL_LAUNCH.id,
    provider: "Grok Build",
    executionEnvironment: "Trusted Local",
    installation,
    configuration: "Windows x64 · offline text v1 · disposable home · no relay",
    harness: "Unified Grok Build",
    harnessVersion: GROK_BUILD.version,
    build: GROK_BUILD.sha256,
    destination: "Scripted responder on this computer",
    disclosure:
      "Grok runs as you. It can read files outside this folder without asking. Enabled helpers could write there or access Connector data and credentials. This rehearsal uses a disposable home, no Connector tools and a scripted local endpoint. Trust ends on withdrawal or engine restart.",
  };
}

type Options = Omit<Parameters<typeof startManagedGrok>[0], "workspace" | "limits" | "recover">;

export async function grokLaunchers(options: Options, registry: Registry) {
  const slot = new LaunchSlot();
  const limits = new LimitStore(join(options.dataDir, "session-limits.json"));
  const isolated = new SessionLauncher(GROK_LAUNCH, (workspace, limits) => startManagedGrok({ ...options, workspace, limits }), limits, undefined, { slot });
  const descriptor = localDescriptor(options.executable || "No installation selected");
  // Keep this qualification pin independent of future launcher upgrades.
  // The adapter also hashes the staged executable before every launch.
  const eligible =
    process.platform === "win32" &&
    process.arch === "x64" &&
    descriptor.harnessVersion === "2.0.15" &&
    descriptor.build === "7e3a8ac96523761f5ff05165f5dd274b6840a21a1822f165cd8725e20842ab91" &&
    /^[a-z]:[\\/]/i.test(descriptor.installation) &&
    (await stat(descriptor.installation).then(
      (s) => s.isFile() && s.size === 293966992,
      () => false,
    )) &&
    (await fileSha256(descriptor.installation).catch(() => "")) === descriptor.build;
  if (eligible) {
    try {
      for (const operation of coreCapabilities) {
        const query = profileQuery(descriptor, operation);
        if (registry.history(query).length) continue;
        registry.observe({
          ...query,
          value: true,
          source: { kind: "qualification", id: "windows-offline-text-v1" },
          evidence: "experiments/grok-acp/local-product.mjs",
          fetchedAt: Date.UTC(2026, 11, 20),
        });
      }
    } catch {
      console.error("[profiles] Offline qualification unavailable.");
    }
  }
  const profile = new ExecutionProfile(
    eligible ? descriptor : { ...descriptor, configuration: "Pinned Windows x64 installation unavailable. Restart after installation." },
    registry,
    new AuditLog(options.db),
  );
  const local = new SessionLauncher(
    LOCAL_LAUNCH,
    (workspace, limits, _token, authorized) => startLocalGrok({ ...options, executable: descriptor.installation, workspace, limits, authorized }),
    limits,
    undefined,
    { slot, profile },
  );
  return [isolated, local] as const;
}
