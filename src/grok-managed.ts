import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unifiedGrok } from "./agents/native-locations.ts";
import { scratch as createScratch } from "./temporary.ts";
import { copyFile, mkdir, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { checkLimits, DEFAULT_LIMITS, type SessionLimits } from "./session-limits.ts";
import type { AgentAccess } from "./messaging/access.ts";
import type { Db } from "./db.ts";
import type { Requests } from "./requests.ts";
import type { AgentIntegration, Integrations } from "./messaging/integration.ts";
import { HOSTED_BLOCK, managedGrokSession } from "./messaging/integrations/grok-acp.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import { prepareGrokJob, removeGrokProfile, spawnGrokClient, stopManagedGrokChild } from "./grok-process.ts";
export { stopManagedGrokChild } from "./grok-process.ts";

export const GROK_BUILD = {
  version: "2.0.15",
  sha256: "7e3a8ac96523761f5ff05165f5dd274b6840a21a1822f165cd8725e20842ab91",
};
export { HOSTED_BLOCK };

/** What Settings shows for the launcher (src/session-launcher.ts). */
export const GROK_LAUNCH = {
  id: "grok-acp",
  name: "Grok Build",
  help: `${HOSTED_BLOCK} The selected folder labels the connection. The launcher grants no workspace access. Files shared with all Windows app packages may still be readable.`,
};
export const grokLaunchExecutable = () =>
  unifiedGrok() ?? join(process.env.LOCALAPPDATA ?? "", "AgentConnector", "GrokQualification", "bin", GROK_BUILD.version, "grok.exe");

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
    scratch: ReturnType<typeof createScratch> | undefined;
  let stopping: Promise<void> | undefined;
  let preparing: Promise<string> | undefined;
  let profile: string | undefined;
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
          if ((await realpath(scratch.path)) !== scratch.path || dirname(scratch.path) !== (await realpath(tmpdir())))
            throw new Error("The managed Grok temporary directory changed.");
          if (profile) {
            await removeGrokProfile(await preparing!, profile);
            profile = undefined;
          }
          await scratch.release();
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
    if (!(await stat(workspace)).isDirectory()) throw new Error("The workspace is unavailable.");
    if (closing) return;
    const size = (await stat(exe)).size;
    if (closing) return;
    // The private copy also unpacks its own runtime into the disposable home.
    const owned = createScratch(options.dataDir, "grok", size + 512 * 1024 ** 2);
    const temp = owned.path;
    scratch = owned;
    const home = join(temp, "home");
    const staged = join(temp, "bin", "grok.exe");
    const socket = join(home, "leader.sock");
    const modelTurns = limits.modelTurns;
    // Hash the private copy we actually start. Only the empty home is writable
    // by the container. Never grant it access to the install or selected folder.
    preparing = (async () => {
      await mkdir(join(temp, "bin"));
      await copyFile(exe, staged);
      if ((await fileSha256(staged)) !== GROK_BUILD.sha256) throw Error("The pinned Grok Build executable is unavailable.");
      await mkdir(join(home, ".grok"), { recursive: true });
      return prepareGrokJob(temp);
    })();
    const helper = await preparing;
    const env = {
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      PATH: join(process.env.SystemRoot!, "System32"),
      HOME: home,
      USERPROFILE: home,
      GROK_HOME: join(home, ".grok"),
      APPDATA: home,
      LOCALAPPDATA: home,
      XDG_CONFIG_HOME: home,
      XDG_DATA_HOME: home,
      TEMP: home,
      TMP: home,
      GROK_DISABLE_AUTOUPDATER: "1",
    };
    if (closing) return;
    profile = randomUUID();
    child = spawnGrokClient(
      helper,
      staged,
      [
        "--no-auto-update",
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
      profile,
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
      register: (integration) => {
        const enrolled = { ...integration, billing: { provider: "grok", note: HOSTED_BLOCK } };
        unregister = options.integrations.enroll(enrolled);
        registered = options.integrations.get(integration.id);
      },
      turnTimeoutMs: limits.turnMs,
      ownerDecisionMs: limits.approvalMs,
      windowMs: limits.windowMs,
      modelTurns,
      access: options.access,
      signal: lifetime.signal,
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
