// Review helper for the first supervised Grok trial. Started by: start-trial.cmd review
//
// It builds candidate.json and reviewed.json from what the reviewer types, so nobody edits JSON by hand.
// It decides nothing: every verdict, every evidence reference that states something the reviewer did, the
// reviewer's name and the final RECORD are typed by the person. A reference is offered only where it cites
// completed offline checks of this exact build and nothing else.
// The measurement and the import are done by the reviewed build's own native-qualification.ts.
// It shows nothing from the sign-in file until the build's own check has accepted it, and then only the
// account ID, the sign-in route and the expiry. A file the build rejects is never echoed.
// A real review needs a person at the window: piped or redirected input is refused. The rehearsal switch
// works only with the invented account of the offline checks. A live window is a guard, not proof of identity.
// Until the import starts, stopping records nothing. If the import fails, decisions may already be recorded.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const APP = process.env.AC_TRIAL_APP;
const RUN = process.env.AC_TRIAL_RUN;
const DATA = process.env.AGENT_CONNECTOR_DATA;
const CLIENT = process.env.AC_TRIAL_CLIENT;
function stop(reason) {
  console.error("\nStopped: " + reason + "\nNothing was recorded.");
  process.exit(1);
}
if (!APP || !RUN || !DATA || !CLIENT) stop("start this with start-trial.cmd review.");
const REHEARSAL_ACCOUNT = "auth0|user_SYNTHETIC";
const rehearsal = process.env.AC_TRIAL_REHEARSAL === "1";
if (!rehearsal && (!process.stdin.isTTY || !process.stdout.isTTY)) stop("the review needs a person at this window. Piped or redirected input is refused.");

// One queue of typed lines. It also works when the answers are piped in for a rehearsal.
const lines = [];
const waiting = [];
let ended = false;
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => (waiting.length ? waiting.shift()(line) : lines.push(line)));
rl.on("close", () => {
  ended = true;
  for (const give of waiting.splice(0)) give(null);
});
async function ask(question) {
  process.stdout.write(question + " ");
  const answer = lines.length ? lines.shift() : ended ? null : await new Promise((give) => waiting.push(give));
  // A piped rehearsal answer is not echoed.
  if (!process.stdin.isTTY) console.log("");
  if (answer === null) stop("the input ended.");
  if (answer.trim().toLowerCase() === "stop") stop("you typed stop.");
  return answer.trim();
}
async function askUntil(question, valid, hint) {
  for (;;) {
    const answer = await ask(question);
    if (valid(answer)) return answer;
    console.log("  " + hint);
  }
}
const rule = () => console.log("\n" + "-".repeat(78));

console.log("Review helper for the first supervised Grok trial.");
console.log("It writes the review file from your answers. It decides nothing. Type stop at any question to end.");

// 1. The ledger must exist, and the disposable desktop must be closed (start-trial checked the ports).
if (!existsSync(join(DATA, "ledger.db")))
  stop("the test ledger does not exist yet. Start the disposable desktop once with start-trial.cmd, quit it from its tray icon, then run this again.");

// 2. The sign-in, as the reviewed build reads it.
const { grokNativePrincipal } = await import(pathToFileURL(join(APP, "src", "agents", "grok-quota.ts")).href);
const { trialProtocol } = await import(pathToFileURL(join(APP, "src", "grok-native-policy.ts")).href);
const home = join(RUN, "native-home");
const loginFile = join(home, ".grok", "auth.json");
if (!existsSync(loginFile)) stop("no sign-in file. Sign in first with start-trial.cmd login.");
console.log("\nThe name you type next is only a label kept with the review. It does not verify who pays.");
const tenant = await askUntil(
  "Your short name for the account that pays (letters, digits, - and _). Press Enter for personal:",
  (a) => a === "" || /^[A-Za-z0-9_-]{1,128}$/.test(a),
  "Use letters, digits, - and _ only.",
).then((a) => a || "personal");
// A plain single-link file at its real path, read once. Its identity is compared again after the measurement.
function loginIdentity() {
  const stat = lstatSync(loginFile, { bigint: true });
  if (!stat.isFile() || stat.nlink !== 1n || realpathSync.native(loginFile) !== loginFile || stat.size > 65_536n) throw Error();
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.birthtimeNs].join("/");
}
let login;
let loginRead;
try {
  loginRead = loginIdentity();
  login = JSON.parse(readFileSync(loginFile, "utf8"));
  if (loginIdentity() !== loginRead) throw Error();
} catch {
  stop("the sign-in file is not a plain, readable file at its own path, or it changed while it was read. Its contents are not shown.");
}
// The build's check comes first. It accepts one sign-in of a known form with an account ID of letters, digits, _ - and |.
const principal = grokNativePrincipal(login, tenant);
if (!principal || !/^[A-Za-z0-9_-]+(?:\|[A-Za-z0-9_-]+)?$/.test(principal.account) || !["cursor", "xai"].includes(principal.route) || !Number.isSafeInteger(principal.expires))
  stop("the reviewed build does not accept this sign-in file: an unsupported form, more than one sign-in, a team sign-in or an expired one. Its contents are not shown.");
