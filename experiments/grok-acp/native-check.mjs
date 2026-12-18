// Windows-only, opt-in experiment. Never import the loopback launcher or start
// a Connector engine here. PR #199's Workbench path remains initialize-only.
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GROK_BUILD } from "../../src/grok-managed.ts";
import { prepareGrokJob, removeGrokProfile, spawnGrokClient, stopManagedGrokChild } from "../../src/grok-process.ts";
import { fileSha256 } from "../../src/knowledge/qualified-builds.ts";
import { checkLifecycle } from "../provider-qualification/acp-lifecycle.ts";

const builds = [
  GROK_BUILD,
  { version: "2.0.25", sha256: "a9dbc7d1083fac53dae9d4d9f3601b1622290fb2b86ef4468add647ac8bdf1d3" },
  { version: "2.0.26", sha256: "e38add1f11a1224ffcbf9122bd4a5dac0cc68101520a16dcdfbda4683750783d" },
  { version: "1.0.116", sha256: "e99f48bc783ee5e0e1f07bb8be2b2501b95f51a877d8b62f21669f4a05940310" },
];
const [, , source, mode = "local", ...extra] = process.argv;
if (process.platform !== "win32" || !source || !/^[a-z]:[\\/]/i.test(source) || extra.length || !["local", "default", "empty", "preserve"].includes(mode))
  throw Error("Expected an absolute Windows executable path and optional local, default, empty or preserve mode");

const parent = await realpath(tmpdir());
const root = await mkdtemp(join(parent, "ac-native-"));
const home = join(root, "home"),
  exe = join(root, "bin", "grok.exe");
const profile = randomUUID();
const model = "connector-offline";
let child, helper;
async function cleanup() {
  if (child) {
    await stopManagedGrokChild(child);
    await removeGrokProfile(helper, profile);
  }
  if ((await realpath(root)) !== root || dirname(root) !== parent) throw Error("Scratch path changed");
  await rm(root, { recursive: true, force: true, maxRetries: 5 });
}
try {
  await mkdir(join(root, "bin"));
  await copyFile(source, exe);
  const digest = await fileSha256(exe);
  const build = builds.find((b) => b.sha256 === digest);
  if (!build) throw Error("Unrecognized executable digest");
  console.log("Grok", build.version, mode);
  await mkdir(join(home, ".grok"), { recursive: true });
  helper = await prepareGrokJob(root);
  const env = {
    SystemRoot: process.env.SystemRoot,
    WINDIR: process.env.WINDIR,
    PATH: join(process.env.SystemRoot, "System32"),
    HOME: home,
    USERPROFILE: home,
    GROK_HOME: join(home, ".grok"),
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    XDG_DATA_HOME: home,
    TEMP: home,
    TMP: home,
    GROK_DISABLE_AUTOUPDATER: "1",
  };
  const args = ["--no-auto-update", "--max-turns", "1", "--permission-mode", "default", "--no-subagents", "--no-memory", "--disable-web-search"];
  if (mode !== "empty") {
    // No server exists in this experiment. No account key, even in the helper.
    const url = "http://127.0.0.1:1/v1";
    env.FIXTURE_KEY = "offline-fixture";
    env.GROK_MODELS_BASE_URL = env.GROK_XAI_API_BASE_URL = url;
    await writeFile(
      join(home, ".grok", "config.toml"),
      '[models]\ndefault="' +
        model +
        '"\nmax_retries=0\n[model.' +
        model +
        ']\nmodel="' +
        model +
        '"\nbase_url="' +
        url +
        '"\napi_backend="chat_completions"\nenv_key="FIXTURE_KEY"\n',
    );
    args.push("--model", model);
  }
  if (mode === "preserve") env.NODE_OPTIONS = "--preserve-symlinks --preserve-symlinks-main";
  args.push("agent", ...(mode === "default" ? ["stdio", "--leader-socket", join(home, "leader.sock")] : ["--no-leader", "stdio"]));
  child = spawnGrokClient(helper, exe, args, { cwd: root, env }, profile);
  child.on("error", () => child.stdout.destroy());
  child.stdin.on("error", () => child.stdout.destroy());
  await checkLifecycle(child.stdin, child.stdout, home, {
    refusal(error) {
      if (error.code === -32000 && error.message === "Authentication required") return "Authentication required";
      if (error.code === -32603 && typeof error.message === "string" && /EPERM: .*lstat '[A-Za-z]:\\'/.test(error.message)) return "Drive root metadata denied";
    },
    notice(method, params) {
      switch (method) {
        case "_x.ai/session/setup":
        case "_x.ai/sessions/changed":
          return true;
        case "_x.ai/mcp/servers_updated":
          return Array.isArray(params.mcpServers) && params.mcpServers.length === 0;
        case "_x.ai/mcp_initialized":
          return params.mcpToolCount === 0;
        case "_x.ai/session_notification":
          return params.update?.sessionUpdate === "hook_annotation";
        case "session/update":
          return params.update?.sessionUpdate === "available_commands_update";
        default:
          return false;
      }
    },
    opened: (result) =>
      mode !== "empty" &&
      result.models?.currentModelId === model &&
      result._meta?.currentWorkingDirectory === home &&
      result._meta?.["x.ai/sessionDetail"]?.cwd === home,
    closed: (result) => result._meta?.["x.ai/closeOutcome"] === "closed",
  });
} finally {
  await cleanup();
}
console.log("Two distinct native sessions opened and confirmed closed. Process and profile cleanup completed.");
