// Everyday Grok Build setup for the owner's own Windows account. Run from the checkout the app runs from:
//
//   node experiments/grok-acp/grok-setup.mjs check     show the folders and what is ready. Changes nothing but the folders
//   node experiments/grok-acp/grok-setup.mjs login     your private sign-in, kept in a folder of its own
//   node experiments/grok-acp/grok-setup.mjs models    list the models the signed-in account offers. No model request
//   node experiments/grok-acp/grok-setup.mjs review [owner] [coding] [collaboration] [--workspace <folder>] [--reconciled]
//                                                      record your review of the session types. Agent Connector must be closed
//
// It selects no release, trusts nothing, changes no billing setting and starts no session: those stay in
// Settings. The review is typed by a person at this window, never by an agent. The measurement and the
// record are done by src/native-qualification.ts of this checkout.
// test/grok-setup.test.ts rehearses check and review with piped answers. A rehearsal never starts the client,
// works only with the invented account of the offline checks, and labels everything it records as a rehearsal.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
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
const VALUED = ["--workspace", "--client"];
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const { config } = await source("config.ts");
const { GROK_BUILD } = await source("grok-managed.ts");
const { conversationMaxAge, releaseSubject, trialConfig, trialProtocol } = await source("grok-native-policy.ts");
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
// Left by a review whose import ended with an error. The next review waits until the owner has checked what was recorded.
// A rehearsal has a marker of its own and never reads or removes the owner's.
const UNRECONCILED = join(ROOT, rehearsal ? "rehearsal-unreconciled.json" : "review-unreconciled.json");
// Held from the last look at that marker until the imports end, so two reviews cannot clear each other's warning.
const RECORDING = join(ROOT, rehearsal ? "rehearsal-recording.sqlite" : "review-recording.sqlite");
const markerNow = () => (existsSync(UNRECONCILED) ? readFileSync(UNRECONCILED, "utf8") : null);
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
  if (!rehearsal && (!process.stdin.isTTY || !process.stdout.isTTY)) stop("the review needs a person at this window. Piped or redirected input is refused.");
  if (appRunning) stop("Agent Connector is running. Quit it from its tray icon, run this again, then start it again.");
  if (!existsSync(join(config.dataDir, "ledger.db"))) stop("Agent Connector has not been started on this computer yet.");
  if (!existsSync(LOGIN)) stop("sign in first: node experiments/grok-acp/grok-setup.mjs login");
  // The warning this sitting saw when it began. Only that one can be reconciled by it.
  const seenMarker = markerNow();
  if (seenMarker !== null) {
    if (!args.includes("--reconciled"))
      stop(
        "an earlier review's import ended with an error, so some of its decisions may or may not be recorded.\n" +
          "Start Agent Connector and look at Settings > Agents > Grok Build: a session type that is offered there was recorded.\n" +
          "Details: " +
          UNRECONCILED +
          "\nWhen you have checked, quit Agent Connector and add --reconciled to this command.",
      );
    // The marker stays until this sitting is confirmed with RECORD: a review that stops earlier leaves the warning in place.
  }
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
  const asked = args.slice(1).filter((a, i, all) => !a.startsWith("--") && !VALUED.includes(all[i - 1]));
  for (const kind of asked) if (!KINDS[kind]) stop("unknown session type: " + kind + ". Use owner, coding or collaboration.");
  const kinds = asked.length ? asked : Object.keys(KINDS);

  // One queue of typed lines, so piped rehearsal answers are not lost between questions.
  const lines = [];
  const waiting = [];
  let ended = false;
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => (waiting.length ? waiting.shift()(line) : lines.push(line)));
  rl.on("close", () => {
    ended = true;
    for (const give of waiting.splice(0)) give(null);
  });
  const ask = async (question) => {
    process.stdout.write(question + " ");
    const answer = lines.length ? lines.shift() : ended ? null : await new Promise((give) => waiting.push(give));
    if (!process.stdin.isTTY) console.log("");
    if (answer === null) stop("the input ended. Nothing was recorded.");
    if (answer.trim().toLowerCase() === "stop") stop("you typed stop. Nothing was recorded.");
    return answer.trim();
  };
  const askUntil = async (question, valid, hint) => {
    for (;;) {
      const answer = await ask(question);
      if (valid(answer)) return answer;
      console.log("  " + hint);
    }
  };
  const rule = () => console.log("\n" + "-".repeat(78));

  console.log("\nReview of Grok Build session types. It records what you type and decides nothing. Type stop to end.");
  if (rehearsal) console.log("REHEARSAL: an invented account and a stand-in client. Whatever is recorded is labelled a rehearsal, not an owner decision.");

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

  const model =
    (await askUntil(
      "\nModel, exactly as the models command listed it. Enter for grok-4.7:",
      (a) => a === "" || (/^grok-[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(a) && a !== "grok-auto" && a.length <= 40),
      "A name like grok-4.7, as listed, of at most 40 characters. grok-auto is not accepted.",
    )) || "grok-4.7";
  const reviewer = rehearsal ? "rehearsal" : await askUntil("Your name, kept with the review:", (a) => a.length > 0 && a.length <= 60, "Type a name of up to 60 characters.");

  const folder = join(ROOT, "reviews", new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(folder, { recursive: true });
  const tool = join(REPO, "src", "native-qualification.ts");
  const run = (...rest) => spawnSync(process.execPath, [tool, ...rest], { encoding: "utf8", env: process.env, windowsHide: true });
  const binding = { installation: CLIENT, home: HOME, workspace: WORKSPACE, version: GROK_BUILD.version, build: clientBuild, model, account: principal.account, tenant };
  const measure = (name, expires, kind) => {
    const file = join(folder, name);
    writeFileSync(file, JSON.stringify({ ...binding, expires }, null, 2) + "\n", { flag: "wx" });
    const prepared = run("prepare", file, kind);
    if (prepared.status !== 0) stop("the product refused to measure this setup for " + kind + ".\n" + (prepared.stderr ?? "").trim() + "\nNothing was recorded.");
    const draft = JSON.parse(prepared.stdout);
    if (draft.protocol !== trialProtocol || draft.mode !== kind || !/^[0-9a-f]{64}$/.test(draft.id) || draft.release.model !== model || draft.release.account !== principal.account)
      stop("unexpected measurement. Nothing was recorded.");
    return draft;
  };

  // One release per client, sign-in, folders, model and account. While a review of exactly this setup is current, the
  // product accepts further decisions only under that review's expiry, so it is found before any question is asked.
  const { catalogAt, catalogPath } = await source("native-releases.ts");
  const fresh = Date.now() + conversationMaxAge - 3_600_000;
  const subject = releaseSubject(measure("probe.json", fresh, kinds[0]).release);
  let current;
  try {
    current = catalogAt(catalogPath(config.dataDir)).find((r) => r.expires > Date.now() && releaseSubject(r) === subject);
  } catch {
    stop("the list of reviewed releases cannot be read. Nothing was recorded.");
  }
  if (current && current.expires - Date.now() < 900_000)
    stop(
      "the current review of this setup ends at " +
        new Date(current.expires).toLocaleString() +
        ". Until then the product accepts decisions only under that expiry, and too little of it is left for a sitting.\nRun this again after that time. Nothing was recorded.",
    );
  const expires = current?.expires ?? fresh;

  rule();
  console.log("WHAT THE REVIEW COVERS");
  console.log("  client:      Grok Build " + GROK_BUILD.version + " at " + CLIENT);
  console.log("  model:       " + model);
  console.log("  workspace:   " + WORKSPACE);
  console.log("  valid until: " + new Date(expires).toLocaleString() + (current ? "  (the current review's time)" : ""));
  console.log("\nFor every session type:");
  console.log("  - Grok runs as your Windows user and can read files outside the workspace.");
  console.log("  - Every turn can be charged. After a dropped connection the client can send a prompt again.");
  console.log("  - History, not a check of this setup: the supervised exchange of 22 December 2026 ran under another Windows");
  console.log("    account with this client build and grok-4.7, and returned AC_GROK_OK_01.");
  if (model !== "grok-4.7") console.log("    That exchange did not use " + model + ".");
  console.log("  - This review is offline only. It does not check whether sessions have run or charges were made on this");
  console.log("    setup. Each operation below is recorded with the offline check that covers it and those words.");

  const date = new Date().toISOString().slice(0, 10);
  const firstExchange = "History only: supervised exchange 2026-12-22, another Windows account, client 2.0.15, grok-4.7, reply AC_GROK_OK_01 (supervised-native.md)";
  const who = rehearsal ? "REHEARSAL " + date + ", no owner decision. " : "Owner in person " + date + ". ";
  // The texts carry no model name, so their length is the same for every model. The record itself is bound to the model.
  const evidenceFor = (kind, op) => {
    if (op === "billing") return who + "Accepts Provider Managed charges per turn and a resend after a dropped connection. Charges not checked in this review.";
    const offline = KINDS[kind].offline[op];
    if (!offline) stop("the product asks for an operation this tool has no evidence for: " + op + ". Nothing was recorded.");
    return who + (op === "collaboration" ? "Accepts agent-started paid turns. " : "") + "Offline: " + offline + ". Live run not checked in this review.";
  };
  const reviews = [];
  for (const kind of kinds) {
    const { title, what } = KINDS[kind];
    const draft = measure("candidate-" + kind + ".json", expires, kind);
    if (releaseSubject(draft.release) !== subject) stop("the setup changed during the review. Start again. Nothing was recorded.");
    const results = Object.fromEntries(Object.keys(draft.results).map((op) => [op, { passed: true, evidence: evidenceFor(kind, op) }]));
    for (const [op, result] of Object.entries(results)) if (result.evidence.length > 200) stop("the record for " + op + " would be too long. Nothing was recorded.");
    rule();
    console.log(title);
    console.log("  " + what);
    console.log("  What would be recorded:");
    for (const [op, result] of Object.entries(results)) console.log("    " + op + ": " + result.evidence);
    const answer = await askUntil("Type pass to record these for this session type, or skip:", (a) => ["pass", "skip"].includes(a.toLowerCase()), "Type pass or skip.");
    if (answer.toLowerCase() !== "pass") continue;
    if (kind === "collaboration" && (await ask("Approved agents will be able to start turns that can be charged, without you sending anything. Type peers to accept that:")).toLowerCase() !== "peers") {
      console.log("  Not accepted. Collaboration is skipped.");
      continue;
    }
    reviews.push({ kind, report: { ...draft, firstExchange, reviewedAt: 0, reviewer, results } });
  }
  let loginNow;
  try {
    loginNow = loginIdentity();
  } catch {}
  if (loginNow !== loginRead) stop("the sign-in file changed during the review. Start again. Nothing was recorded.");
  if (!reviews.length) stop("no session type was approved. Nothing was recorded.");
  rule();
  console.log("TO BE RECORDED" + (rehearsal ? " AS A REHEARSAL" : "") + ": " + reviews.map((r) => r.kind).join(", ") + "   reviewer: " + reviewer + "   model: " + model);
  if ((await ask("Type RECORD to record these decisions:")) !== "RECORD") stop("not confirmed. Nothing was recorded.");
  // One review records at a time. The lock ends with this process, however it ends.
  const recording = new DatabaseSync(RECORDING);
  try {
    recording.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
  } catch {
    stop("another review is recording its decisions. Run this again when it has finished. Nothing was recorded.");
  }
  // A warning that appeared or changed since this sitting began was never seen by it, with or without --reconciled.
  if (markerNow() !== seenMarker)
    stop(
      "a warning about an unfinished import appeared or changed while this review was open. Nothing was recorded.\n" +
        "Details: " +
        UNRECONCILED +
        "\nCheck Settings > Agents > Grok Build as described there, then run the review with --reconciled.",
    );
  if (seenMarker !== null) rmSync(UNRECONCILED);
  const recorded = [];
  for (const [index, { kind, report }] of reviews.entries()) {
    const file = join(folder, "reviewed-" + kind + ".json");
    writeFileSync(file, JSON.stringify({ ...report, reviewedAt: Date.now() - 1000 }, null, 2) + "\n", { flag: "wx" });
    const result = run("record", file);
    if (result.status === 0) {
      recorded.push(kind);
      console.log("  " + kind + ": recorded");
      continue;
    }
    // The product writes the decisions first and the release list second. An error can come after the first.
    const notAttempted = reviews.slice(index + 1).map((r) => r.kind);
    writeFileSync(UNRECONCILED, JSON.stringify({ at: new Date().toISOString(), folder, recorded, uncertain: kind, report: file, notAttempted, error: (result.stderr ?? "").trim() }, null, 2) + "\n");
    console.log("  " + kind + ": THE IMPORT ENDED WITH AN ERROR. Its decisions may or may not be recorded.");
    console.log("    " + (result.stderr ?? "").trim());
    console.log("  Recorded before it: " + (recorded.join(", ") || "none") + ".   Not attempted: " + (notAttempted.join(", ") || "none") + ".");
    console.log("  Report in question: " + file);
    console.log("\nDo not repeat the review yet. Start Agent Connector and look at Settings > Agents > Grok Build: a session type");
    console.log("that is offered there was recorded. Then quit it and run the review with --reconciled for what is missing.");
    rl.close();
    process.exit(2);
  }
  rl.close();
  console.log("\nReview files: " + folder);
  console.log("\nNext, in Agent Connector: Settings > Usage & Billing > Grok: Provider Managed. Then Settings > Agents >");
  console.log("Grok Build: choose the release for the session type, trust this installation, and start the session.");
  process.exit(0);
}
