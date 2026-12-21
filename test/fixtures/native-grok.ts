import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { grokPipeSession, type GrokSessionOptions, type NativeAccount } from "../../src/grok-native-session.ts";
import { grokFileIdentity } from "../../src/grok-process.ts";
import { fileSha256 } from "../../src/knowledge/qualified-builds.ts";
import { directoryPin, privateEnvironment, temporaryDirectory, processPipes } from "../../src/grok-native-process.ts";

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
    const source = fileURLToPath(new URL("./native-acp.cs", import.meta.url));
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
            ...processPipes({ executable, home, build, current, kind: "windows-fixture" }, workspace, identity.model),
          },
        );
      },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
