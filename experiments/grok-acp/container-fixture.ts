import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { GROK_BUILD, GROK_INTEGRATION } from "../../src/grok-build.ts";
import { copyFile, mkdir, mkdtemp, realpath, rm, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { checkLimits, DEFAULT_LIMITS, type SessionLimits } from "../../src/session-limits.ts";
import type { AgentAccess } from "../../src/messaging/access.ts";
import type { Db } from "../../src/db.ts";
import type { Requests } from "../../src/requests.ts";
import type { AgentIntegration, Integrations } from "../../src/messaging/integration.ts";
import { HOSTED_BLOCK, managedGrokSession } from "../../src/messaging/integrations/grok-acp.ts";
import { fileSha256 } from "../../src/knowledge/qualified-builds.ts";
import { prepareGrokJob, removeGrokProfile, spawnGrokClient, stopManagedGrokChild } from "../../src/grok-process.ts";
export { GROK_BUILD };

export { HOSTED_BLOCK };

// Historical offline experiment and synthetic lifetime tests only.
export const GROK_LAUNCH = {
  id: GROK_INTEGRATION,
  name: "Grok Build",
  help: `${HOSTED_BLOCK} The selected folder labels the connection. The launcher grants no workspace access. Files shared with all Windows app packages may still be readable.`,
};
// Never registered by the desktop or engine.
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
          if ((await realpath(scratch)) !== scratch || dirname(scratch) !== (await realpath(tmpdir())))
            throw new Error("The managed Grok temporary directory changed.");
          if (profile) {
            await removeGrokProfile(await preparing!, profile);
            profile = undefined;
          }
          await rm(scratch, { recursive: true, force: true, maxRetries: 5 });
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
    const temp = await mkdtemp(join(await realpath(tmpdir()), "ac-grok-fixture-"));
    if (closing) {
      await rmdir(temp);
      return;
    }
    scratch = temp;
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
