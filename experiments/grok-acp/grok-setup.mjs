// Everyday Grok Build setup for the owner's own Windows account. Run from the checkout the app runs from:
//
//   node experiments/grok-acp/grok-setup.mjs check     show the folders and what is ready. Changes nothing but the folders
//   node experiments/grok-acp/grok-setup.mjs login     your private sign-in, kept in a folder of its own
//   node experiments/grok-acp/grok-setup.mjs models    list the models the signed-in account offers. No model request
//   node experiments/grok-acp/grok-setup.mjs review [owner] [coding] [collaboration] [team] [--model <id>] [--workspace <folder>] [--reconciled]
//                                                      record your review of the session types. Agent Connector must be closed
//
// It selects no release, trusts nothing, changes no billing setting and starts no session: those stay in
// Settings. The review is typed by a person at this window, never by an agent. The measurement and the
// record are done by src/native-qualification.ts of this checkout.
// test/grok-setup.test.ts rehearses check and review with piped answers. A rehearsal never starts the client,
// works only with the invented account of the offline checks, and labels everything it records as a rehearsal.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { reviewFiles, reviewSitting } from "../native-setup/review-sitting.mjs";
import { makeScratch, runClient } from "./client-scratch.mjs";
import { baseEnvironment, loginEnvironment } from "./trial-environment.mjs";

const REPO = resolve(import.meta.dirname, "..", "..");
const source = (file) => import(pathToFileURL(join(REPO, "src", file)).href);
const args = process.argv.slice(2);
const mode = args[0] ?? "check";
function stop(reason, code = 1) {
  console.error("\nStopped: " + reason);
  process.exit(code);
}
if (process.platform !== "win32") stop("this setup is for Windows.");
const VALUED = ["--workspace", "--client", "--model"];
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const { config } = await source("config.ts");
const { GROK_BUILD } = await source("grok-managed.ts");
const { modelCost }=await source("grok-model-info.ts");
const { trialConfig, clientModel } = await source("grok-native-policy.ts");
const { grokPolicy } = await source("grok-policy.ts");
const { plainGrokProfile, separateGrokFolders } = await source("grok-installed.ts");

// The folders. The sign-in folder and the workspace are this setup's own, apart from the ordinary Grok CLI's.
const ROOT = join(process.env.LOCALAPPDATA ?? stop("LOCALAPPDATA is not set."), "AgentConnector", "GrokSessions");
const HOME = join(ROOT, "home");
const PROFILE = join(HOME, ".grok");
const WORKSPACE = resolve(flag("--workspace") ?? join(ROOT, "workspace"));
// Made absolute once, here. This exact path is the one that is checked, measured and started, whatever folder a step works in.
const CLIENT = resolve(flag("--client") ?? process.env.AGENT_CONNECTOR_GROK_ACP_EXE ?? stop("no Grok client is configured (AGENT_CONNECTOR_GROK_ACP_EXE)."));
const LOGIN = join(PROFILE, "auth.json");

const REHEARSAL_ACCOUNT = "auth0|user_SYNTHETIC";
const rehearsal = process.env.AC_GROK_SETUP_REHEARSAL === "1";
const { unreconciled: UNRECONCILED } = reviewFiles(ROOT, rehearsal);
// A rehearsal uses a stand-in file for the client and therefore never starts it.
if (rehearsal && mode !== "check" && mode !== "review") stop("a rehearsal never starts the client. Only check and review can be rehearsed.");

const realFolder = (path) => existsSync(path) && lstatSync(path).isDirectory() && !lstatSync(path).isSymbolicLink() && realpathSync.native(path) === path;
for (const folder of [HOME, PROFILE, join(ROOT, "workspace")]) mkdirSync(folder, { recursive: true });
for (const folder of [HOME, PROFILE, WORKSPACE]) if (!realFolder(folder)) stop("not an ordinary folder at its own path: " + folder);
// The profile holds exactly the settings the product expects. Written once, never overwritten.
const settings = join(PROFILE, "config.toml");
if (!existsSync(settings)) writeFileSync(settings, trialConfig, { flag: "wx" });
const profileIntact = () => plainGrokProfile(PROFILE, WORKSPACE) && separateGrokFolders(PROFILE, WORKSPACE);
if (!profileIntact())
  stop("the sign-in folder does not hold exactly the expected settings, the workspace has its own .grok folder, or the folders overlap the ordinary Grok CLI's.");
const clientBuild = existsSync(CLIENT) ? createHash("sha256").update(readFileSync(CLIENT)).digest("hex") : "";
const verifiedClient = clientBuild === GROK_BUILD.sha256;
if (!clientBuild || (!rehearsal && !verifiedClient)) stop("the Grok client at " + CLIENT + " is missing or is not build " + GROK_BUILD.version + ".");

const listening = (port) =>
  new Promise((done) => {
    const socket = connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => (socket.destroy(), done(true))).once("error", () => done(false));
  });
const appRunning = await listening(config.port);

