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
 * Everything the host inherits. Nothing is copied from the engine's environment,
 * so no API key, endpoint, proxy or billing override can reach it. Home selection
 * is not filesystem isolation: the process still runs as the Windows user.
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

/** The owner's approval to start one exact installed client. Nothing in this repository creates one. */
export type MuseApproval = Readonly<{ installation: string; home: string; workspace: string; build: string; expires: number }>;

interface Installation {
  executable: string;
  home: string;
  /** SHA-256 of the executable. The staged copy must match it. */
  build: string;
  current(): boolean;
  kind: "installed" | "windows-fixture";
  approval?: MuseApproval;
}

const DISABLED = "Installed Muse Code execution is disabled.";

export function museProcessPipes({ executable, home, build, current: valid, kind, approval }: Installation, workspace: string) {
  const installed = kind === "installed";
  let child: ChildProcessWithoutNullStreams | undefined;
  let scratch: { path: string; current(): boolean } | undefined;
  return {
    home: museData(home),
    async open({ signal, current, disconnected }: Parameters<NativeAdapter["connect"]>[0]) {
      function check() {
        signal.throwIfAborted();
        // The fixture kind starts only a test program. The installed kind starts only the exact
        // image, folders and build of an approval that has not expired.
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
        if (!valid() || !current() || (scratch && !scratch.current())) throw Error("Native launch authority changed.");
      }
      if (child || scratch) throw Error("Native launch already started.");
      check();
      scratch = await temporaryDirectory("ac-muse-job-");
      const { path } = scratch;
      check();
      const env = museEnvironment(home, path);
      const helper = await prepareLoopbackJob(path, env);
      check();
      const staged = join(path, installed ? "muse.exe" : "client.exe");
      await copyFile(executable, staged, constants.COPYFILE_EXCL);
      if ((await fileSha256(staged)) !== build) throw Error("Native build changed.");
      check();
      child = spawnGrokClient(helper, staged, [...MUSE_SERVE], { cwd: workspace, env });
      // Any exit is unexpected: the owner's Close goes through stop(). The session fails closed.
      child.once("error", disconnected);
      child.once("exit", disconnected);
      return { input: child.stdin, output: child.stdout };
    },
    /** Resolves only once the whole job has closed and the launch folder is gone. */
    async stop() {
      if (child) await stopManagedGrokChild(child);
      child = undefined;
      if (scratch) {
        if (!scratch.current()) throw Error("Native launch directory changed.");
        await rm(scratch.path, { recursive: true, maxRetries: 5, retryDelay: 100 });
        scratch = undefined;
      }
    },
  };
}
