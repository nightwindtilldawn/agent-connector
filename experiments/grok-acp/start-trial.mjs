// Disposable Agent Connector desktop for the supervised Grok trial.
// Template: the copy in the trial folder carries the real account SID and machine name, and sits beside
// the build folder, the staged client, trial-environment.mjs and review-trial.mjs.
// Offline preparation only: starting it selects no release, trusts nothing and sends nothing.
//
//   node start-trial.mjs                 start the disposable desktop app
//   node start-trial.mjs qualify <args>  run src/native-qualification.ts <args> with the same environment
//                                        (prepare / record; the test engine must be stopped)
//   node start-trial.mjs check           run the checks and print the paths, start nothing
//   node start-trial.mjs login           the owner's private sign-in with the staged client, in the trial profile
//   node start-trial.mjs models          list the models the signed-in account offers. No model request is made
//   node start-trial.mjs review          the review helper: measures, asks for the five decisions, imports them
//
// It changes no permission, label or existing file. On any failed check it stops before writing.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { hostname } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { baseEnvironment, loginEnvironment } from "./trial-environment.mjs";

const ACCOUNT = "AC-Grok-Qual";
const SID = "REPLACE_WITH_THE_TRIAL_ACCOUNT_SID";
const MACHINE = "REPLACE_WITH_THE_MACHINE_NAME";
const PROFILE = "C:\\Users\\" + ACCOUNT;
const APP = join(import.meta.dirname, "app-d36e98e");
const PORTS = [47821, 47822];
const mode = process.argv[2] ?? "app";

function stop(reason) {
  console.error("Stopped: " + reason);
  process.exit(1);
}
const sys = (file, args) => execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", file), args, { encoding: "utf8", windowsHide: true });

// 1. Identity: full token SID, machine, profile root and a medium-integrity (non-elevated) token.
const who = sys("whoami.exe", ["/user", "/fo", "csv", "/nh"]).trim();
if (!who.endsWith('"' + SID + '"') || who.toLowerCase() !== ('"' + MACHINE + "\\" + ACCOUNT + '","' + SID + '"').toLowerCase())
  stop("this launcher runs only as " + MACHINE + "\\" + ACCOUNT + " with the recorded SID.");
if (hostname().toUpperCase() !== MACHINE) stop("unexpected machine.");
const groups = sys("whoami.exe", ["/groups", "/fo", "csv", "/nh"]);
if (!groups.includes("S-1-16-8192") || groups.includes("S-1-16-12288") || groups.includes("S-1-16-16384"))
  stop("the session must be an ordinary, non-elevated one (medium integrity).");
const local = process.env.LOCALAPPDATA ?? "";
if (process.env.USERPROFILE !== PROFILE || local !== PROFILE + "\\AppData\\Local" || realpathSync.native(PROFILE) !== PROFILE || realpathSync.native(local) !== local)
  stop("the profile root is not " + PROFILE + " or is redirected.");

// 2. Reviewed app present, and Electron startable without any label change.
const electron = join(APP, "node_modules", "electron", "dist", "electron.exe");
if (!existsSync(join(APP, "src", "main.ts")) || !existsSync(electron)) stop("the reviewed installation is missing.");
if (/Low Mandatory Level/i.test(sys("icacls.exe", [electron]))) stop("Electron carries a low-integrity label. Nothing was changed; report this instead of fixing it here.");

// The profile settings come from the reviewed app itself, so the two cannot differ.
const { trialConfig: RETRY } = await import(pathToFileURL(join(APP, "src", "grok-native-policy.ts")).href);
if (typeof RETRY !== "string" || !RETRY.startsWith("[models]\nmax_retries=0\n")) stop("the reviewed profile settings are missing.");

// 3. Run folders inside the test account's own profile. Real directories only, nothing redirected.
const RUN = join(local, "ACGrokTrial", "run-01");
if (existsSync(join(RUN, "CLOSED"))) stop("run-01 was closed by cleanup and must not be reused.");
const dirs = ["data", "homes\\claude", "homes\\codex", "homes\\grok-monitor", "homes\\dsh", "native-home\\.grok", "workspace"].map((d) => join(RUN, d));
for (const d of dirs) {
  mkdirSync(d, { recursive: true });
  if (!lstatSync(d).isDirectory() || lstatSync(d).isSymbolicLink() || realpathSync.native(d) !== d) stop("redirected or unexpected path: " + d);
}
// The dedicated profile holds exactly the reviewed settings. Written once, never overwritten.
const retry = join(RUN, "native-home", ".grok", "config.toml");
if (!existsSync(retry)) writeFileSync(retry, RETRY, { flag: "wx" });
// The build's own rule for the profile: the settings file is a plain single-link file at its real path with exactly
// the reviewed bytes, and no managed settings, hooks, plugins or workspace settings exist.
const { plainGrokProfile } = await import(pathToFileURL(join(APP, "src", "grok-installed.ts")).href);
const profileIntact = () => plainGrokProfile(join(RUN, "native-home", ".grok"), join(RUN, "workspace"));
if (!profileIntact()) stop("the trial profile does not hold exactly the reviewed settings, or holds unsupported ones.");