console.log("Checkout:   " + REPO);
console.log("Client:     " + CLIENT + (verifiedClient ? "  (build " + GROK_BUILD.version + ", verified)" : "  (REHEARSAL stand-in, never started)"));
console.log("Sign-in:    " + PROFILE + (existsSync(LOGIN) ? "  (signed in)" : "  (not signed in yet)"));
console.log("Workspace:  " + WORKSPACE);
console.log("App data:   " + config.dataDir + (appRunning ? "  (Agent Connector is running)" : "  (Agent Connector is closed)"));
if (existsSync(UNRECONCILED)) console.log("Review:     an earlier review's import ended with an error. See " + UNRECONCILED);

if (mode === "check") process.exit(0);

if (mode === "login" || mode === "models") {
  // Every start of the client is of the verified build.
  if (!verifiedClient) stop("the Grok client is not build " + GROK_BUILD.version + ".");
  let env;
  let scratch;
  if (mode === "login") {
    // A browser has to open, so the client keeps your real profile folders. Nothing else of this window is passed on.
    env = loginEnvironment(baseEnvironment(process.env), HOME);
    console.log("\nA browser opens at cursor.com. Sign in with the Cursor account your Grok plan is linked to.\n");
  } else {
    if (!existsSync(LOGIN)) stop("sign in first: node experiments/grok-acp/grok-setup.mjs login");
    // A new folder of this command's own for the client's temporary files. Nothing that already exists is removed.
    scratch = makeScratch(ROOT);
    const { privateEnvironment } = await source("grok-native-process.ts");
    env = privateEnvironment(HOME, scratch.path);
    console.log("");
  }
  const { code, error } = await runClient(CLIENT, [mode], { cwd: scratch?.path ?? ROOT, env, stdio: "inherit" });
  // The temporary folder goes whether the client ran, failed or never started.
  const removed = scratch ? scratch.remove() : true;
  if (error) console.log("\nThe client could not be started (" + (error.code ?? "error") + "): " + CLIENT);
  const intact = profileIntact();
  console.log(intact ? "\nThe sign-in folder still holds exactly the expected settings." : "\nWARNING: the sign-in folder's settings changed. Report this before going on.");
  if (!removed) console.log("WARNING: the client's temporary folder could not be removed: " + scratch.path + ". Report this before going on.");
  if (mode === "login" && intact && code === 0) console.log("Next: node experiments/grok-acp/grok-setup.mjs models");
  process.exit(intact && removed ? (code ?? 1) : 1);
} else if (mode === "review") {
  await review();
} else stop("unknown command: " + mode);

async function review() {
  // What is recorded for each operation names the offline check that covers it. T = test/grok-workbench-trial.test.ts.
  // Nothing here claims a live run: the review is offline, and each text says so.
  const T = "grok-workbench-trial.test.ts";
  const KINDS = {
    owner: {
      title: "OWNER CONVERSATION",
      what: "You type in the Workbench and Grok answers, turn after turn, until the session time ends. No file changes, no messages to other agents.",
      offline: {
        create: T + ": an owner session starts, stand-in client",
        message: T + ": serial owner turns on one process",
        cancel: T + ": Stop cancels a running owner turn, the next turn works",
        cleanup: T + ": close ends the session, a withdrawn review refuses a turn",
      },
    },
    coding: {
      title: "CODING",
      what: "Grok can read ordinary files in the workspace and ask to change an existing one. You approve each change on a card. No shell, no new files.",
      offline: {
        create: T + ": a coding session starts, stand-in client",
        message: T + ": a read, an approved edit and a declined edit",
        cancel: T + ": Stop cancels a running turn; at a waiting edit it settles the card, no write",
        cleanup: T + ": close ends the session; an unannounced change is detected",
      },
    },
    collaboration: {
      title: "COLLABORATION",
      what: "Agents you approve can message this Grok session through Agent Connector and get its replies. A message from them starts a turn, which can be charged, without you sending anything.",
      offline: {
        create: T + ": a collaboration session starts, stand-in client",
        message: T + ": an approved reply reaches the peer once",
        cancel: T + ": Stop at a waiting peer reply settles the card, nothing sent",
        cleanup: T + ": close ends the session and its route",
        collaboration: T + ": peer turn, one reply",
      },
    },
  };
  // Team is a separate decision. Never add it to a review of the original three modes.
  const asked = args.slice(1).filter((a, i, all) => !a.startsWith("--") && !VALUED.includes(all[i - 1]));
  if (asked.includes("team")) KINDS.team = {
    title: "TEAM",
    what: "Approved agents can start billable turns. Project leaders can see this session. Team tools can read tasks, propose plans, organize sessions, assign, claim and review work, and request workers under existing grants. Startup permission is separate. No shell, file editing or memory tools.",
    offline: {
      create: T + ": Team desktop restart opens one fresh session",
      message: T + ": Team peer turn reaches an approved task call",
      cancel: T + ": Stop cancels a Team task call waiting for approval",
      cleanup: T + ": Team review withdrawn, then closed and unregistered",
      collaboration: "team-plans.test.ts: Grok Team roles, grok-team.test.ts: frames",
    },
  };
  await reviewSitting({
    client: "Grok Build",
    place: "Settings > Agents > Grok Build",
    policy: grokPolicy,
    kinds: KINDS,
    asked,
    reconciled: args.includes("--reconciled"),
    root: ROOT,
    rehearsal,
    appRunning,
    dataDir: config.dataDir,
    stop,
    ready() {
      if (!existsSync(LOGIN)) stop("sign in first: node experiments/grok-acp/grok-setup.mjs login");
    },
    begin,
    covers,
    billing: "Accepts Provider Managed charges per turn and a resend after a dropped connection. Charges not checked in this review.",
    next() {
      console.log("\nNext, choose the reviewed release and session type in Settings > Agents > Grok Build.");
      console.log("Then review Provider Managed charges in Settings > Usage & Billing > Grok.");
      console.log("If you accept them, save the override. Return to Agents to trust and start this session.");
    },
  });
  process.exit(0);
}

