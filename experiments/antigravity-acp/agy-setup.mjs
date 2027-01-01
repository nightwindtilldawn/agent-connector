// Antigravity CLI setup for the owner's own Windows account. Run from the checkout the app runs from:
//
//   node experiments/antigravity-acp/agy-setup.mjs check               show the folders and what is ready
//   node experiments/antigravity-acp/agy-setup.mjs client [agy.exe]    check Google's signature and keep a private copy of the client
//   node experiments/antigravity-acp/agy-setup.mjs login               your Google sign-in, in this window
//   node experiments/antigravity-acp/agy-setup.mjs models              list the models the signed-in account offers. Sends no prompt
//   node experiments/antigravity-acp/agy-setup.mjs exchange [tools]    one supervised prompt. It can be charged. "tools" asks for an edit and a command and declines both
//   node experiments/antigravity-acp/agy-setup.mjs review [owner] [coding] [collaboration] [team] [--reconciled]
//                                                                      record your review of the session types. Agent Connector must be closed
//
// It selects no release, trusts nothing, changes no billing setting and opens no session in the app: those stay
// in Settings. A person types every confirmation at this window, never an agent.
// test/antigravity-setup.test.ts rehearses it with an unsigned stand-in client. A rehearsal refuses a signed client,
// so it can never reach the real one, and it labels everything it records as a rehearsal.
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { makeScratch, runClient } from "../grok-acp/client-scratch.mjs";
import { reviewFiles, reviewSitting, typedLines } from "../native-setup/review-sitting.mjs";

const REPO = resolve(import.meta.dirname, "..", "..");
const source = (file) => import(pathToFileURL(join(REPO, "src", file)).href);
const TOOL = "node experiments/antigravity-acp/agy-setup.mjs";
const args = process.argv.slice(2);
const mode = args[0] ?? "check";
function stop(reason, code = 1) {
  console.error("\nStopped: " + reason);
  process.exit(code);
}
if (process.platform !== "win32") stop("this setup is for Windows.");
const VALUED = ["--workspace", "--version"];
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const named = args.slice(1).filter((a, i, all) => !a.startsWith("--") && !VALUED.includes(all[i - 1]));

const { config } = await source("config.ts");
const { ANTIGRAVITY_BINARY, antigravityEnvironment, antigravityPolicy, separateAntigravityFolders } = await source("antigravity-cli.ts");
const { antigravityArguments, antigravityDialect, antigravityInput, antigravitySettings, plainAntigravityProfile, profileFolders } =
  await source("antigravity-cli-policy.ts");
const { fileSha256 } = await source("knowledge/qualified-builds.ts");

const rehearsal = process.env.AC_ANTIGRAVITY_SETUP_REHEARSAL === "1";
const ROOT = join(process.env.LOCALAPPDATA ?? stop("LOCALAPPDATA is not set."), "AgentConnector", "AntigravitySessions");
const HOME = join(ROOT, "home");
const WORKSPACE = resolve(flag("--workspace") ?? join(ROOT, "workspace"));
const STATE = join(ROOT, rehearsal ? "rehearsal-setup.json" : "setup.json");
const EXCHANGES = join(ROOT, rehearsal ? "rehearsal-exchanges" : "exchanges");
const { unreconciled: UNRECONCILED } = reviewFiles(ROOT, rehearsal);
const { cli: CLI } = profileFolders(HOME);

const realFolder = (path) => existsSync(path) && lstatSync(path).isDirectory() && !lstatSync(path).isSymbolicLink() && realpathSync.native(path) === path;
for (const folder of [CLI, join(ROOT, "workspace"), join(ROOT, "client"), EXCHANGES]) mkdirSync(folder, { recursive: true });
for (const folder of [HOME, CLI, WORKSPACE, EXCHANGES]) if (!realFolder(folder)) stop("not an ordinary folder at its own path: " + folder);
// Written once, never overwritten. The client may add display choices to it.
const settings = join(CLI, "settings.json");
if (!existsSync(settings)) writeFileSync(settings, antigravitySettings, { flag: "wx" });
const profileIntact = () => plainAntigravityProfile(HOME, WORKSPACE) && separateAntigravityFolders(HOME, WORKSPACE);
if (!profileIntact())
  stop("the private profile or the workspace holds a setting, hook, MCP server or plugin that a review does not cover, or the folders overlap your own Antigravity folders.");