if (rehearsal && principal.account !== REHEARSAL_ACCOUNT) stop("a rehearsal works only with the invented account of the offline checks.");
login = undefined;
rule();
console.log("SIGN-IN (accepted by the build; nothing else of the file is shown)");
console.log("  account:     " + principal.account);
console.log("  route:       " + (principal.route === "cursor" ? "Cursor sign-in" : "xAI sign-in"));
console.log("  valid until: " + new Date(principal.expires).toLocaleString());
if ((await ask("Is this the account you signed in with, and a personal one? Type yes:")).toLowerCase() !== "yes") stop("the account was not confirmed.");

// 3. The model. A wrong name spends the single attempt, so it is typed and then confirmed.
rule();
console.log("MODEL");
console.log("  Use a name exactly as start-trial.cmd models listed it. Never guess. A wrong name spends the attempt.");
const model = await askUntil(
  "Model name:",
  (a) => /^grok-[a-z0-9]+(?:[.-][a-z0-9]+)*$/.test(a) && a.length <= 100 && a !== "grok-auto",
  "It must start with grok-, use lower-case letters, digits, . and -, and cannot be grok-auto.",
);
if ((await ask('You typed "' + model + '". Was it in the list that start-trial.cmd models printed? Type yes:')).toLowerCase() !== "yes") stop("the model was not confirmed.");

// 4. How long the review stays valid.
const hours = Number(
  await askUntil("\nHours the review stays valid, 1 to 12. Press Enter for 2:", (a) => a === "" || (/^\d{1,2}$/.test(a) && +a >= 1 && +a <= 12), "Type a whole number from 1 to 12.").then(
    (a) => a || "2",
  ),
);

// 5. Measure with the build's own tool.
const folder = join(process.env.AC_TRIAL_REVIEW_DIR ?? join(process.env.USERPROFILE, "grok-review"), new Date().toISOString().replace(/[:.]/g, "-"));
mkdirSync(folder, { recursive: true });
const candidate = {
  installation: CLIENT,
  build: process.env.AC_TRIAL_BUILD,
  version: process.env.AC_TRIAL_VERSION,
  model,
  home,
  workspace: join(RUN, "workspace"),
  account: principal.account,
  tenant,
  expires: Date.now() + hours * 3_600_000,
};
writeFileSync(join(folder, "candidate.json"), JSON.stringify(candidate, null, 2) + "\n", { flag: "wx" });
const tool = join(APP, "src", "native-qualification.ts");
const prepared = spawnSync(process.execPath, [tool, "prepare", join(folder, "candidate.json")], { encoding: "utf8", env: process.env, windowsHide: true });
if (prepared.status !== 0)
  stop(
    "the build refused the measurement. Usual causes: the disposable desktop is still running, the settings file in the trial profile changed, or the client is not the reviewed build.\n" +
      (prepared.stderr ?? "").trim(),
  );
const draft = JSON.parse(prepared.stdout);
if (draft.protocol !== trialProtocol || !draft.release || !/^[0-9a-f]{64}$/.test(draft.id)) stop("unexpected measurement.");
// The measurement must be of the sign-in that was shown: same file generation, same account, same model.
let loginNow;
try {
  loginNow = loginIdentity();
} catch {}
if (loginNow !== loginRead || draft.release.account !== principal.account || draft.release.model !== model || draft.release.tenant !== tenant)
  stop("the sign-in file changed during the review, or the measurement is of something else. Start the review again.");
