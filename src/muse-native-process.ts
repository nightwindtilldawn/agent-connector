// A Connector-owned MSP host process on Windows, over private stdio pipes
// (docs/muse.md). The kill-on-close job, staging and directory pins are the
// ones the Grok native transport uses. Only the command line, the environment
// and the data folder are specific to Muse Code, and each is an assumption
// until a real host confirms it.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { prepareLoopbackJob } from "./grok-loopback.ts";
import { spawnGrokClient, stopManagedGrokChild } from "./grok-process.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import type { NativeAdapter } from "./native-session.ts";
import { temporaryDirectory } from "./windows-installation.ts";

/** The whole command line. No model, prompt, flag or path is ever appended. */
export const MUSE_SERVE = Object.freeze(["serve"]);
/** The host's data folder inside the private home. The host must report this exact folder. */
export const museData = (home: string) => join(home, ".muse");

/**
 * The fourteen variables the host is started with. Only the system root is read from the engine's
 * environment. Node's Windows process launcher also copies LOGONSERVER, SYSTEMDRIVE, USERDOMAIN and
 * USERNAME from the engine when a map leaves them out, so the host sees eighteen names. No API key,
 * endpoint, proxy, profile or billing override set for the engine is passed on. This selects a
 * home. It is not isolation: the process runs as the same Windows user and can read what that user can.
 */
export function museEnvironment(home: string, scratch: string): NodeJS.ProcessEnv {
  const system = process.env.SystemRoot!;
  return {
    SystemRoot: system,
    WINDIR: system,
    PATH: join(system, "System32"),
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: home.slice(0, 2),
    HOMEPATH: home.slice(2),
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    MUSE_HOME: museData(home),
    TEMP: scratch,
    TMP: scratch,
  };
}

/**
 * A launch check the caller supplies for one exact installed client. It is compared at each step of
 * the start. It is not a grant: it holds no authority of its own and nothing in this repository creates one.
 */
export type MuseApproval = Readonly<{ installation: string; home: string; workspace: string; build: string; expires: number }>;

interface Installation {
  executable: string;
  home: string;
  /** SHA-256 of the executable. The staged copy must match it. */
  build: string;
  current(): boolean;
  /** The workspace a measurement was made for. A launch for any other folder is refused. */
  workspace?: string;
  kind: "installed" | "windows-fixture";
  approval?: MuseApproval;
}

const DISABLED = "Installed Muse Code execution is disabled.";

interface Launch {
  /** Set by stop. The start ends at its next check and never spawns. */
  cancelled: boolean;
  /** Settles when the start has returned or thrown. Nothing of this launch is created after it. */
  settled: Promise<void>;
  scratch?: { path: string; current(): boolean };
  child?: ChildProcessWithoutNullStreams;
}

/**
 * One launch at a time. `open` takes ownership before its first await, so a second open is
 * refused while one is opening, running or stopping. `stop` cancels a start that is still
 * pending, waits for it to end, then removes everything the launch created.
 */
export function museProcessPipes({ executable, home, build, current: valid, workspace: measured, kind, approval }: Installation, workspace: string) {
  const installed = kind === "installed";
  let owned: Launch | undefined;
  let stopping: Promise<void> | undefined;
  return {
    home: museData(home),
    async open({ signal, current, disconnected }: Parameters<NativeAdapter["connect"]>[0]) {
      if (owned || stopping) throw Error("Native launch already started.");
      let settle = () => {};
      const launch: Launch = { cancelled: false, settled: new Promise<void>((resolve) => (settle = resolve)) };
      owned = launch;
      function check() {
        if (launch.cancelled) throw Error("Native startup cancelled.");
        signal.throwIfAborted();
        // The fixture kind starts only a test program. The installed kind starts only the exact
        // image, folders and build of the launch check its caller supplied, before that expires.
        if (
          installed
            ? !approval ||
              !Number.isSafeInteger(approval.expires) ||
              approval.expires <= Date.now() ||
              approval.home !== home ||
              approval.workspace !== workspace ||
              approval.installation !== executable ||
              approval.build !== build ||
              basename(executable).toLowerCase() !== "muse.exe"
            : kind !== "windows-fixture" || !!approval || basename(executable) !== "fixture.exe"
        )
          throw Error(DISABLED);
        if ((measured !== undefined && measured !== workspace) || !valid() || !current() || (launch.scratch && !launch.scratch.current()))
          throw Error("Native launch authority changed.");
      }
      try {
        check();
        // The drive check behind this can take seconds on a cold machine. It ends with the launch.
        launch.scratch = await temporaryDirectory("ac-muse-job-", signal);
        const { path } = launch.scratch;
        check();
        const env = museEnvironment(home, path);
        const helper = await prepareLoopbackJob(path, env);
        check();
        const staged = join(path, installed ? "muse.exe" : "client.exe");
        await copyFile(executable, staged, constants.COPYFILE_EXCL);
        if ((await fileSha256(staged)) !== build) throw Error("Native build changed.");
        // No await between this check and the spawn: a stop that arrived first is always seen.
        check();
        const child = spawnGrokClient(helper, staged, [...MUSE_SERVE], { cwd: workspace, env });
        launch.child = child;
        // Any exit is unexpected: the owner's Close goes through stop(). The session fails closed.
        child.once("error", disconnected);
        child.once("exit", disconnected);
        return { input: child.stdin, output: child.stdout };
      } catch (error) {
        // A start that created nothing holds nothing. Anything else stays owned until stop removes it.
        if (owned === launch && !stopping && !launch.scratch) owned = undefined;
        throw error;
      } finally {
        settle();
      }
    },
    /** Resolves only once the start has ended, the whole job has closed and the launch folder is gone. A failure can be retried. */
    stop() {
      stopping ??= (async () => {
        const launch = owned;
        if (!launch) return;
        launch.cancelled = true;
        await launch.settled;
        if (launch.child) await stopManagedGrokChild(launch.child);
        launch.child = undefined;
        if (launch.scratch) {
          if (!launch.scratch.current()) throw Error("Native launch directory changed.");
          await rm(launch.scratch.path, { recursive: true, maxRetries: 5, retryDelay: 100 });
          launch.scratch = undefined;
        }
        owned = undefined;
      })().finally(() => {
        stopping = undefined;
      });
      return stopping;
    },
  };
}
