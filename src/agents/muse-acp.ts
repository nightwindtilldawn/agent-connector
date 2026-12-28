import { existsSync, mkdirSync, realpathSync, readdirSync, lstatSync } from "node:fs";
import { basename, join } from "node:path";
import { acpInput, acpRelease, scope } from "../acp-profile.ts";
import { config } from "../config.ts";
import { fileSha256 } from "../knowledge/qualified-builds.ts";
import { conversationMaxAge, fingerprint, type NativePolicy, type NativeRelease } from "../native-policy.ts";
import { ledgerPin, overlapping } from "../native-installation.ts";
import { nativeDescriptor, type NativeConversation } from "../native-session.ts";
import { directoryPin, pinInstallation } from "../windows-installation.ts";
import type { AcpClient } from "../installed-acp.ts";
import { museBrowserAccount } from "../messaging/integrations/muse.ts";
import { stagedPipes } from "../native-process.ts";
import { museEnvironment } from "./muse-environment.ts";
import { setupRoot } from "./setup-downloads.ts";

// The installed ACP and account hosts use XDG_CONFIG_HOME/muse. The older
// scripted MSP fixture has a separate .muse assumption.
const museData = (home: string) => join(home, "muse");
const protocol = "muse-acp/4";
export const museAccountTag = (label: string) => fingerprint([protocol, "accountLogin", label]).slice(0, 32);
export async function checkedMuseAccount(executable: string, build: string, home: string, signal: AbortSignal, check: () => void) {
  const job = stagedPipes({
    executable,
    build,
    image,
    workspace: null,
    check,
    environment: (scratch) => museEnvironment(home, scratch),
    arguments: () => ["serve"],
  });
  try {
    const { input, output } = await job.open({ signal, current: () => !signal.aborted, disconnected() {} });
    const label = await museBrowserAccount(input, output, museData(home), signal);
    check();
    signal.throwIfAborted();
    if (!job.unchanged()) throw Error();
    return label ? museAccountTag(label) : undefined;
  } finally {
    await job.stop();
  }
}
// promptUnmatched alone lets Muse write workspace files without asking.
// These are host restrictions, fixed before any session (including discovery).
const args = () => ["acp", "--no-session-log", "--contributor-mode", "off", "--disable-write", "--disable-shell"];
// Muse starts session MCP only for a trusted cwd. Never opt the owner's project into that trust.
const privatePeerArguments = () => [...args(), "--trust-workspace"];
const provider = "muse",
  integration = "muse-acp",
  image = "muse.exe",
  name = "Muse Code";
