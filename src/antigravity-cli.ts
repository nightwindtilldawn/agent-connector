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
import type { AgentAccess } from "./messaging/access.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import { acpSession } from "./messaging/integrations/acp-session.ts";
import { ledgerPin, overlapping } from "./native-installation.ts";
import { conversationMaxAge, fingerprint, qualified, type NativePolicy, type NativeRelease } from "./native-policy.ts";
import { stagedPipes } from "./native-process.ts";
import { nativeReleases } from "./native-releases.ts";
import { nativeSessionLauncher, type NativeAdapter, type NativeConversation, type NativeOptions } from "./native-session.ts";
import type { Registry } from "./registry/registry.ts";
import type { Requests } from "./requests.ts";
import { LaunchSlot } from "./session-launcher.ts";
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
  if (conversation === "coding") path.push(...(process.env.PATH ?? "").split(delimiter).filter((dir) => /^[a-z]:\\/i.test(dir)));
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
  conversations: Object.freeze(["owner", "coding", "collaboration"] as const),
  release: antigravityRelease,
  id: antigravityReleaseId,
  subject: antigravitySubject,
  profile: antigravityProfile,
  maxAge: antigravityMaxAge,
  measure: measureAntigravity,
});

type Options = Pick<NativeOptions, "db" | "registry" | "integrations" | "slot" | "changed"> & { access: AgentAccess; requests: Requests; dataDir: string };

async function installedAntigravity(options: Options, release: NativeRelease, selected: () => boolean, conversation: NativeConversation) {
  const { access, db, registry, integrations, slot, changed, requests, dataDir } = options;
  const reviewed = () => qualified(antigravityPolicy, registry, release, conversation);
  if (dataDir !== config.dataDir || !selected() || !reviewed()) throw Error("Conversation not qualified.");
  const { file, signIn, directories, ...candidate } = release;
  const measured = await measureAntigravity(candidate);
  if (measured.selection.file !== file || measured.selection.signIn !== signIn || measured.selection.directories !== directories || !selected())
    throw Error("Installation changed. Requalify this release.");
  const { identity, base } = antigravityProfile(release, conversation);
  const { home, workspace, installation, build, model } = release;
  const current = () => selected() && measured.valid() && reviewed();
  const pipes = stagedPipes({
    executable: installation,
    build,
    workspace,
    image: ANTIGRAVITY_BINARY,
    check() {
      if (!current()) throw Error("Native launch authority changed.");
    },
    environment: (scratch) => antigravityEnvironment(home, scratch, conversation),
    arguments: antigravityArguments,
  });
  const adapter: NativeAdapter = {
    transport: "installed",
    queues: true,
    ready: current,
    // The launch passes no API key and the profile names no other provider, so only the signed-in
    // account is left. Which account that is stays the owner's statement.
    read: (key) =>
      key.provider === ANTIGRAVITY_CLI.provider && current()
        ? { ...identity, authentication: "native", alternateCredentials: false, expires: release.expires, at: Date.now() }
        : undefined,
    stop: pipes.stop,
    async connect(context) {
      const { signal, current: admitted, disconnected } = context;
      const { input, output, child } = await pipes.open(context);
      if (signal.aborted || !admitted()) throw Error("Native startup cancelled.");
      let session: string | undefined;
      const { integration } = await acpSession(antigravityDialect, {
        input,
        output,
        workspace,
        model,
        conversation,
        db,
        access,
        signal,
        windowMs: context.promptWindowMs,
        // The client can update itself. A replaced copy was never reviewed.
        current(nativeId) {
          if (nativeId !== undefined) session ??= nativeId;
          return (nativeId === undefined || nativeId === session) && pipes.unchanged() && admitted();
        },
        disconnected,
        changed,
        ...(conversation !== "owner" && { requests }),
        ...(conversation === "collaboration" && { relay: { child, dataDir } }),
      });
      return integration;
    },
  };
  const { launcher } = nativeSessionLauncher({
    db,
    registry,
    integrations,
    slot,
    changed,
    identity,
    conversation,
    adapter,
    funding: "provider",
    integration: ANTIGRAVITY_CLI.integration,
    provider: ANTIGRAVITY_CLI.provider,
    descriptor: base,
  });
  return { launcher, valid: measured.valid };
}

/** The reviewed Antigravity installations this engine can open. An unreviewed one is never listed as ready. */
export function antigravityReleases(options: Omit<Options, "slot">, registry: Registry) {
  const slot = new LaunchSlot();
  return nativeReleases(
    options.db,
    registry,
    options.dataDir,
    (release, current, mode) => {
      if (!mode) throw Error("Choose a session type.");
      return installedAntigravity({ ...options, slot }, release, current, mode);
    },
    undefined,
    antigravityPolicy,
  );
}
