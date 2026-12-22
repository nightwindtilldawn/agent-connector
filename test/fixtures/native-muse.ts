import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { fileSha256 } from "../../src/knowledge/qualified-builds.ts";
import { museData, museEnvironment, museProcessPipes } from "../../src/muse-native-process.ts";
import { museFixtureDestination, musePipeSession, type MuseAccount, type MuseSessionOptions } from "../../src/muse-native-session.ts";
import { directoryPin, installationFileIdentity, temporaryDirectory } from "../../src/windows-installation.ts";

// Compile a disposable local stand-in for an MSP host. No configurable program, account
// path, workspace, model, URL or launcher registration can turn this into hosted use.
export async function prepareNativeMuseFixture() {
  if (process.platform !== "win32" || process.arch !== "x64") throw Error("Requires Windows x64.");
  const base = await temporaryDirectory("ac-muse-check-");
  const root = base.path;
  const dispose = async () => {
    if (!base.current()) throw Error("Fixture directory changed.");
    await rm(root, { recursive: true, maxRetries: 5, retryDelay: 100 });
  };
  try {
    const home = join(root, "home"),
      workspace = join(root, "workspace");
    const data = museData(home);
    await mkdir(data, { recursive: true });
    await mkdir(workspace);
    const login = join(data, "synthetic-login");
    await writeFile(login, "fixture-" + randomUUID().replaceAll("-", ""), { flag: "wx" });
    const executable = join(root, "fixture.exe");
    const compiler = join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
    const source = fileURLToPath(new URL("./native-msp.cs", import.meta.url));
    await promisify(execFile)(compiler, ["/nologo", "/platform:x64", "/reference:System.Web.Extensions.dll", "/out:" + executable, source], {
      cwd: root,
      windowsHide: true,
      timeout: 10000,
      env: museEnvironment(home, root),
    });
    const file = installationFileIdentity(executable),
      signIn = installationFileIdentity(login);
    if (!file || !signIn) throw Error("Unqualified Windows fixture.");
    const pins = [base, ...[workspace, home, data].map(directoryPin)];
    const build = await fileSha256(executable);
    const identity = Object.freeze({
      account: "offline-example",
      tenant: "personal",
      signIn,
      workspace,
      build,
      model: "muse-test-1",
      configuration: "Windows x64 · MSP text v1 · fresh private pipes",
      installationIdentity: JSON.stringify([file, ...pins.map((p) => p.id)]),
      destination: museFixtureDestination,
    });
    function current() {
      return pins.every((p) => p.current()) && installationFileIdentity(executable) === file && installationFileIdentity(login) === signIn;
    }
    return {
      root,
      home,
      data,
      identity,
      executable,
      login,
      current,
      dispose,
      /** What the stand-in does at startup: "silent", "exit", "other-home", "garbage", "other-account" or "signed-out". */
      mode: (value: string) => writeFile(login + ".mode", value),
      launcher(options: Omit<MuseSessionOptions, "identity">, account: MuseAccount, startTimeoutMs?: number) {
        return musePipeSession(
          { ...options, identity },
          {
            read: (key) => (current() ? account.read(key) : undefined),
            authenticated: (key, id) => current() && account.authenticated(key, id),
          },
          {
            installation: executable,
            harness: "Windows native MSP fixture",
            disclosure: "Runs a local test program as your Windows user with a disposable profile and folder. No hosted calls.",
            startTimeoutMs,
            ...museProcessPipes({ executable, home, build, current, kind: "windows-fixture" }, workspace),
          },
        );
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