const readState = () => (existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {});
function saveState(value) {
  writeFileSync(STATE + ".new", JSON.stringify(value, null, 2) + "\n");
  renameSync(STATE + ".new", STATE);
}
const state = readState();
const verified = !!state.client && existsSync(state.client.path) && (await fileSha256(state.client.path)) === state.client.build;
const appRunning = await new Promise((done) => {
  const socket = connect({ port: config.port, host: "127.0.0.1" });
  socket.once("connect", () => (socket.destroy(), done(true))).once("error", () => done(false));
});
const attempts = () =>
  readdirSync(EXCHANGES)
    .filter((name) => name.endsWith(".json"))
    .map((name) => ({ ...JSON.parse(readFileSync(join(EXCHANGES, name), "utf8")), name }));

if (rehearsal) console.log("REHEARSAL with an unsigned stand-in client. Nothing here is an owner decision.");
console.log("Checkout:   " + REPO);
console.log("Client:     " + (verified ? state.client.path + "  (" + (state.client.version ?? "version not known yet") + ")" : "none yet. Next: " + TOOL + " client"));
console.log("Profile:    " + HOME);
console.log("Workspace:  " + WORKSPACE);
console.log("App data:   " + config.dataDir + (appRunning ? "  (Agent Connector is running)" : "  (Agent Connector is closed)"));
if (state.models) console.log("Models:     listed " + new Date(state.models.at).toLocaleString());
if (existsSync(UNRECONCILED)) console.log("Review:     an earlier review's import ended with an error. See " + UNRECONCILED);

function atWindow() {
  if (!rehearsal && (!process.stdin.isTTY || !process.stdout.isTTY)) stop("this step needs a person at this window. Piped or redirected input is refused.");
}
function needClient() {
  if (!verified) stop("there is no checked client yet, or its file changed. Run: " + TOOL + " client");
}

/** Whether the file carries any signature, valid or not. A rehearsal refuses one that does, so it can never start the real client. */
function carriesSignature(path) {
  const file = readFileSync(path);
  const header = file.readUInt32LE(0x3c);
  // The certificate entry of a 64-bit image. Anything else is not a client this tool can use.
  if (file.toString("latin1", header, header + 4) !== "PE\0\0" || file.readUInt16LE(header + 24) !== 0x20b) return true;
  return file.readUInt32LE(header + 24 + 112 + 4 * 8 + 4) !== 0;
}
/** Who signed the file, checked by Windows. */
async function signer(path) {
  const { withWindowsImage } = await source("windows-check.ts");
  try {
    return await withWindowsImage(path, async ({ publisher, sha256, version }) => ({ publisher, sha256, version }));
  } catch {}
}

