// Installed unified Grok Build. No credential is copied to the staged client.
// Only the native CLI owns refresh, login and its dedicated profile.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import { pinInstallation } from "./windows-installation.ts";
import { grokExecutable, grokSessionId } from "./agents/grok-presence.ts";
import { grokNativePrincipal } from "./agents/grok-quota.ts";
import type { IncludedOperation } from "./billing.ts";
import { config } from "./config.ts";
import { within } from "./messaging/projects.ts";
import { conflictsWithStandalone } from "./agents/native-locations.ts";
import {
  fingerprint,
  releaseInput,
  releaseProfile,
  releaseQualified,
  reviewMaxAge,
  trialConfig,
  trialMaxAge,
  type InstalledGrokSelection,
} from "./grok-native-policy.ts";
import { directoryPin, processPipes } from "./grok-native-process.ts";
import { grokPipeSession, type GrokSessionOptions, type GrokConversation, type NativeAccount } from "./grok-native-session.ts";
import { grokFileIdentity } from "./grok-process.ts";
import { fileSha256 } from "./knowledge/qualified-builds.ts";
import type { NativeIdentity } from "./native-session.ts";

// Only a catalog path selects an executable. PATH can veto an ambiguous
// selection but can never supply a candidate or a fallback.
export async function discoverInstalledGrok(candidate: string, digest?: string) {
  if (
    process.platform !== "win32" ||
    process.arch !== "x64" ||
    !/^[a-z]:\\/i.test(candidate) ||
    basename(candidate).toLowerCase() !== "grok.exe" ||
    !digest ||
    !/^[0-9a-f]{64}$/.test(digest)
  )
    return;
  try {
    const executable = grokExecutable(candidate);
    if (executable.toLowerCase() !== candidate.toLowerCase()) return;
    const { file, current: pinned } = pinInstallation(() => grokExecutable(candidate));
    const current = () => pinned() && !conflictsWithStandalone(executable, file);
    if ((await fileSha256(executable)) !== digest || !current()) return;
    return Object.freeze({ executable, file, current, build: digest });
  } catch {
    return;
  }
}

// The ordinary CLI transcript scanner is a different route. It must never
// ingest desktop-only messages from the dedicated login or workspace.
export function separateGrokFolders(profile: string, workspace: string, monitored = config.grokHome) {
  const overlaps = (a: string, b: string) => within(a.toLowerCase(), b.toLowerCase()) || within(b.toLowerCase(), a.toLowerCase());
  if (overlaps(profile, workspace)) return false;
  for (const path of [monitored, join(monitored, "sessions"), join(profile, "sessions")]) {
    try {
      const real = realpathSync.native(path);
      if (path === join(profile, "sessions")) {
        if (real !== path) return false;
      } else if (overlaps(profile, real) || overlaps(workspace, real)) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || (path !== join(profile, "sessions") && (overlaps(profile, path) || overlaps(workspace, path))))
        return false;
    }
  }
  return true;
}

// The initial profile does not support custom model destinations, plugins
// or configuration layered over the reviewed launch. The dedicated test
// profile must contain exactly the reviewed settings. Never edit it.
export function plainGrokProfile(profile: string, workspace: string) {
  const file = join(profile, "config.toml");
  try {
    const stat = lstatSync(file);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      realpathSync.native(file) !== file ||
      stat.size !== trialConfig.length ||
      !readFileSync(file).equals(Buffer.from(trialConfig))
    )
      return false;
  } catch {
    return false;
  }
  const paths = ["requirements.toml", "managed_config.toml", "hooks", "plugins"].map((name) => join(profile, name));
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
export function installedAccount(
  selection: Pick<InstalledGrokSelection, "account" | "tenant" | "workspace" | "signIn" | "expires">,
  identity: NativeIdentity,
  current: () => boolean,
  readLogin: () => unknown,
): NativeAccount {
  let operation: IncludedOperation | undefined;
  let remoteId: string | undefined;
  let expiry = 0;
  let route: "cursor" | "xai" | undefined;
  function principal() {
    const login = grokNativePrincipal(readLogin(), selection.tenant);
    return login?.account === selection.account ? login : undefined;
  }
  return {
    ready() {
      try {
        return selection.expires > Date.now() && current() && !!principal() && current();
      } catch {
        return false;
      }
    },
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
        const login = principal();
        if (!login || !current()) return;
        expiry = Math.min(selection.expires, login.expires);
        route = login.route;
        operation = key;
        remoteId = undefined;
      }
      if (expiry <= Date.now()) return;
      return { ...identity, authentication: "native", alternateCredentials: false, expires: expiry, at: Date.now() };
    },
    route: (key) => (key === operation && expiry > Date.now() && current() ? route : undefined),
    authenticated(key, id) {
      if (key !== operation || expiry <= Date.now() || !current() || !grokSessionId.test(id)) return false;
      remoteId ??= id;
      return id === remoteId;
    },
  };
}

