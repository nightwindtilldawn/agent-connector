import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, realpath, rm, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { Db } from "./db.ts";
import type { Requests } from "./requests.ts";
import type { AgentIntegration, Integrations } from "./messaging/integration.ts";
import { managedGrokSession, type GrokWalletReading } from "./messaging/integrations/grok-acp.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import { stopTree } from "./knowledge/process-tree.ts";

export const GROK_BUILD = {
  version: "2.0.15",
  sha256: "7e3a8ac96523761f5ff05165f5dd274b6840a21a1822f165cd8725e20842ab91",
  model: "grok-4.7",
};
const run = promisify(execFile);

function weeklyAllowanceRefusal(raw: unknown): string | undefined {
  const usage = raw as {
    status?: unknown;
    plan?: unknown;
    period?: unknown;
    partialFailure?: unknown;
    usedPercent?: unknown;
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
}

function walletRefusal(wallet: GrokWalletReading): string | undefined {
  const billing = wallet.billing as { config?: { isUnifiedBillingUser?: unknown; prepaidBalance?: { val?: unknown } } } | null;
  const topUp = wallet.topUp as { rule?: { enabled?: unknown } } | null;
  const config = billing?.config;
  const enabled = topUp?.rule?.enabled;
  const balance = config?.prepaidBalance?.val;
  if (enabled === true) return "Grok auto top-up is on.";
  if (config?.isUnifiedBillingUser !== true || typeof enabled !== "boolean" || balance == null)
    return "Grok could not verify unified prepaid billing, auto top-up off and a $0 prepaid balance on this session.";
  if (balance !== 0 && balance !== "0") return "Grok did not confirm a $0 prepaid credit balance.";
}

/** Always check the weekly meter. Only the owner-selected session can omit the separate wallet reads. */
export async function premiumTurnRefusal(raw: unknown, readWallet: () => Promise<GrokWalletReading>, skipWalletCheck = false): Promise<string | undefined> {
  const reason = weeklyAllowanceRefusal(raw);
  if (reason || skipWalletCheck) return reason;
  return walletRefusal(await readWallet());
}

export async function stopManagedGrokChild(child: ChildProcessWithoutNullStreams, closed: Promise<void>) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null)
    throw new Error("Managed Grok exited before its process tree could be confirmed. Its temporary directory was retained.");
  if (!(await stopTree(child.pid, closed, { deadlineMs: 3500 })))
    throw new Error("Could not confirm managed Grok process-tree shutdown. Its temporary directory was retained.");
}

/** Single opt-in Windows workbench session. Its registry identity ends with its owned pipes. */
export function startManagedGrok(options: {
  workspace: string;
  executable: string;
  skipWalletCheck?: boolean;
  dataDir: string;
  requests: Requests;
  db: Db;
  integrations: Integrations;
  changed: () => void;
}) {
  const shutdown = new AbortController();
  let registered: AgentIntegration | undefined;
  let closing = false,
    child: ChildProcessWithoutNullStreams | undefined,
    closed: Promise<void> | undefined,
    scratch: string | undefined;
  let managed: Awaited<ReturnType<typeof managedGrokSession>> | undefined, stopping: Promise<void> | undefined;
  function stop() {
    closing = true;
    shutdown.abort();
    return (stopping ??= Promise.resolve().then(async () => {
      managed?.close();
      if (child && closed) await stopManagedGrokChild(child, closed);
      if (scratch) {
        if ((await realpath(scratch)) !== scratch || dirname(scratch) !== (await realpath(tmpdir())))
          throw new Error("The managed Grok temporary directory changed.");
        await rm(scratch, { recursive: true, force: true });
      }
    }));
  }
  async function start() {
    if (process.platform !== "win32" || !isAbsolute(options.workspace) || !isAbsolute(options.executable))
      throw new Error("Managed Grok needs absolute Windows workspace and executable paths.");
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
    const beforeTurn = async (readWallet: () => Promise<GrokWalletReading>) => {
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
      return premiumTurnRefusal(JSON.parse(u.stdout), readWallet, options.skipWalletCheck === true);
    };
    child = spawn(
      exe,
      [
        "--no-auto-update",
        "--model",
        GROK_BUILD.model,
        "--max-turns",
        "2",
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
      { cwd: temp, env, windowsHide: true },
    );
    closed = new Promise((resolve) => child!.once("close", () => resolve()));
    child.on("error", () => {});
    child.stderr.resume();
    managed = await managedGrokSession({
      input: child.stdin,
      output: child.stdout,
      workspace,
      db: options.db,
      requests: options.requests,
      relay: { child, dataDir: options.dataDir },
      register: (integration) => {
        options.integrations.register(integration);
        registered = integration;
      },
      expectedModel: GROK_BUILD.model,
      beforeTurn,
      changed: options.changed,
      disconnected: () => {
        void stop().catch((e) => console.error("[managed Grok]", e.message));
      },
    });
    options.changed();
  }
  const ready = start().catch(async (error) => {
    await stop();
    if (registered) options.integrations.unregister(registered);
    throw error;
  });
  return { ready, stop, checkPremium: async () => (!closing && managed ? managed.checkPremium() : "The managed Grok session is offline.") };
}
