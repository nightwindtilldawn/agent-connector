// Installed Antigravity CLI. Connector never reads, copies or changes its sign-in.
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, join } from "node:path";
import {
  ANTIGRAVITY_CLI,
  antigravityArguments,
  antigravityDialect,
  antigravityInput,
  antigravityMaxAge,
  antigravityProfile,
  antigravityProtocol,
  antigravityRelease,
  antigravityReleaseId,
  antigravitySubject,
  plainAntigravityProfile,
  profileFolders,
} from "./antigravity-cli-policy.ts";
import { config } from "./config.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import { ledgerPin, overlapping } from "./native-installation.ts";
import { conversationMaxAge, fingerprint, type NativePolicy, type NativeRelease } from "./native-policy.ts";
import type { Registry } from "./registry/registry.ts";
import { directoryPin, pinInstallation } from "./windows-installation.ts";

export const ANTIGRAVITY_BINARY = "agy.exe";

/**
 * What the client gets from this computer's environment. No API key, endpoint, project or proxy is
 * passed on, because several of them change who pays. The home folder separates settings, hooks and
 * history. It does not separate the sign-in, and it is not a sandbox.
 */
export function antigravityEnvironment(home: string, scratch: string, conversation?: NativeConversation): NodeJS.ProcessEnv {
  const system = process.env.SystemRoot!;
  const path = [join(system, "System32"), system, join(system, "System32", "WindowsPowerShell", "v1.0")];
  // Commands the owner approves need the owner's tools.
  if (conversation === "coding" || conversation === "team") path.push(...(process.env.PATH ?? "").split(delimiter).filter((dir) => /^[a-z]:\\/i.test(dir)));
  return {
    SystemRoot: system,
    WINDIR: system,
    SystemDrive: system.slice(0, 2),
    ComSpec: join(system, "System32", "cmd.exe"),
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
    PATH: [...new Set(path)].join(delimiter),
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: home.slice(0, 2),
    HOMEPATH: home.slice(2),
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TEMP: scratch,
    TMP: scratch,
  };
}

/** The private profile and the workspace are apart from each other and from the owner's own Antigravity folders. */
export function separateAntigravityFolders(home: string, workspace: string, own = homedir()) {
  const mine = profileFolders(own).root;
  return !overlapping(home, workspace) && home.toLowerCase() !== own.toLowerCase() && !overlapping(home, mine) && !overlapping(workspace, mine);
}

// The client keeps its sign-in in Windows Credential Manager, where Connector does not look. The
// record says so instead of claiming to have seen one.
const unobservedSignIn = fingerprint(["antigravity-cli", "windows-credential-manager", "not observed"]);

export async function measureAntigravity(raw: unknown, dataDir = config.dataDir, maxAge = conversationMaxAge) {
  const candidate = antigravityInput.parse(raw);
  if (candidate.expires <= Date.now() || candidate.expires - Date.now() >= maxAge) throw Error("The review would last longer than this session type allows.");
  const { home, workspace, installation, build } = candidate;
  if (process.platform !== "win32" || process.arch !== "x64" || basename(installation).toLowerCase() !== ANTIGRAVITY_BINARY)
    throw Error("Unqualified Antigravity executable.");
  const image = pinInstallation(() => installation);
  if ((await fileSha256(installation)) !== build || !image.current()) throw Error("Unqualified Antigravity executable.");
  const { root, cli } = profileFolders(home);
  const pins = [home, root, cli, workspace, dataDir].map(directoryPin);
  const ledger = ledgerPin(dataDir);
  const selection: NativeRelease = Object.freeze({
    ...candidate,
    signIn: unobservedSignIn,
    file: image.file,
    directories: fingerprint([ledger.id, ...pins.map((pin) => pin.id)]),
  });
  const valid = () => {
    try {
      return (
        selection.expires > Date.now() &&
        image.current() &&
        pins.every((pin) => pin.current()) &&
        ledger.current() &&
        separateAntigravityFolders(home, workspace) &&
        plainAntigravityProfile(home, workspace) &&
        realpathSync.native(workspace) === workspace
      );
    } catch {
      return false;
    }
  };
  if (!valid()) throw Error("The installed profile changed or contains unsupported settings.");
  return { selection, valid };
}

export const antigravityPolicy: NativePolicy = Object.freeze({
  name: "Antigravity CLI",
  ...ANTIGRAVITY_CLI,
  catalog: "antigravity-releases.json",
  catalogSchema: "antigravity-releases/1",
  protocol: antigravityProtocol,
  conversations: Object.freeze(["owner", "coding", "collaboration", "team"] as const),
  release: antigravityRelease,
  id: antigravityReleaseId,
  subject: antigravitySubject,
  profile: antigravityProfile,
  maxAge: antigravityMaxAge,
  measure: measureAntigravity,
});

import { acpReleases, type AcpClient, type AcpOptions } from "./installed-acp.ts";
import type { NativeConversation } from "./native-session.ts";
export const antigravityClient: AcpClient = {
  policy: antigravityPolicy,
  dialect: antigravityDialect,
  image: ANTIGRAVITY_BINARY,
  environment: antigravityEnvironment,
  arguments: antigravityArguments,
};
export function antigravityReleases(options: AcpOptions, registry: Registry) {
  return acpReleases(antigravityClient, options, registry);
}
