// Shared same-account Windows transport. The installed launcher owns the
// release and identity checks. No service, endpoint or credential is injected.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { grokStdioArguments, prepareLoopbackJob } from "./grok-loopback.ts";
import type { InstalledGrokSelection } from "./grok-native-policy.ts";
import { spawnGrokClient, stopManagedGrokChild } from "./grok-process.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import { temporaryDirectory, directoryPin } from "./windows-installation.ts";
import type { NativeAdapter, NativeConversation } from "./native-session.ts";

export { temporaryDirectory, directoryPin };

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
    // max_retries=0 leaves a separate turn-level loop that sends the same
    // prompt again after a server error or a dropped or cut-off response.
    GROK_TURN_TRANSIENT_RETRY: "0",
    // Otherwise each completed turn sends the answer in one more model request.
    GROK_TURN_SUMMARY: "0",
  };
}

interface Installation {
  executable: string;
  home: string;
  build: string;
  current(): boolean;
  release?: InstalledGrokSelection;
  conversation?: NativeConversation;
  kind: "installed" | "windows-fixture";
}
export function processPipes({ executable, home, build, current: valid, kind, release, conversation }: Installation, workspace: string, model: string) {
  const installed = kind === "installed";
  let child: ChildProcessWithoutNullStreams | undefined;
  let scratch: { path: string; current(): boolean } | undefined;
  let opening: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  return {
    async open({ signal, current, disconnected }: Parameters<NativeAdapter["connect"]>[0]) {
      // Claim the pipes before creating anything. Keep partial launches owned
      // until Stop confirms cleanup, even when the original open rejected.
      if (opening || stopping || child || scratch) throw Error("Native launch already started.");
      const ready = Promise.withResolvers<void>();
      opening = ready.promise;
      function check() {
        if (stopping) throw Error("Native startup cancelled.");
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
      try {
        check();
        scratch = await temporaryDirectory("ac-native-job-", signal);
        const { path } = scratch;
        check();
        const env = privateEnvironment(home, path);
        const helper = await prepareLoopbackJob(path, env);
        check();
        const staged = join(path, installed ? "grok.exe" : "client.exe");
        await copyFile(executable, staged, constants.COPYFILE_EXCL);
        if ((await fileSha256(staged)) !== build) throw Error("Native build changed.");
        const args = grokStdioArguments(model, conversation && conversation !== "owner" ? 3 : 1, path);
        if (installed) args.unshift("--tools", conversation === "coding" ? "Edit" : "");
        check();
        // An authority check can itself withdraw the session.
        signal.throwIfAborted();
        if (stopping) throw Error("Native startup cancelled.");
        child = spawnGrokClient(helper, staged, args, { cwd: workspace, env });
        child.once("error", disconnected);
        child.once("exit", disconnected);
        return { input: child.stdin, output: child.stdout, ...(conversation === "collaboration" && { child }) };
      } finally {
        opening = undefined;
        ready.resolve();
      }
    },
    stop() {
      // The shared promise also cancels a pending start at its next check.
      stopping ??= (async () => {
        await opening;
        if (child) await stopManagedGrokChild(child);
        child = undefined;
        if (scratch) {
          if (!scratch.current()) throw Error("Native launch directory changed.");
          await rm(scratch.path, { recursive: true, maxRetries: 5, retryDelay: 100 });
          scratch = undefined;
        }
      })().finally(() => {
        stopping = undefined;
      });
      return stopping;
    },
  };
}