const subject = (r: NativeRelease) => {
  const { expires, ...binding } = acpRelease.parse(r);
  return fingerprint([protocol, args(), privatePeerArguments(), binding]);
};
function profile(r: NativeRelease, mode: NativeConversation = "owner") {
  if (mode === "coding" || !Object.hasOwn(scope, mode)) throw Error("Unsupported session type.");
  const { account, tenant, signIn, workspace, model, build, installation, version } = r;
  const identity = Object.freeze({
    account,
    tenant,
    signIn,
    workspace,
    model,
    build,
    installationIdentity: subject(r),
    configuration: protocol + " · private profile/" + mode,
    destination: "Muse Code account",
  });
  const base = Object.freeze({
    id: integration + "-" + mode,
    provider: name,
    executionEnvironment: "Trusted Local",
    installation,
    installationIdentity: identity.installationIdentity,
    configuration: identity.configuration,
    build,
    harness: "Muse Code ACP",
    harnessVersion: version,
    destination: identity.destination,
    disclosure:
      "Muse runs as your Windows user. Connector checks the browser account label before each prompt. It cannot verify plan coverage or detect changes during a turn. A turn can incur charges and retries. Contributor Mode is requested off. " +
      "Workspace writes and shell commands are disabled. " +
      (mode === "owner"
        ? scope[mode]
        : "Approved agents may start billable turns. Muse trusts a separate empty folder for Connector tools. The selected project identifies the session. Approve each Connector tool separately." +
          (mode === "team" ? " Team roles require a separate assignment." : "")),
  });
  return { identity, base, descriptor: nativeDescriptor(base, identity, provider, integration, "installed", true, mode) };
}
// Muse creates its bundled cache even while signed out. Keep custom extensions
// and redirected directories out of this profile.
function bundledOnly(dir: string, first: string, second: string) {
  for (const part of [first, second]) {
    if (!existsSync(dir)) return true;
    if (!lstatSync(dir).isDirectory() || realpathSync.native(dir) !== dir || readdirSync(dir).some((key) => key !== part)) return false;
    dir = join(dir, part);
  }
  return !existsSync(dir) || (lstatSync(dir).isDirectory() && realpathSync.native(dir) === dir);
}
export function plainMuse(home: string, workspace: string) {
  return (
    home === join(setupRoot("muse"), "home") &&
    !overlapping(home, workspace) &&
    ![
      "config.toml",
      "config.json",
      "settings.json",
      "hooks.json",
      "mcp.json",
      "mcp_servers.json",
      "mcp_servers",
      "hooks",
      "AGENTS.md",
      "MUSE.md",
      "rules",
      "permissions.json",
    ].some((file) => existsSync(join(museData(home), file))) &&
    bundledOnly(join(museData(home), "plugins"), "cache", "builtin") &&
    bundledOnly(join(museData(home), "skills"), "bundled", "built-in~unavailable") &&
    !["settings.json", "mcp.json", "mcp_servers.json", "rules", "skills", "hooks.json"].some((entry) => existsSync(join(home, ".muse", entry))) &&
    ![".agents", "AGENTS.md", "MUSE.md"].some((entry) => existsSync(join(home, entry))) &&
    !existsSync(join(workspace, ".muse"))
  );
}
export const musePolicy: NativePolicy = {
  name,
  provider,
  integration,
  catalog: "muse-acp-releases.json",
  catalogSchema: "muse-acp-releases/1",
  protocol,
  conversations: ["owner", "collaboration", "team"],
  release: acpRelease,
  id: (r) => fingerprint([protocol, acpRelease.parse(r)]),
  subject,
  profile,
  maxAge: () => conversationMaxAge,
  async measure(raw, dataDir = config.dataDir, maxAge) {
    const input = acpInput.parse(raw);
    const { installation, home, workspace, build, expires } = input;
    if (platformMismatch() || basename(installation).toLowerCase() !== image || expires - Date.now() >= maxAge) throw Error("Unsupported Muse installation.");
    const exe = pinInstallation(() => installation);
    if ((await fileSha256(installation)) !== build || !exe.current()) throw Error("Muse installation changed.");
    const pins = [home, museData(home), workspace, dataDir].map(directoryPin),
      ledger = ledgerPin(dataDir);
    const selection = Object.freeze({
      ...input,
      file: exe.file,
      signIn: fingerprint([protocol, "accountLogin", input.account]),
      directories: fingerprint([ledger.id, ...pins.map((pin) => pin.id)]),
    });
    const valid = () => {
      try {
        return (
          Date.now() < expires &&
          exe.current() &&
          ledger.current() &&
          pins.every((pin) => pin.current()) &&
          plainMuse(home, workspace) &&
          realpathSync.native(workspace) === workspace
        );
      } catch {
        return false;
      }
    };
    if (!valid()) throw Error("Muse profile changed.");
    return { selection, valid };
  },
};
function platformMismatch() {
  return process.platform !== "win32" || process.arch !== "x64";
}
export const museClient: AcpClient = {
  policy: musePolicy,
  image,
  account: checkedMuseAccount,
  environment: museEnvironment,
  arguments: args,
  privatePeerArguments,
  dialect: {
    agent: integration,
    name,
    askingMode: "promptUnmatched",
    readOnlyWorkspace: true,
    approveAtRelay: true,
    relay: { name, launchEnv: "AGENT_CONNECTOR_MUSE_LAUNCH", evidence: "owned-muse-process-and-relay" },
  },
};
export function initMuse(home: string, workspace: string) {
  mkdirSync(museData(home), { recursive: true });
  return { directories: [home, museData(home), workspace], plain: () => plainMuse(home, workspace) };
}
