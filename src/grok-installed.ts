// Installed unified Grok Build. No credential is copied to the staged client.
// Only the native CLI owns refresh, login and its dedicated profile.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { grokExecutable, grokSessionId } from "./agents/grok-presence.ts";
import { grokNativePrincipal } from "./agents/grok-quota.ts";
import type { IncludedOperation } from "./billing.ts";
import { GROK_BUILD, grokLaunchExecutable } from "./grok-managed.ts";
import { installedDestination, installedGrokSelection, type InstalledGrokSelection } from "./grok-native-policy.ts";
import { directoryPin, processPipes } from "./grok-native-process.ts";
import { grokPipeSession, type GrokSessionOptions, type NativeAccount } from "./grok-native-session.ts";
import { grokFileIdentity } from "./grok-process.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import type { NativeIdentity } from "./native-session.ts";

// Pin the exact previously signed unified artifact, independent of future
// upgrades to the AppContainer launcher. Never search PATH for a substitute.
const size = 293966992n;
const digest = "7e3a8ac96523761f5ff05165f5dd274b6840a21a1822f165cd8725e20842ab91";
const model = "grok-4.7";
export async function discoverInstalledGrok(candidate = grokLaunchExecutable()) {
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    !/^[a-z]:\\/i.test(candidate) ||
    basename(candidate).toLowerCase() !== "grok.exe" ||
    GROK_BUILD.version !== "2.0.15" ||
    GROK_BUILD.sha256 !== digest
  )
    return;
  try {
    const executable = grokExecutable(candidate);
    if (executable.toLowerCase() !== candidate.toLowerCase()) return;
    const file = grokFileIdentity(executable, size);
    if (!file) return;
    const parent = directoryPin(dirname(executable));
    function current() {
      return parent.current() && grokFileIdentity(executable, size) === file && realpathSync.native(executable) === executable;
    }
    if ((await fileSha256(executable)) !== digest || !current()) return;
    return Object.freeze({ executable, file, current, build: digest });
  } catch {
    return;
  }
}

// The initial profile does not support custom model destinations, plugins
// or configuration layered over the reviewed launch. Do not read their contents.
export function plainGrokProfile(profile: string, workspace: string) {
  const paths = ["config.toml", "managed_config.toml", "hooks", "plugins"].map((name) => join(profile, name));
  paths.push(join(workspace, ".grok"));
  return paths.every((path) => {
    try {
      lstatSync(path);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  });
}

// A single prequalified native login. No fallback to a different account,
// API key, quota reader's preferred login, or the engine's own Grok home.
// The billing tenant comes from independent qualification of this exact
// login generation. Neither a JWT claim nor a successful ACP open grants it.
export function installedAccount(selection: InstalledGrokSelection, identity: NativeIdentity, current: () => boolean, readLogin: () => unknown): NativeAccount {
  let operation: IncludedOperation | undefined;
  let remoteId: string | undefined;
  let expiry = 0;
  return {
    read(key) {
      if (
        key.provider !== "grok" ||
        selection.expires <= Date.now() ||
        identity.signIn !== selection.signIn ||
        identity.account !== selection.account ||
        identity.tenant !== selection.tenant ||
        identity.workspace !== selection.workspace ||
        !current()
      )
        return;
      if (operation !== key) {
        const login = grokNativePrincipal(readLogin(), selection.tenant);
        if (!login || login.account !== selection.account || !current()) return;
        expiry = Math.min(selection.expires, login.expires);
        operation = key;
        remoteId = undefined;
      }
      if (expiry <= Date.now()) return;
      return { ...identity, authentication: "native", alternateCredentials: false, expires: expiry, at: Date.now() };
    },
    authenticated(key, id) {
      if (key !== operation || expiry <= Date.now() || !current() || !grokSessionId.test(id)) return false;
      remoteId ??= id;
      return id === remoteId;
    },
  };
}

type Options = Omit<GrokSessionOptions, "identity" | "funding">;
export async function installedGrokLauncher(options: Options, executable: string) {
  const selection = installedGrokSelection();
  if (!selection) return;
  const build = await discoverInstalledGrok(executable);
  if (!build || build.file !== selection.file || installedGrokSelection() !== selection) return;
  const { home, workspace, account, tenant, signIn } = selection;
  const profile = join(home, ".grok");
  const login = join(profile, "auth.json");
  const pins = [home, profile, workspace].map(directoryPin);
  const identity = Object.freeze({
    workspace,
    account,
    tenant,
    signIn,
    model,
    build: build.build,
    installationIdentity: JSON.stringify([build.file, ...pins.map((p) => p.id)]),
    configuration: "Windows x64 · private ACP · dedicated native login · owner text only",
    destination: installedDestination,
  });
  const current = () => {
    return (
      installedGrokSelection() === selection &&
      build.current() &&
      pins.every((p) => p.current()) &&
      plainGrokProfile(profile, workspace) &&
      grokFileIdentity(login) === signIn &&
      realpathSync.native(login) === login
    );
  };
  if (!current()) return;
  const accountSource = installedAccount(selection, identity, current, () => {
    if (!current()) return;
    const stat = lstatSync(login);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return;
    return JSON.parse(readFileSync(login, "utf8"));
  });
  const pipes = processPipes({ ...build, home, current, kind: "installed" }, workspace, model);
  return grokPipeSession({ ...options, identity, funding: "provider" }, accountSource, {
    ...pipes,
    installation: build.executable,
    harness: "Unified Grok Build",
    disclosure:
      "This Grok Build installation runs as your Windows user. It can read files outside the workspace without asking, including credentials and Connector data. Hooks and helpers can write files. Owner messages go to the signed-in Grok account. This grants one session only.",
  }).launcher;
}