async function begin({ ask, askUntil, rule }) {
  // The sign-in, as the product reads it. Only the account, the route and the expiry are shown.
  const { grokNativePrincipal } = await source("agents/grok-quota.ts");
  const tenant = (await askUntil("\nA short label for the account that pays (letters, digits, - and _). Enter for personal:", (a) => a === "" || /^[A-Za-z0-9_-]{1,128}$/.test(a), "Use letters, digits, - and _ only.")) || "personal";
  const loginIdentity = () => {
    const stat = lstatSync(LOGIN, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || realpathSync.native(LOGIN) !== LOGIN || stat.size > 65_536n) throw Error();
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.birthtimeNs].join("/");
  };
  let principal;
  let loginRead;
  try {
    loginRead = loginIdentity();
    principal = grokNativePrincipal(JSON.parse(readFileSync(LOGIN, "utf8")), tenant);
  } catch {}
  if (!principal || !/^[A-Za-z0-9_-]+(?:\|[A-Za-z0-9_-]+)?$/.test(principal.account) || !Number.isSafeInteger(principal.expires))
    stop("the product does not accept this sign-in: an unsupported form, more than one sign-in, a team sign-in or an expired one. Sign in again.");
  if (rehearsal && principal.account !== REHEARSAL_ACCOUNT) stop("a rehearsal works only with the invented account of the offline checks.");
  rule();
  console.log("SIGN-IN");
  console.log("  account:     " + principal.account);
  console.log("  route:       " + (principal.route === "cursor" ? "Cursor sign-in" : "xAI sign-in"));
  console.log("  valid until: " + new Date(principal.expires).toLocaleString());
  if ((await ask("Is this your own account? Type yes:")).toLowerCase() !== "yes") stop("the account was not confirmed. Nothing was recorded.");

  const suggested=flag("--model");
  const validModel = value => value && value.length<=40 && clientModel.safeParse(value).success;
  if(args.includes("--model") && (!validModel(suggested) || args.filter(a=>a==="--model").length!==1)) stop("Choose one exact model ID from the models command.");
  const model = (await askUntil(
    "\nModel ID from the models command. Enter for " + (suggested ?? "grok-4.7") + ":",
    a => a === "" || validModel(a),
    "Use an exact account model ID of at most 40 characters. Automatic routing is unavailable.",
  )) || suggested || "grok-4.7";
  return {
    binding: { installation: CLIENT, home: HOME, workspace: WORKSPACE, version: GROK_BUILD.version, build: clientBuild, model, account: principal.account, tenant },
    firstExchange:
      "History only: supervised exchange 2026-12-22, another Windows account, client 2.0.15, grok-4.7, reply AC_GROK_OK_01 (supervised-native.md)",
    unchanged() {
      let loginNow;
      try {
        loginNow = loginIdentity();
      } catch {}
      return loginNow === loginRead ? undefined : "the sign-in file";
    },
  };
}

function covers({ binding: { model }, until }) {
  console.log("  client:      Grok Build " + GROK_BUILD.version + " at " + CLIENT);
  console.log("  model:       " + model);
  console.log("  billing:     " + modelCost(model));
  console.log("  workspace:   " + WORKSPACE);
  console.log("  valid until: " + until);
  console.log("\nFor every session type:");
  console.log("  - Grok runs as your Windows user and can read files outside the workspace.");
  console.log("  - Every turn can be charged. After a dropped connection the client can send a prompt again.");
  console.log("  - History, not a check of this setup: the supervised exchange of 22 December 2026 ran under another Windows");
  console.log("    account with this client build and grok-4.7, and returned AC_GROK_OK_01.");
  if (model !== "grok-4.7") console.log("    That exchange did not use " + model + ".");
  console.log("  - This review is offline only. It does not check whether sessions have run or charges were made on this");
  console.log("    setup. Each operation below is recorded with the offline check that covers it and those words.");
}
