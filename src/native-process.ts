// One owned client process for one launch: a private launch folder, a copy of the measured image
// and a kill-on-close job. Provider modules supply the arguments, the environment and the checks.
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { constants, mkdirSync, readdirSync } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { prepareLoopbackJob } from "./grok-loopback.ts";
import { spawnGrokClient, stopManagedGrokChild } from "./grok-process.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import { overlapping } from "./native-installation.ts";
import type { NativeAdapter } from "./native-session.ts";
import { directoryPin, installationFileIdentity, temporaryDirectory } from "./windows-installation.ts";

export interface StagedClient {
  executable: string;
  build: string;
  /** The staged copy's file name. */
  image: string;
  /** A read-only client query runs in its own scratch folder, outside any project. */
  workspace: string | null;
  privateWorkspace?: boolean;
  /** Throws when this launch may not continue. Called before every step. */
  check(): void;
  environment(scratch: string): NodeJS.ProcessEnv;
  arguments(scratch: string): string[];
}

export type ProcessEnd = "process-error" | "process-exit-zero" | "process-exit-nonzero" | "process-signal";

export function stagedPipes(client: StagedClient) {
  let child: ChildProcessWithoutNullStreams | undefined;
  let scratch: { path: string; current(): boolean } | undefined;
  let copy: { path: string; file: string } | undefined;
  let opening: Promise<void> | undefined;
  let stopping: Promise<void> | undefined;
  let clean = () => true;
  return {
    /** Whether the running copy is still the file that was checked. */
    unchanged: () => !!copy && clean() && installationFileIdentity(copy.path) === copy.file,
    async open({ signal, current, disconnected }: Pick<Parameters<NativeAdapter["connect"]>[0], "signal" | "current" | "disconnected">) {
      // Claim the pipes before creating anything. Keep partial launches owned
      // until Stop confirms cleanup, even when the original open rejected.
      if (opening || stopping || child || scratch) throw Error("Native launch already started.");
      const ready = Promise.withResolvers<void>();
      opening = ready.promise;
      function check() {
        if (stopping) throw Error("Native startup cancelled.");
        signal.throwIfAborted();
        client.check();
        if (!current() || (scratch && !scratch.current())) throw Error("Native launch authority changed.");
      }
      try {
        check();
        scratch = await temporaryDirectory("ac-native-job-", signal);
        const { path } = scratch;
        check();
        const env = client.environment(path);
        const helper = await prepareLoopbackJob(path, env);
        check();
        const staged = join(path, client.image);
        await copyFile(client.executable, staged, constants.COPYFILE_EXCL);
        const file = installationFileIdentity(staged);
        if (!file || (await fileSha256(staged)) !== client.build) throw Error("Native build changed.");
        copy = { path: staged, file };
        const cwd = client.privateWorkspace ? join(path, "workspace") : (client.workspace ?? path);
        if (client.privateWorkspace) {
          if (!client.workspace || overlapping(client.workspace, cwd)) throw Error("A private workspace must be outside the project.");
          mkdirSync(cwd);
          const pin = directoryPin(cwd);
          clean = () => {
            try {
              return !!scratch?.current() && pin.current() && readdirSync(cwd).length === 0;
            } catch {
              return false;
            }
          };
        }
        const args = client.arguments(path);
        check();
        // An authority check can itself withdraw the session.
        signal.throwIfAborted();
        if (stopping) throw Error("Native startup cancelled.");
        if (!clean()) throw Error("Private workspace changed.");
        child = spawnGrokClient(helper, staged, args, { cwd, env });
        // A disconnect can synchronously abort the session. Capture only a category before that happens.
        let end: ProcessEnd | undefined;
        child.once("error", () => {
          end ??= "process-error";
          disconnected();
        });
        child.once("exit", (code) => {
          end ??= code === null ? "process-signal" : code === 0 ? "process-exit-zero" : "process-exit-nonzero";
          disconnected();
        });
        return { input: child.stdin, output: child.stdout, child, cwd, processEnd: () => end };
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
