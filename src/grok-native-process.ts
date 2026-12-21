// Shared same-account Windows transport. The installed launcher owns the
// release and identity checks. No service, endpoint or credential is injected.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { constants, realpathSync } from "node:fs";
import { copyFile, mkdtemp, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { grokStdioArguments, prepareLoopbackJob } from "./grok-loopback.ts";
import type { InstalledGrokSelection } from "./grok-native-policy.ts";
import { spawnGrokClient, stopManagedGrokChild } from "./grok-process.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import { directoryId } from "./messaging/project-consent.ts";
import type { NativeAdapter } from "./native-session.ts";

export function directoryPin(path: string) {
  const id = directoryId(path);
  if (!id || realpathSync.native(path) !== path) throw Error("Unqualified native directory.");
  return { id, current: () => directoryId(path, false) === id && realpathSync.native(path) === path };
}

export async function temporaryDirectory(prefix: string) {
  const path = await mkdtemp(join(realpathSync.native(tmpdir()), prefix));
  try {
    return { path, ...directoryPin(path) };
  } catch (error) {
    // An unqualified path is never a recursive deletion target.
    await rmdir(path);
    throw error;
  }
}

export function privateEnvironment(home: string, scratch: string) {
  // Do not spread the parent environment or inject API keys, endpoints or
  // billing overrides. Home selection is not filesystem isolation.
  const system = process.env.SystemRoot!;
  return {
    SystemRoot: system,
    WINDIR: system,
    PATH: join(system, "System32"),
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: home.slice(0, 2),
    HOMEPATH: home.slice(2),
    GROK_HOME: join(home, ".grok"),
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    TEMP: scratch,
    TMP: scratch,
    GROK_DISABLE_AUTOUPDATER: "1",
  };
}

interface Installation {
  executable: string;
  home: string;
  build: string;
  current(): boolean;
  release?: InstalledGrokSelection;
  kind: "installed" | "windows-fixture";
}
export function processPipes({ executable, home, build, current: valid, kind, release }: Installation, workspace: string, model: string) {
  const installed = kind === "installed";
  let child: ChildProcessWithoutNullStreams | undefined;
  let scratch: { path: string; current(): boolean } | undefined;
  return {
    async open({ signal, current, disconnected }: Parameters<NativeAdapter["connect"]>[0]) {
      function check() {
        signal.throwIfAborted();
        if (
          installed
            ? !release ||
              release.expires <= Date.now() ||
              release.home !== home ||
              release.workspace !== workspace ||
              release.installation !== executable ||
              release.model !== model ||
              release.build !== build
            : kind !== "windows-fixture" || !!release || basename(executable) !== "fixture.exe"
        )
          throw Error("Installed Grok execution is disabled.");
        if (!valid() || !current() || (scratch && !scratch.current())) throw Error("Native launch authority changed.");
      }
      check();
      scratch = await temporaryDirectory("ac-native-job-");
      const { path } = scratch;
      check();
      const env = privateEnvironment(home, path);
      const helper = await prepareLoopbackJob(path, env);
      check();
      const staged = join(path, installed ? "grok.exe" : "client.exe");
      await copyFile(executable, staged, constants.COPYFILE_EXCL);
      if ((await fileSha256(staged)) !== build) throw Error("Native build changed.");
      check();
      const args = grokStdioArguments(model, 1, path);
      if (installed) args.unshift("--tools", "");
      child = spawnGrokClient(helper, staged, args, { cwd: workspace, env });
      child.once("error", disconnected);
      child.once("exit", disconnected);
      return { input: child.stdin, output: child.stdout };
    },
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