writeFileSync(join(folder, "draft.json"), prepared.stdout, { flag: "wx" });
const short = draft.id.slice(0, 12);
rule();
console.log("MEASURED (by the build; this is what the five decisions are about)");
for (const [label, value] of [
  ["client", draft.release.installation],
  ["build", draft.release.build],
  ["version", draft.release.version],
  ["model", draft.release.model],
  ["account", draft.release.account],
  ["tenant", draft.release.tenant],
  ["profile", draft.release.home],
  ["workspace", draft.release.workspace],
  ["valid until", new Date(draft.release.expires).toLocaleString()],
  ["protocol", draft.protocol],
  ["review ID", short + "…"],
])
  console.log("  " + (label + ":").padEnd(13) + value);

// 6. The five decisions. The text is the agent's summary; the verdict is the reviewer's.
const RUNS = "run in this build on 22 December 2026 against the staged client and a local stand-in";
const decisions = [
  {
    key: "create",
    asks: "Exact client and launch settings, isolated test data, a supported sign-in, a known workspace and session creation.",
    evidence: [
      "Client 2.0.15, SHA-256 7e3a8ac9…ab91, signature valid (X Corp.). The build re-hashed it in the measurement above.",
      "The build accepted the form of the sign-in file. That check does not contact the service.",
      "Profile, workspace and test ledger measured just now. The settings file holds exactly the reviewed bytes.",
      "Session creation was observed offline only: signed-in-check, 28 cases, exit 0, " + RUNS + ".",
    ],
    recommend: "pass, if the account and model above are right.",
    unsure: "A real session has never been opened with this sign-in. A model the service does not offer ends the attempt.",
    reference: "Client 7e3a8ac9 signed; build accepted the sign-in form; measurement " + short + "; session creation seen offline only (d36e98e)",
  },
  {
    key: "message",
    asks: "Approved model and destination, the exact synthetic prompt, one Connector dispatch, and client requests within the offline counts under your amendment.",
    evidence: [
      "Your amendment of 22 December 2026, first trial only: a resend after a connection failure and its charges are accepted.",
      "Connector writes the prompt once after an answer, a failed request, a retry report and a stop (tests in the build).",
      "Launcher cases of signed-in-check, " + RUNS + ":",
      "  Answer, and owner Stop: 2 requests each, one recognized turn and one taken to be the title (inferred, not read).",
      "  Server error, unavailable service, empty reply: 1 request each, unread. Closed at the retry report.",
      "  Dropped connection: 2 requests, both unread. The second may repeat the prompt.",
      "  Partial answer, then silence: 2 requests, one recognized turn. Closed at the 30-second turn limit.",
      "  Service never answers: 1 request, unread. Closed at the 30-second turn limit.",
    ],
    recommend: "pass under the amendment. Without the amendment this would be a fail.",
    unsure: "Hosted behavior is unproven by any of this. No case read a repeated prompt. Nothing bounds hosted resends.",
    reference: "Owner amendment 2026-12-22, first trial only; PR 265 d36e98e; launcher cases offline only; hosted unproven; not zero retries",
  },
  {
    key: "cancel",
    asks: "An independent way to cancel a running turn, with a bounded timeout.",
    evidence: [
      "Launcher case, " + RUNS + ": Stop ended the turn as cancelled and the client closed the model request 35 ms later.",
      "Two launcher cases with no Stop: Connector closed the client at the 30-second turn limit, and no request followed.",
    ],
    recommend: "pass, on offline evidence.",
    unsure: "A fast live answer leaves live cancellation unobserved.",
    reference: "signed-in-check launcher cancel and two time-limit cases at d36e98e; offline stand-in only",
  },
  {
    key: "cleanup",
    asks: "Confirmed shutdown of the client, its descendants and pipes, including after a failed start.",
    evidence: [
      "Launcher cases, " + RUNS + ": the client had ended 24 to 33 ms after each failure. The check fails if anything runs after Close.",
      "Revoking the dashboard session, disabling the trial account and replacing its password come after the run. None has happened yet.",
    ],
    recommend: "pass for the local shutdown only.",
    unsure: "Whether the dashboard session can be revoked is known only after the run.",
    reference: "signed-in-check launcher close cases at d36e98e, offline only; no dashboard revocation or account cleanup at review time",
  },
  {
    key: "billing",
    asks: "The account and tenant match, and Provider Managed is admitted and revocable before any effect.",
    evidence: [
      "Provider Managed starts off, needs its own consent in the app, and withdrawing it stops a session (tests in the build).",
      "The account above is the one the build will require at startup. The tenant name is your label, not a verification.",
      "Nothing here verifies who pays. The client's own sign-in answer is not used for that.",
    ],
    recommend: "pass only if you have verified in your own account pages that this account pays and have read its plan and balances. Otherwise fail.",
    unsure: "Which plan pays cannot be established by the helper. No ceiling is guaranteed, and cancelling does not guarantee a refund. Consent in the app comes later and is separate.",
    // No reference is offered: what the reviewer verified is theirs to state.
    reference: null,
  },
];
const results = {};
for (const [index, d] of decisions.entries()) {
  rule();
  console.log("DECISION " + (index + 1) + " OF 5: " + d.key.toUpperCase());
  console.log("  It certifies: " + d.asks);
  console.log("  Evidence:");
  for (const line of d.evidence) console.log("    - " + line);
  console.log("  Recommended: " + d.recommend);
  console.log("  Still uncertain: " + d.unsure);
  const passed = (await askUntil("\nYour verdict for " + d.key + ". Type pass or fail:", (a) => ["pass", "fail"].includes(a.toLowerCase()), "Type pass or fail.")).toLowerCase() === "pass";
  let reference;
  if (passed && d.reference) {
    // The offered text cites completed offline checks only. It states nothing the reviewer did and nothing that comes later.
    console.log("  Evidence reference, kept with the decision (no secrets, at most 200 characters). Press Enter to use:");
    console.log("    " + d.reference);
    reference = await askUntil("Reference:", (a) => a.length <= 200, "At most 200 characters.").then((a) => a || d.reference);
  } else
    reference = await askUntil(
      (passed ? "Your evidence reference for this pass: what you verified, in your words" : "Your reason for the fail") + " (no secrets, 1 to 200 characters):",
      (a) => a.length >= 1 && a.length <= 200,
      "Type 1 to 200 characters.",
    );
  results[d.key] = { passed, evidence: reference };
}