// Measure an independently identified build. Never read credential contents,
// launch anything or create Registry evidence while computing the binding.
export async function measureGrokRelease(raw: unknown, dataDir = config.dataDir, maxAge = trialMaxAge) {
  const candidate = releaseInput.parse(raw);
  if (candidate.expires - Date.now() >= maxAge) throw Error("The review would last longer than this session type allows.");
  const { home, workspace, installation } = candidate;
  const profile = join(home, ".grok");
  const login = join(profile, "auth.json");
  const build = await discoverInstalledGrok(installation, candidate.build);
  if (!build || build.executable !== installation || candidate.expires <= Date.now()) throw Error("Unqualified Grok executable or expired release.");
  const pins = [home, profile, workspace, dataDir].map(directoryPin);
  const ledger = join(dataDir, "ledger.db");
  // Database writes change mtime. Pin the actual NTFS file and generation
  // so a copy or replacement cannot replay a report into an empty ledger.
  function ledgerId() {
    const s = lstatSync(ledger, { bigint: true });
    if (!s.isFile() || !s.ino || s.nlink !== 1n || s.birthtimeNs <= 0n || realpathSync.native(ledger) !== ledger)
      throw Error("An initialized local ledger is required.");
    return fingerprint([String(s.dev), String(s.ino), String(s.birthtimeNs)]);
  }
  const boundLedger = ledgerId();
  if (!separateGrokFolders(profile, workspace)) throw Error("A separate Grok home and workspace are required.");
  const signIn = grokFileIdentity(login);
  if (!signIn) throw Error("A dedicated login is required.");
  const selection = Object.freeze({ ...candidate, signIn, file: build.file, directories: fingerprint([boundLedger, ...pins.map((p) => p.id)]) });
  const valid = () => {
    try {
      return (
        selection.expires > Date.now() &&
        build.current() &&
        pins.every((p) => p.current()) &&
        ledgerId() === boundLedger &&
        separateGrokFolders(profile, workspace) &&
        plainGrokProfile(profile, workspace) &&
        grokFileIdentity(login) === signIn &&
        realpathSync.native(login) === login
      );
    } catch {
      return false;
    }
  };
  if (!valid()) throw Error("The installed profile changed or contains unsupported settings.");
  return { selection, valid };
}

type Options = Omit<GrokSessionOptions, "identity" | "funding">;
// The shipping selector permits only the trial. A separately enabled
// conversation must qualify again under its own Registry subject.
export async function installedGrokLauncher(options: Options, selection: InstalledGrokSelection, selected: () => boolean, followup?: GrokConversation) {
  const conversation = followup && Object.freeze({ ...followup });
  const mode = conversation?.mode;
  if (conversation && (conversation.dataDir !== config.dataDir || !mode || !releaseQualified(options.registry, selection, mode)))
    throw Error("Conversation not qualified.");
  if (!selected()) throw Error("Select a qualified release first.");
  const { file, signIn, directories, ...candidate } = selection;
  const measured = await measureGrokRelease(candidate, undefined, reviewMaxAge(mode));
  if (measured.selection.file !== file || measured.selection.signIn !== signIn || measured.selection.directories !== directories || !selected())
    throw Error("Installation or sign-in changed. Requalify this release.");
  const { home, workspace, installation, model, build } = selection;
  const { identity, base } = releaseProfile(selection, mode);
  const current = () => selected() && measured.valid() && (!mode || releaseQualified(options.registry, selection, mode));
  const login = join(home, ".grok", "auth.json");
  const accountSource = installedAccount(selection, identity, current, () => {
    if (!current()) return;
    const stat = lstatSync(login);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) return;
    return JSON.parse(readFileSync(login, "utf8"));
  });
  const pipes = processPipes({ executable: installation, build, home, current, kind: "installed", release: selection, conversation: mode }, workspace, model);
  const { launcher } = grokPipeSession({ ...options, identity, funding: "provider" }, accountSource, {
    ...pipes,
    conversation,
    release: selection,
    installation,
    harness: base.harness,
    disclosure: base.disclosure,
  });
  return { launcher, valid: measured.valid };
}
