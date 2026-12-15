import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtemp, realpath, rm, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { checkLimits, DEFAULT_LIMITS, type SessionLimits } from "./session-limits.ts";
import type { AgentAccess } from "./messaging/access.ts";
import type { Db } from "./db.ts";
import type { Requests } from "./requests.ts";
import type { AgentIntegration, Integrations } from "./messaging/integration.ts";
import { managedGrokSession } from "./messaging/integrations/grok-acp.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import { prepareGrokJob, spawnGrokClient, stopManagedGrokChild } from "./grok-process.ts";
export { stopManagedGrokChild } from "./grok-process.ts";

export const GROK_BUILD = {
  version: "2.0.15",
  sha256: "7e3a8ac96523761f5ff05165f5dd274b6840a21a1822f165cd8725e20842ab91",
  model: "grok-4.7",
};
// The pinned client cannot prove the effective wallet, grants, automatic funding
// or fallback route. A cap field or an owner file cannot qualify this connection.
export const HOSTED_BLOCK =
  "Hosted Grok turns and history recovery are disabled pending separate qualification and owner approval. Session discovery and close remain available.";

/** What Settings shows for the launcher (src/session-launcher.ts). */
export const GROK_LAUNCH = {
  id: "grok-acp",
  name: "Grok Build",
  help: `${HOSTED_BLOCK} Grok can read outside the workspace without an approval card. Use an isolated account with restricted file access.`,
};
export const grokLaunchExecutable = () =>
  process.env.AGENT_CONNECTOR_GROK_ACP_EXE ??
  join(process.env.LOCALAPPDATA ?? "", "AgentConnector", "GrokQualification", "bin", GROK_BUILD.version, "grok.exe");

/** Single opt-in Windows workbench session. Its registry identity ends with its owned pipes. */
export function startManagedGrok(options: {
  workspace: string;
  executable: string;
  limits?: SessionLimits;
  access?: AgentAccess;
  recover?: never;
  dataDir: string;
  requests: Requests;
  db: Db;
  integrations: Integrations;
  changed: () => void;
}) {
  if (options.recover !== undefined) throw Error(HOSTED_BLOCK);
  const lifetime = new AbortController();
  let registered: AgentIntegration | undefined, unregister: (() => void) | undefined;
  let closing = false,
    child: ChildProcessWithoutNullStreams | undefined,
    scratch: string | undefined;
  let stopping: Promise<void> | undefined;
  let preparing: Promise<string> | undefined;
  let stopped = false;
  let launchError: Error | undefined;
  function stop() {
    closing = true;
    lifetime.abort();
    stopping ??= Promise.resolve()
      .then(async () => {
        await preparing?.catch(() => {});
        if (child) {
          await stopManagedGrokChild(child);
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
    const modelTurns = limits.modelTurns;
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
    child.on("error", (error) => {
      launchError ??= error;
    });
    await managedGrokSession({
      input: child.stdin,
      output: child.stdout,
      workspace,
      db: options.db,
      requests: options.requests,
      relay: { child, dataDir: options.dataDir },
      register: (integration) => {
        const enrolled = { ...integration, billing: { provider: "grok", note: HOSTED_BLOCK } };
        unregister = options.integrations.enroll(enrolled);
        registered = options.integrations.get(integration.id);
      },
      turnTimeoutMs: limits.turnMs,
      ownerDecisionMs: limits.approvalMs,
      windowMs: limits.windowMs,
      modelTurns,
      expectedModel: GROK_BUILD.model,
      access: options.access,
      signal: lifetime.signal,
      beforeTurn: async () => HOSTED_BLOCK,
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
    checkPremium: async () => (closing ? "The managed Grok session is offline." : HOSTED_BLOCK),
  };
}