// 7. Confirm and import.
rule();
const reviewer = await askUntil("Your name as the reviewer:", (a) => a.length >= 1 && a.length <= 200, "Type a name of 1 to 200 characters.");
rule();
console.log("SUMMARY");
console.log("  reviewer: " + reviewer + "    model: " + model + "    account: " + principal.account + "    valid until: " + new Date(candidate.expires).toLocaleString());
for (const d of decisions) console.log("  " + d.key.padEnd(8) + (results[d.key].passed ? "PASS" : "FAIL") + "   " + results[d.key].evidence);
if (!Object.values(results).every((r) => r.passed)) console.log("  With a fail recorded, the release cannot be selected and no session can start.");
console.log("\nRecording selects nothing, trusts nothing, enables no billing and starts nothing.");
if ((await ask("Type RECORD to import these five decisions. Anything else stops without recording:")) !== "RECORD") stop("you did not type RECORD.");
const reviewed = { ...draft, reviewedAt: Date.now(), reviewer, results };
writeFileSync(join(folder, "reviewed.json"), JSON.stringify(reviewed, null, 2) + "\n", { flag: "wx" });
const recorded = spawnSync(process.execPath, [tool, "record", join(folder, "reviewed.json")], { encoding: "utf8", env: process.env, windowsHide: true });
rl.close();
if (recorded.status !== 0) {
  // The importer commits to the Registry before it writes the catalog, so a failure does not mean nothing was written.
  console.error("\nThe import did not finish. Some or all of the five decisions MAY already be recorded.");
  console.error((recorded.stderr ?? "").trim());
  console.error("Do not run the review again and do not start a session. Keep this file and tell the agent: " + join(folder, "reviewed.json"));
  console.error("The Registry history has to be inspected, and a fresh review is needed, before anything else.");
  process.exit(2);
}
console.log("\n" + recorded.stdout.trim());
console.log("Files kept in " + folder);
console.log("Next: tell the agent the review is recorded. Do not start a session yet.");
if (rehearsal) console.log("This was a rehearsal with the invented account.");
