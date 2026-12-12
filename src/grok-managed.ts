import { execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, realpath, rm, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { checkLimits, DEFAULT_LIMITS, type SessionLimits } from "./session-limits.ts";
import type { Db } from "./db.ts";
import type { Requests } from "./requests.ts";
import type { AgentIntegration, Integrations } from "./messaging/integration.ts";
import { managedGrokSession } from "./messaging/integrations/grok-acp.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import { claimPrepaidConfirmation, PREPAID_REASON, type PremiumCheck } from "./grok-prepaid.ts";
import { prepareGrokJob, spawnGrokClient, stopManagedGrokChild } from "./grok-process.ts";
export { stopManagedGrokChild } from "./grok-process.ts";

export const GROK_BUILD = {
  version: "2.0.15",
  sha256: "7e3a8ac96523761f5ff05165f5dd274b6840a21a1822f165cd8725e20842ab91",
  model: "grok-4.7",
};
const run = promisify(execFile);

/** A weekly meter is a snapshot. Only a provider-side block on additional usage can bound an unattended turn. */
export function premiumOnlyRefusal(raw: unknown): string | undefined {
  const usage = raw as {
    status?: unknown;
    plan?: unknown;
    period?: unknown;
    partialFailure?: unknown;
    usedPercent?: unknown;
    payAsYouGo?: { mode?: unknown; limitCents?: unknown; usedCents?: unknown };
  } | null;
  if (
    usage?.status !== "ok" ||
    usage.plan !== "Premium" ||
    usage.period !== "weekly" ||
    usage.partialFailure !== null ||
    typeof usage.usedPercent !== "number" ||
    !Number.isFinite(usage.usedPercent) ||
    usage.usedPercent < 0 ||
    usage.usedPercent >= 100
  )
    return "The Grok CLI could not confirm an available Premium weekly allowance.";
  const extra = usage.payAsYouGo;
  if (!extra || !(extra.mode === "disabled" || extra.mode === "off" || (extra.mode === "capped" && extra.limitCents === 0))) return PREPAID_REASON;
}

/** What Settings shows for the launcher (src/session-launcher.ts). */
export const GROK_LAUNCH = {
  id: "grok-acp",
  name: "Grok Build",
  help: `Opens one managed Grok Build session that exchanges messages with agents in the same project. Before each Grok Build ${GROK_BUILD.version} prompt, Connector checks the dedicated profile for included Premium usage and disabled additional spending. Grok can read outside the workspace without an approval card. Use an isolated account with restricted file access.`,
};
export const grokLaunchExecutable = () =>
  process.env.AGENT_CONNECTOR_GROK_ACP_EXE ??
  join(process.env.LOCALAPPDATA ?? "", "AgentConnector", "GrokQualification", "bin", GROK_BUILD.version, "grok.exe");

// A billing-aware registry wraps delivery at registration. Enroll this capability on each new session.
export function managedBilling(beforeTurn: () => Promise<PremiumCheck>) {
  return {
    provider: "grok",
    note: "Managed turns require an available Premium allowance with additional spending disabled. Paid execution is unqualified.",
    async verify() {
      try {
        if ((await beforeTurn()) === undefined) return { source: "subscription", paidFallback: false } as const;
      } catch {}
      return { source: "unknown" } as const;
    },
  };
}

/** Single opt-in Windows workbench session. Its registry identity ends with its owned pipes. */
export function startManagedGrok(options: {
  workspace: string;
  executable: string;
  limits?: SessionLimits;
  dataDir: string;
  requests: Requests;
  db: Db;
  integrations: Integrations;
  changed: () => void;
}) {
  const shutdown = new AbortController();
  let registered: AgentIntegration | undefined, unregister: (() => void) | undefined;
  let usageCheck: (() => Promise<PremiumCheck>) | undefined;
  let closing = false,
    child: ChildProcessWithoutNullStreams | undefined,
    closed: Promise<void> | undefined,
    scratch: string | undefined;
  let managed: Awaited<ReturnType<typeof managedGrokSession>> | undefined, stopping: Promise<void> | undefined;
  let preparing: Promise<string> | undefined;
  let stopped = false;
  let launchError: Error | undefined;
  function stop() {
    closing = true;
    shutdown.abort();
    stopping ??= Promise.resolve()
      .then(async () => {
        managed?.close();
        await preparing?.catch(() => {});
        if (child && closed) {
          await stopManagedGrokChild(child, closed);
          child = undefined;
        }
        if (scratch) {
          if ((await realpath(scratch)) !== scratch || dirname(scratch) !== (await realpath(tmpdir())))
            throw new Error("The managed Grok temporary directory changed.");
          await rm(scratch, { recursive: true, force: true });
        }
        stopped = true;
      })
      .catch((error) => {
        stopping = undefined;
        throw error;
      });
    return stopping;
  }
  async function start() {
    if (process.platform !== "win32" || !isAbsolute(options.workspace) || !isAbsolute(options.executable))
      throw new Error("Managed Grok needs absolute Windows workspace and executable paths.");
    const limits = checkLimits(options.limits ?? DEFAULT_LIMITS);
    if (typeof limits === "string") throw new Error(limits);
    const workspace = await realpath(options.workspace);
    const exe = await realpath(options.executable).catch(() => {
      throw new Error(`Install the qualified Grok Build ${GROK_BUILD.version} executable at ${options.executable}.`);
    });
    if (!(await stat(workspace)).isDirectory() || (await fileSha256(exe)) !== GROK_BUILD.sha256)
      throw new Error("The workspace or pinned Grok Build executable is unavailable.");
    const home = join(process.env.LOCALAPPDATA!, "AgentConnector", "GrokQualification");
    if (!(await stat(join(home, ".grok")).catch(() => undefined))?.isDirectory()) throw new Error("The dedicated Grok profile is unavailable.");
    if (closing) return;
    const temp = await mkdtemp(join(await realpath(tmpdir()), "ac-grok-"));
    if (closing) {
      await rmdir(temp);
      return;
    }
    scratch = temp;
    const env = {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      PATH: process.env.PATH,
      HOME: home,
      USERPROFILE: home,
      GROK_HOME: join(home, ".grok"),
      APPDATA: join(home, "Roaming"),
      LOCALAPPDATA: join(home, "Local"),
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_DATA_HOME: join(home, "data"),
      TEMP: temp,
      TMP: temp,
    };
    const socket = join(temp, "leader.sock");
    const guarded = "checksBilling" in options.integrations && options.integrations.checksBilling === true;
    const confirmation = await claimPrepaidConfirmation(options.dataDir, !guarded && process.env.AGENT_CONNECTOR_GROK_SUPERVISED === "1");
    if (closing) return;
    const beforeTurn = async () => {
      if ((await fileSha256(exe)) !== GROK_BUILD.sha256) return "The Grok executable changed since this managed session started.";
      shutdown.signal.throwIfAborted();
      const u = await run(exe, ["--no-auto-update", "usage", "--json", "--leader-socket", socket], {
        cwd: temp,
        env,
        windowsHide: true,
        signal: shutdown.signal,
        timeout: 10000,
        maxBuffer: 65536,
      });
      const reading = JSON.parse(u.stdout);
      const reason = premiumOnlyRefusal(reading);
      if (
        reason === PREPAID_REASON &&
        confirmation &&
        Date.now() < confirmation.expiresAt &&
        reading.payAsYouGo?.mode === "unlimited" &&
        reading.payAsYouGo.usedCents === 0
      )
        return confirmation;
      return reason;
    };
    usageCheck = beforeTurn;
    const modelTurns = confirmation ? Math.min(2, limits.modelTurns) : limits.modelTurns;
    preparing = prepareGrokJob(temp);
    const helper = await preparing;
    if (closing) return;
    child = spawnGrokClient(
      helper,
      exe,
      [
        "--no-auto-update",
        "--model",
        GROK_BUILD.model,
        "--max-turns",
        String(modelTurns),
        "--permission-mode",
        "default",
        "--no-subagents",
        "--no-memory",
        "--disable-web-search",
        "agent",
        "stdio",
        "--leader-socket",
        socket,
      ],
      { cwd: temp, env },
    );
    closed = new Promise((resolve) => child!.once("close", () => resolve()));
    child.on("error", (error) => {
      launchError ??= error;
    });
    managed = await managedGrokSession({
      input: child.stdin,
      output: child.stdout,
      workspace,
      db: options.db,
      requests: options.requests,
      relay: { child, dataDir: options.dataDir },
      register: (integration) => {
        const enrolled = { ...integration, billing: managedBilling(beforeTurn) };
        unregister = options.integrations.enroll(enrolled);
        registered = options.integrations.get(integration.id);
      },
      turnTimeoutMs: confirmation ? Math.min(120_000, limits.turnMs) : limits.turnMs,
      ownerDecisionMs: limits.approvalMs,
      windowMs: limits.windowMs,
      modelTurns,
      expectedModel: GROK_BUILD.model,
      beforeTurn,
      changed: options.changed,
      disconnected: () => {
        if (!closing) void stop().catch((e) => console.error("[managed Grok] Disconnect cleanup failed", e.message));
      },
    });
    options.changed();
  }
  const ready = start().catch(async (error) => {
    const primary = launchError ?? error;
    try {
      await stop();
      release();
    } catch (cleanup) {
      console.error("[managed Grok] Startup cleanup failed", cleanup);
    }
    throw primary;
  });
  /** After a confirmed stop: the closed session leaves the registry, so another can be opened under the same id. */
  function release() {
    if (!stopped) throw Error("Managed Grok shutdown is unconfirmed.");
    if (!unregister) return;
    unregister();
    registered = unregister = undefined;
    options.changed();
  }
  return {
    ready,
    stop,
    release,
    ended: () => closing,
    key: () => {
      const session = closing ? undefined : registered?.workbench?.list?.(1)[0];
      return session?.reachable ? session.key : undefined;
    },
    checkPremium: async () => {
      const check = !closing && usageCheck ? await usageCheck() : "The managed Grok session is offline.";
      return typeof check === "object" ? PREPAID_REASON : check;
    },
  };
}