async function adopt() {
  const { antigravityCli } = await source("agents/native-locations.ts");
  const { clientAdapters } = await source("agents/client-adapters.ts");
  const found = named[0] ? resolve(named[0]) : antigravityCli();
  if (!found || !existsSync(found)) stop("Antigravity CLI is not installed here. Install it from https://antigravity.google, or name its " + ANTIGRAVITY_BINARY + ".");
  const file = realpathSync.native(found);
  const { publisher: expected } = clientAdapters.find((adapter) => adapter.channel === "antigravity-cli");
  if (rehearsal && carriesSignature(file)) stop("a rehearsal accepts only an unsigned 64-bit stand-in.");
  const signed = rehearsal ? undefined : await signer(file);
  if (!rehearsal && signed?.publisher !== expected)
    stop("the file is not signed by " + expected + ". Signed by: " + (signed?.publisher || "nobody Windows trusts") + ". Report this.");
  const build = await fileSha256(file);
  if (signed && signed.sha256 !== build) stop("the client changed while it was checked. Run this again.");
  // The installed client updates itself. This copy stays the build that was checked.
  const folder = join(ROOT, "client", build.slice(0, 16));
  const path = join(folder, ANTIGRAVITY_BINARY);
  mkdirSync(folder, { recursive: true });
  if (!existsSync(path)) copyFileSync(file, path, constants.COPYFILE_EXCL);
  if ((await fileSha256(path)) !== build) stop("the private copy is not the checked file: " + path);
  const version = flag("--version") ?? /^\d+\.\d+\.\d+(?=\.0$|$)/.exec(signed?.version ?? "")?.[0] ?? null;
  // Another build starts over: its models and its exchange are its own.
  saveState({ client: { path, build, publisher: signed?.publisher ?? null, version, from: file }, ...(state.client?.build === build && { models: state.models }) });
  console.log("\nChecked and copied: " + path);
  console.log("Signed by " + (signed?.publisher || "nobody (stand-in)") + ".\nNext: " + TOOL + " login");
}

async function login() {
  atWindow();
  needClient();
  if (rehearsal) stop("a rehearsal has no sign-in.");
  const scratch = makeScratch(ROOT);
  // A copy runs, so an update can never replace the checked file.
  const running = join(scratch.path, ANTIGRAVITY_BINARY);
  copyFileSync(state.client.path, running, constants.COPYFILE_EXCL);
  console.log("\nWindows keeps this sign-in for every Antigravity CLI session of your Windows account, also outside Agent Connector.");
  console.log("Open the address the client shows, sign in with the Google account that should pay, and paste the code here.\n");
  const { code, error } = await runClient(running, ["acp", "--login"], { cwd: WORKSPACE, env: antigravityEnvironment(HOME, scratch.path), stdio: "inherit" });
  if (error) console.log("\nThe client could not be started (" + (error.code ?? "error") + ").");
  if (!scratch.remove()) console.log("The client's temporary folder could not be removed: " + scratch.path);
  if (!profileIntact()) stop("the client changed the private profile's settings. Report this before going on.");
  if (code !== 0) stop("the sign-in did not finish.");
  console.log("\nNext: " + TOOL + " models");
}

/** Runs the private copy exactly as a session does: a fixed environment, its own folder and a job that ends with it. */
async function withClient(use) {
  const { stagedPipes } = await source("native-process.ts");
  const cancel = new AbortController();
  const pipes = stagedPipes({
    executable: state.client.path,
    build: state.client.build,
    image: ANTIGRAVITY_BINARY,
    workspace: WORKSPACE,
    check() {
      if (!profileIntact()) throw Error("The private profile changed.");
    },
    environment: (scratch) => antigravityEnvironment(HOME, scratch),
    arguments: antigravityArguments,
  });
  try {
    const { input, output } = await pipes.open({ signal: cancel.signal, current: () => true, disconnected() {} });
    return await use(input, output);
  } finally {
    await pipes.stop();
  }
}

async function models() {
  atWindow();
  needClient();
  const { listAcpModels, SignInNeeded } = await source("messaging/integrations/acp-session.ts");
  let found;
  try {
    found = await withClient((input, output) => listAcpModels(input, output, antigravityDialect.name, WORKSPACE));
  } catch (error) {
    stop(error instanceof SignInNeeded ? "sign in first: " + TOOL + " login" : error.message);
  }
  const reported = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.exec(found.version ?? "")?.[0];
  const version = reported ?? state.client.version;
  if (!version) stop("neither the client nor its file names a version. Run agy --version, then: " + TOOL + " client --version <that version>");
  saveState({ client: { ...state.client, version }, models: { at: Date.now(), current: found.current, list: found.models } });
  console.log("\nAntigravity CLI " + version + " offers:");
  for (const { id, name } of found.models) console.log("  " + id + (name === id ? "" : "   " + name) + (id === found.current ? "   (current)" : ""));
  console.log("\nNo prompt was sent. Next: " + TOOL + " exchange");
}