// 4. A minimal environment built from a fixed list. Nothing else is inherited: no API keys,
//    no automatic ACP startup variables, no ordinary CLI homes.
const base = baseEnvironment(process.env);
const env = { ...base };
Object.assign(env, {
  AGENT_CONNECTOR_DATA: join(RUN, "data"),
  AGENT_CONNECTOR_PORT: String(PORTS[0]),
  AGENT_CONNECTOR_RELAY_PORT: String(PORTS[1]),
  CLAUDE_CONFIG_DIR: join(RUN, "homes", "claude"),
  CODEX_HOME: join(RUN, "homes", "codex"),
  GROK_HOME: join(RUN, "homes", "grok-monitor"),
  DSH_HOME: join(RUN, "homes", "dsh"),
});

const free = (port) =>
  new Promise((resolve) => {
    const s = createServer().once("error", () => resolve(false)).once("listening", () => s.close(() => resolve(true)));
    s.listen(port, "127.0.0.1");
  });
const portsFree = (await Promise.all(PORTS.map(free))).every(Boolean);

// A qualify command's own output is the report, so `> draft.json` must receive nothing else.
const say = mode === "qualify" ? console.error : console.log;
say("Account:      " + who.replaceAll('"', ""));
say("App:          " + APP);
say("Data:         " + env.AGENT_CONNECTOR_DATA);
say("Native home:  " + join(RUN, "native-home") + "   (GROK_HOME for the private sign-in only: " + join(RUN, "native-home", ".grok") + ")");
say("Workspace:    " + join(RUN, "workspace"));
say("Ports:        " + PORTS.join(" / ") + (portsFree ? " (free)" : " (in use: the test engine is running)"));

if (mode === "check") process.exit(0);
if (mode === "qualify") {
  if (!portsFree) stop("stop the test engine before preparing or recording a review.");
  const child = spawn(process.execPath, [join(APP, "src", "native-qualification.ts"), ...process.argv.slice(3)], { cwd: process.cwd(), env, stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 1));
} else if (mode === "app") {
  if (!portsFree) stop("the trial ports are in use. The disposable desktop may already be running.");
  spawn(electron, [join(APP, "app", "main.mjs")], { cwd: APP, env, detached: true, stdio: "ignore" }).unref();
  console.log("The disposable desktop is starting. No release is selected and nothing is trusted.");
} else if (mode === "login" || mode === "models" || mode === "review") {
  if (!portsFree) stop("close the disposable desktop first.");
  // Only the staged, reviewed client is ever started here.
  const client = join(import.meta.dirname, "grok-2.0.15", "grok.exe");
  const { GROK_BUILD } = await import(pathToFileURL(join(APP, "src", "grok-managed.ts")).href);
  if (createHash("sha256").update(readFileSync(client)).digest("hex") !== GROK_BUILD.sha256) stop("the staged client is not the reviewed build.");
  const home = join(RUN, "native-home");
  if (mode === "review") {
    // The helper takes answers from a person at this window only. The rehearsal switch is never passed on.
    if (!process.stdin.isTTY || !process.stdout.isTTY) stop("the review needs a person at this window. Piped or redirected input is refused.");
    Object.assign(env, { AC_TRIAL_APP: APP, AC_TRIAL_RUN: RUN, AC_TRIAL_CLIENT: client, AC_TRIAL_BUILD: GROK_BUILD.sha256, AC_TRIAL_VERSION: "2.0.15" });
    const child = spawn(process.execPath, [join(import.meta.dirname, "review-trial.mjs")], { cwd: PROFILE, env, stdio: "inherit" });
    child.on("exit", (code) => process.exit(code ?? 1));
  } else {
    let clientEnv;
    let scratch;
    if (mode === "login") {
      // The browser has to open, so the client keeps the account's real profile folders. Everything else comes from the
      // same fixed list as the desktop: no API key, endpoint, proxy or other variable of the calling window is passed on.
      clientEnv = loginEnvironment(base, home);
      console.log("\nA browser opens at cursor.com. Sign in with the Cursor account your Grok plan is linked to.\n");
    } else {
      // A folder of this run for the client's temporary files. It must not exist before, and is removed after.
      scratch = join(RUN, "client-scratch");
      if (existsSync(scratch)) stop("a client scratch folder is left from an earlier command. Report this instead of removing it here.");
      mkdirSync(scratch);
      // The same environment the trial gives the client. Offline, this command made one model-list request, one terms
      // request and two analytics requests to api2.cursor.sh, and no model request. That is one observation, not a guarantee.
      const { privateEnvironment } = await import(pathToFileURL(join(APP, "src", "grok-native-process.ts")).href);
      clientEnv = privateEnvironment(home, scratch);
      console.log("");
    }
    const child = spawn(client, [mode], { cwd: scratch ?? PROFILE, env: clientEnv, stdio: "inherit" });
    child.on("exit", (code) => {
      let removed = !scratch;
      if (scratch)
        try {
          rmSync(scratch, { recursive: true, maxRetries: 5, retryDelay: 200 });
          removed = !existsSync(scratch);
        } catch {}
      // Neither command may leave the reviewed profile changed in bytes, file type, location or added settings.
      const intact = profileIntact();
      console.log(intact ? "\nThe trial profile still holds exactly the reviewed settings." : "\nWARNING: the trial profile changed. Stop and report this.");
      if (!removed) console.log("WARNING: the client scratch folder could not be removed: " + scratch + ". Stop and report this.");
      process.exit(intact && removed ? (code ?? 1) : 1);
    });
  }
} else stop("unknown mode: " + mode);
