// Private, same-account ACP transport. There is deliberately no installed
// client selector. Only the checked-in offline peer can reach the launcher.
import { execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, rmdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { grokStdioArguments, prepareLoopbackJob } from "./grok-loopback.ts";
import { grokPipeSession, type GrokSessionOptions, type NativeAccount } from "./grok-native-session.ts";
import { grokFileIdentity, spawnGrokClient, stopManagedGrokChild } from "./grok-process.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import { directoryId } from "./messaging/project-consent.ts";
import type { NativeAdapter } from "./native-session.ts";

function directoryPin(path: string) {
  const id = directoryId(path);
  if (!id || realpathSync.native(path) !== path) throw Error("Unqualified native directory.");
  return { id, current: () => directoryId(path, false) === id && realpathSync.native(path) === path };
}

async function temporaryDirectory(prefix: string) {
  const path = await mkdtemp(join(realpathSync.native(tmpdir()), prefix));
  try {
    return { path, ...directoryPin(path) };
  } catch (error) {
    // An unqualified path is never a recursive deletion target.
    await rmdir(path);
    throw error;
  }
}

function privateEnvironment(home: string, scratch: string) {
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
}
function processPipes({ executable, home, build, current: installed }: Installation, workspace: string, model: string) {
  let child: ChildProcessWithoutNullStreams | undefined;
  let scratch: { path: string; current(): boolean } | undefined;
  return {
    async open({ signal, current, disconnected }: Parameters<NativeAdapter["connect"]>[0]) {
      function check() {
        signal.throwIfAborted();
        if (!installed() || !current() || (scratch && !scratch.current())) throw Error("Native launch authority changed.");
      }
      check();
      scratch = await temporaryDirectory("ac-native-job-");
      const { path } = scratch;
      check();
      const env = privateEnvironment(home, path);
      const helper = await prepareLoopbackJob(path, env);
      check();
      const staged = join(path, "client.exe");
      await copyFile(executable, staged, constants.COPYFILE_EXCL);
      if ((await fileSha256(staged)) !== build) throw Error("Native build changed.");
      check();
      child = spawnGrokClient(helper, staged, grokStdioArguments(model, 1, path), { cwd: workspace, env });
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

// Compile a disposable local peer. No configurable program, account path,
// workspace, model, URL or launcher registration can turn this into hosted use.
export async function prepareNativeGrokFixture() {
  if (process.platform !== "win32" || process.arch !== "x64") throw Error("Requires Windows x64.");
  const base = await temporaryDirectory("ac-native-check-");
  const root = base.path;
  const dispose = async () => {
    if (!base.current()) throw Error("Fixture directory changed.");
    await rm(root, { recursive: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    const home = join(root, "home"),
      workspace = join(root, "workspace");
    const grok = join(home, ".grok");
    await mkdir(grok, { recursive: true });
    await mkdir(workspace);
    const login = join(grok, "synthetic-login");
    await writeFile(login, "fixture-" + randomUUID().replaceAll("-", ""), { flag: "wx" });
    const executable = join(root, "fixture.exe");
    const compiler = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    const source = fileURLToPath(new URL("../test/fixtures/native-acp.cs", import.meta.url));
    await promisify(execFile)(compiler, ["/nologo", "/platform:x64", "/reference:System.Web.Extensions.dll", "/out:" + executable, source], {
      cwd: root,
      windowsHide: true,
      timeout: 10000,
      env: privateEnvironment(home, root),
    });
    const file = grokFileIdentity(executable),
      signIn = grokFileIdentity(login);
    if (!file || !signIn) throw Error("Unqualified Windows fixture.");
    const pins = [base, ...[workspace, home, grok].map(directoryPin)];
    const build = await fileSha256(executable);
    const identity = Object.freeze({
      account: "offline-example",
      tenant: "personal",
      signIn,
      workspace,
      build,
      model: "grok-4.7",
      configuration: "Windows x64 · native text v1 · fresh private pipes",
      installationIdentity: JSON.stringify([file, ...pins.map((p) => p.id)]),
      destination: "Windows ACP fixture",
    });
    function current() {
      return pins.every((p) => p.current()) && grokFileIdentity(executable) === file && grokFileIdentity(login) === signIn;
    }
    return {
      identity,
      executable,
      login,
      dispose,
      launcher(options: Omit<GrokSessionOptions, "identity">, account: NativeAccount) {
        return grokPipeSession(
          { ...options, identity },
          {
            read: (key) => (current() ? account.read(key) : undefined),
            authenticated: (key, id) => current() && account.authenticated(key, id),
            receipt: account.receipt?.bind(account),
          },
          {
            installation: executable,
            harness: "Windows native ACP fixture",
            disclosure: "Runs a local test program as your Windows user with a disposable profile and folder. No hosted calls.",
            ...processPipes({ executable, home, build, current }, workspace, identity.model),
          },
        );
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