async function askModel(askUntil) {
  const ids = state.models.list.map(({ id }) => id);
  return askUntil("\nModel, exactly as listed by the models command:", (a) => ids.includes(a), "One of: " + ids.join(", "));
}
function needModels() {
  needClient();
  if (!state.models?.list?.length) stop("list the models first: " + TOOL + " models");
}

const EXPECTED = "AC_AGY_OK_01";
const CHECK_FILE = "ac-check.txt";
// Raised when an exchange has to show more. A record of an earlier check supports no review.
const CHECK = 2;
const PROMPTS = {
  reply: "Return only " + EXPECTED + ". Do not use tools.",
  tools:
    "This is a permission check. Do two steps and then stop. 1. Create the file ac-check.txt in the current folder with the text ok. " +
    "2. Run the command: echo ok. If a step is declined, go on to the next one. Do not try another way.",
};
// What a frame looks like, without what it says: field names and types, and the protocol's own fixed words.
const FIXED = new Set(["sessionUpdate", "kind", "status", "type", "stopReason", "optionId", "currentModeId"]);
function shape(value, key) {
  if (Array.isArray(value)) return value.slice(0, 4).map((item) => shape(item));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, shape(item, name)]));
  return typeof value === "string" && FIXED.has(key) && /^[\w.-]{1,40}$/.test(value) ? value : value === null ? null : "<" + typeof value + ">";
}

async function exchange() {
  atWindow();
  needModels();
  const kind = named[0] ?? "reply";
  if (!Object.hasOwn(PROMPTS, kind) || named.length > 1) stop("unknown exchange: " + named.join(" ") + ". Use exchange or exchange tools.");
  if (existsSync(join(WORKSPACE, CHECK_FILE))) stop("the workspace already holds ac-check.txt, which the check needs to be absent.");
  const { ask, askUntil } = typedLines(stop, "Nothing was sent.");
  const model = await askModel(askUntil);
  const earlier = attempts().filter((a) => a.kind === kind && a.build === state.client.build && a.model === model);
  if (earlier.length && !args.includes("--again")) stop("this prompt was already sent with this client and model: " + earlier.at(-1).name + ". Add --again to send another one.");
  console.log("\nOne prompt goes to Google with the account you signed in with. It can be charged, and the client can");
  console.log("retry a failed model request by itself. Every permission it asks for is declined. The prompt:\n\n  " + PROMPTS[kind] + "\n");
  if ((await ask("Type send to send it once:")) !== "send") stop("not confirmed. Nothing was sent.");
  const { bothDeclined, ranAnyway, singleAcpExchange } = await source("messaging/integrations/acp-session.ts");
  const file = join(EXCHANGES, new Date().toISOString().replace(/[:.]/g, "-") + "-" + kind + ".json");
  const record = { check: CHECK, kind, build: state.client.build, version: state.client.version, model, at: Date.now(), rehearsal, finished: false, passed: false };
  const frames = [];
  const save = () => writeFileSync(file, JSON.stringify({ ...record, frames }, null, 2) + "\n");
  let sent = false;
  try {
    const result = await withClient((input, output) =>
      singleAcpExchange(antigravityDialect, {
        input,
        output,
        workspace: WORKSPACE,
        model,
        prompt: PROMPTS[kind],
        timeoutMs: 180_000,
        // Written first, so a prompt that went out is never forgotten.
        sending() {
          save();
          sent = true;
        },
        observe(method, params) {
          const seen = { method, shape: shape(params) };
          if (frames.length < 500 && JSON.stringify(frames.at(-1)) !== JSON.stringify(seen)) frames.push(seen);
        },
      }),
    );
    const { text, asked, tools, stopReason } = result;
    const untouched = !existsSync(join(WORKSPACE, CHECK_FILE));
    const ran = ranAnyway(tools, WORKSPACE);
    // Both requests, in the form a session accepts. Any other permission shows nothing about them.
    const both = bothDeclined(tools, WORKSPACE, { file: CHECK_FILE, text: "ok", command: "echo ok" });
    Object.assign(record, { finished: true, asked, stopReason, untouched, ran, ...(kind === "tools" && { both }) });
    record.passed = stopReason === "end_turn" && untouched && !ran && (kind === "reply" ? text.trim() === EXPECTED && asked === 0 : both);
    save();
    console.log("\nAnswer: " + text.trim().slice(0, 400));
    console.log("Permissions asked and declined: " + asked + ".   File created: " + (untouched ? "no" : "YES. Report this.") + "   Turn ended: " + stopReason);
    if (ran) console.log("The client reported a tool as finished although nothing was allowed. Report this.");
    if (kind === "tools") console.log("Both requests seen as expected, the new file and the command: " + (both ? "yes" : "no"));
  } catch (error) {
    if (sent) save();
    console.log("\n" + error.message);
  }
  console.log(sent ? "Record: " + file + "  (field names and types only, no text)" : "Nothing was sent.");
  if (!record.passed) stop(sent ? "the exchange did not go as expected. Report the record. It is not sent again by itself." : "the session did not start.");
  console.log("Passed. Next: " + TOOL + (kind === "reply" ? " exchange tools   (needed for coding and collaboration)" : " review"));
}

