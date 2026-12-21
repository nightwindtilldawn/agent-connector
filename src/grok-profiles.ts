// Installation evidence for the scripted Windows route only. This module
// supplies adapter facts to the shared profile, never a trust decision.
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { hostname, release } from "node:os";
import { setTimeout as wait } from "node:timers/promises";
import { Billing } from "./billing.ts";
import { openDb } from "./db.ts";
import { Integrations } from "./messaging/integration.ts";
import { Requests } from "./requests.ts";
import { join } from "node:path";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import { ExecutionProfile, type ExecutionProfileDescriptor } from "./execution-profile.ts";
import { startLocalGrok } from "./grok-local.ts";
import { GROK_BUILD, GROK_LAUNCH, startManagedGrok } from "./grok-managed.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { Registry } from "./registry/registry.ts";
import { LaunchSlot, SessionLauncher, type OwnedSession } from "./session-launcher.ts";
import { LimitStore } from "./session-limits.ts";

export const LOCAL_LAUNCH = {
  id: "grok-local",
  integration: GROK_LAUNCH.id,
  name: "Grok Build · Trusted Local",
  help: "Offline rehearsal with scripted replies. The folder is a label. Only generated markers reach the native client.",
};

export function localDescriptor(installation: string, installationIdentity: string): ExecutionProfileDescriptor {
  return {
    id: LOCAL_LAUNCH.id,
    provider: "Grok Build",
    executionEnvironment: "Trusted Local",
    installation,
    installationIdentity,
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

// Scope evidence to this host and installed file, including a replacement at
// the same path. The staged copy still needs its own digest verification.
function identity(path: string) {
  if (process.platform !== "win32" || process.arch !== "x64" || !/^[a-z]:[\\/]/i.test(path)) return;
  try {
    const file = statSync(path, { bigint: true });
    if (!file.isFile() || file.size !== 293966992n) return;
    return createHash("sha256")
      .update(JSON.stringify([hostname(), release(), String(file.dev), String(file.ino), String(file.birthtimeNs), String(file.mtimeNs)]))
      .digest("hex");
  } catch {
    return;
  }
}

/** One explicitly requested, disposable diagnostic. It cannot see the
 * owner's settings, integrations, credentials or ledger through Connector. */
function checkInstallation(executable: string, authorized: () => boolean): OwnedSession {
  const db = openDb(":memory:");
  const billing = new Billing(db);
  const integrations = new Integrations({ billing });
  let cancelled = false;
  const session = startLocalGrok({
    executable,
    db,
    integrations,
    workspace: "",
    dataDir: "",
    requests: new Requests(),
    changed() {},
    authorized: () => !cancelled && authorized(),
  });
  async function until(observed: () => boolean) {
    const end = Date.now() + 18000;
    while (!observed()) {
      if (cancelled || session.ended() || !authorized() || Date.now() >= end) throw Error("Offline check interrupted.");
      await wait(50);
    }
  }
  async function exercise() {
    await session.ready;
    const agent = integrations.get(LOCAL_LAUNCH.integration);
    if (!agent?.billing?.localOnly || !agent.replies || !agent.interrupt || !session.key()) throw Error("Missing local capabilities.");
    const rule = { mode: "strict", sources: [], taskCents: 0, monthlyCents: 0, stopPercent: 80 };
    if (billing.change({ kind: "user" }, { provider: LOCAL_LAUNCH.id, revision: billing.view([agent]).revision, rule }, [agent]))
      throw Error("Offline billing unavailable.");
    const row = () => agent.workbench?.list?.(1)[0];
    const id = row()?.sessionId;
    if (!id) throw Error("Missing session.");
    const messages = () => agent.workbench?.conversation?.(id, 10);
    if ("error" in (await agent.replies.send(id, "Synthetic check"))) throw Error("Exchange failed.");
    await until(() => row()?.state === "idle" && !!messages()?.[1]?.text?.includes("scripted reply"));
    if ("error" in (await agent.replies.send(id, "Synthetic interruption"))) throw Error("Interrupt check failed.");
    await until(() => messages()?.length === 4 && row()?.state === "running");
    const stop = await agent.interrupt.request(id);
    if ("error" in stop) throw Error("Stop failed.");
    await until(() => agent.interrupt?.status(id, stop.id)?.state === "stopped");
  }
  const ready = exercise().catch(() => {
    throw Error("The offline session check did not complete. No trust was granted.");
  });
  return {
    ready,
    key: () => undefined,
    ended: session.ended,
    async stop() {
      cancelled = true;
      await session.stop();
      await ready.catch(() => {});
    },
    release() {
      session.release();
      if (integrations.get(LOCAL_LAUNCH.integration)) throw Error("Offline check cleanup is incomplete.");
      db.close();
    },
  };
}

export async function grokLaunchers(options: Options, registry: Registry) {
  const slot = new LaunchSlot();
  const limits = new LimitStore(join(options.dataDir, "session-limits.json"));
  const isolated = new SessionLauncher(GROK_LAUNCH, (workspace, limits) => startManagedGrok({ ...options, workspace, limits }), limits, undefined, { slot });
  const installation = options.executable?.trim() || "No installation selected";
  const installed = identity(installation);
  const descriptor = localDescriptor(installation, installed ?? "missing");
  // Keep this qualification pin independent of future launcher upgrades.
  // The adapter also hashes the staged executable before every launch.
  const eligible =
    !!installed &&
    descriptor.harnessVersion === "2.0.15" &&
    descriptor.build === "7e3a8ac96523761f5ff05165f5dd274b6840a21a1822f165cd8725e20842ab91" &&
    (await fileSha256(descriptor.installation).catch(() => "")) === descriptor.build;
  function pinned() {
    if (!eligible || identity(installation) !== installed) throw Error("The installation changed. Restart and review it again.");
    return installation;
  }
  const profile = new ExecutionProfile(
    eligible ? descriptor : { ...descriptor, configuration: "Pinned Windows x64 installation unavailable. Restart after installation." },
    registry,
    new AuditLog(options.db),
    eligible ? (authorized) => checkInstallation(pinned(), authorized) : undefined,
  );
  const local = new SessionLauncher(
    LOCAL_LAUNCH,
    (workspace, limits, _token, authorized) => startLocalGrok({ ...options, executable: pinned(), workspace, limits, authorized }),
    limits,
    undefined,
    { slot, profile },
  );
  return { isolated, local } as const;
}