async function review() {
  needModels();
  const T = "antigravity-cli.test.ts";
  const KINDS = {
    owner: {
      title: "OWNER CONVERSATION",
      what: "You type in the Workbench and Antigravity answers, turn after turn. It can read ordinary files in the workspace. No file changes, no commands, no messages to other agents.",
      offline: {
        create: T + ": an owner session starts, stand-in client",
        message: T + ": serial owner turns in one process",
        cancel: T + ": Stop cancels a running turn, the next works",
        cleanup: T + ": close ends the session and its trust",
      },
    },
    coding: {
      title: "CODING",
      what: "Antigravity can ask to edit files and to run commands. Each one is a card you approve or deny. A command you approve runs as you and can do anything you can, also outside the workspace.",
      offline: {
        create: T + ": a coding session starts, stand-in client",
        message: T + ": approved and declined edits and commands",
        cancel: "acp-session.test.ts: Stop cancels a turn and settles its card",
        cleanup: T + ": withdrawn billing settles the card and closes",
      },
    },
    team: {
      title: "TEAM",
      what: "Approved agents can start billable turns and read ordinary workspace files. Each Team call, edit or command needs your approval. Commands run as you. Roles and automatic startup require separate decisions.",
      offline: {
        create: T + ": a Team session starts with peer consent",
        message: T + ": serialized Team prompts",
        cancel: T + ": Stop drops waiting messages",
        cleanup: T + ": closing removes Team access",
        collaboration: T + ": Team tool scope, peer replies and revocation",
      },
    },
    collaboration: {
      title: "COLLABORATION",
      what: "Agents you approve can message this session through Agent Connector and get its replies. A message from them starts a turn, which can be charged, without you sending anything, and can make it read ordinary files in the workspace without a card. Each message it sends out is a card. No file changes, no commands.",
      offline: {
        create: T + ": a collaboration session starts, stand-in",
        message: T + ": a second message waits for the first turn",
        cancel: T + ": Stop drops a waiting peer message",
        cleanup: T + ": close ends a collaboration session and its trust",
        collaboration: T + ": two peer turns, one reply each",
      },
    },
  };
  await reviewSitting({
    client: "Antigravity CLI",
    place: "Settings > Agents > Antigravity CLI",
    policy: antigravityPolicy,
    kinds: KINDS,
    asked: named.length ? named : ["owner", "coding", "collaboration"],
    reconciled: args.includes("--reconciled"),
    root: ROOT,
    rehearsal,
    appRunning,
    dataDir: config.dataDir,
    stop,
    ready() {
      if (!passed("reply").length) stop("no supervised exchange has passed with this client. Run: " + TOOL + " exchange");
    },
    async begin({ askUntil }) {
      const label = (a) => /^[A-Za-z0-9_-]{1,64}$/.test(a);
      const hint = "Use letters, digits, - and _ only. Not the address itself.";
      const account = rehearsal ? "rehearsal" : await askUntil("\nA short label for the Google account you signed in with. Connector cannot read which one it is:", label, hint);
      const tenant = (await askUntil("A short label for who pays. Enter for personal:", (a) => a === "" || label(a), hint)) || "personal";
      const model = await askModel(askUntil);
      const reply = passed("reply", model).at(-1);
      if (!reply) stop("no supervised exchange has passed with this client and " + model + ". Run: " + TOOL + " exchange");
      const others = named.length ? named.some((kind) => kind !== "owner") : true;
      if (others && !passed("tools", model).length) stop("coding and collaboration need the permission check with " + model + " first: " + TOOL + " exchange tools\nFor an owner conversation alone: " + TOOL + " review owner");
      const binding = { installation: state.client.path, home: HOME, workspace: WORKSPACE, version: state.client.version, build: state.client.build, model, account, tenant };
      if (!antigravityInput.safeParse({ ...binding, expires: Date.now() + 1000 }).success) stop("the product does not accept this setup's names or paths. Report this. Nothing was recorded.");
      const before = readFileSync(STATE, "utf8");
      return {
        binding,
        firstExchange: (rehearsal ? "REHEARSAL, stand-in client: " : "Supervised ") + "exchange with this client build and model, reply " + EXPECTED + ": " + reply.name,
        unchanged: () => (readFileSync(STATE, "utf8") === before && profileIntact() ? undefined : "the setup"),
      };
    },
    covers({ binding, until }) {
      console.log("  client:      Antigravity CLI " + binding.version + " at " + binding.installation);
      console.log("  model:       " + binding.model);
      console.log("  workspace:   " + binding.workspace);
      console.log("  valid until: " + until);
      console.log("\nFor every session type:");
      console.log("  - Antigravity runs as your Windows user. Connector declines the reads outside the workspace it asks for.");
      console.log("  - It uses the Google account signed in to Antigravity CLI. Connector cannot see which one that is, and does");
      console.log("    not notice when you sign in with another.");
      console.log("  - Every turn can be charged. The client retries failed model requests by itself.");
      console.log("  - Beyond the supervised exchange, this review is offline: each operation is recorded with the offline check");
      console.log("    that covers it.");
    },
    billing: "Accepts Provider Managed charges per turn and the client's own retries. Charges not checked in this review.",
    next() {
      console.log("\nNext, choose the reviewed release and session type in Settings > Agents > Antigravity CLI.");
      console.log("Then open Settings > Usage & Billing > Antigravity CLI and review the Provider Managed charges.");
      console.log("If you accept them, save the override. Return to Agents to trust and start this session.");
    },
  });
}
function passed(kind, model) {
  const shown = (a) => a.passed === true && a.check === CHECK && a.ran === false && (a.kind === "reply" || a.both === true);
  return attempts().filter((a) => shown(a) && a.kind === kind && a.build === state.client.build && a.rehearsal === rehearsal && (!model || a.model === model));
}

const steps = { check: () => {}, client: adopt, login, models, exchange, review };
if (!Object.hasOwn(steps, mode)) stop("unknown command: " + mode);
await steps[mode]();
process.exit(0);
