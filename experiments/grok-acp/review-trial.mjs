// Review helper for the first supervised Grok trial. Started by: start-trial.cmd review
//
// It builds candidate.json and reviewed.json from what the reviewer types, so nobody edits JSON by hand.
// It decides nothing: every verdict, the reviewer's name and the final RECORD are typed by the person.
// The measurement and the import are done by the reviewed build's own native-qualification.ts.
// It prints no token. From the sign-in file it shows only the account ID, the sign-in type and the expiry.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
  if (!process.stdin.isTTY) console.log(answer ?? "");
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
let login;
try {
  login = JSON.parse(readFileSync(loginFile, "utf8"));
} catch {
  stop("the sign-in file cannot be read.");
}
const entries = Object.entries(login ?? {});
rule();
console.log("SIGN-IN (from the sign-in file; no token is shown)");
for (const [name, entry] of entries) {
  console.log("  entry:    " + name);
  console.log("  account:  " + entry?.user_id);
  console.log("  type:     " + entry?.auth_mode + " via " + entry?.oidc_issuer);
  console.log("  team:     " + ([entry?.team_id, entry?.team_uuid, entry?.tenant_id, entry?.workspace_id].filter((v) => v !== undefined).join(", ") || "none"));
  console.log("  expires:  " + entry?.expires_at);
}
if (entries.length !== 1) stop("the sign-in file must hold exactly one sign-in. It holds " + entries.length + ".");
const tenant = await askUntil(
  "\nYour short name for the account that pays (letters, digits, - and _). Press Enter for personal:",
  (a) => a === "" || /^[A-Za-z0-9_-]{1,128}$/.test(a),
  "Use letters, digits, - and _ only.",
).then((a) => a || "personal");
const principal = grokNativePrincipal(login, tenant);
if (!principal) stop("the reviewed build does not accept this sign-in (unsupported form, a team sign-in, or expired).");
console.log("  The build accepts this sign-in. Account " + principal.account + ", route " + principal.route + ", valid until " + new Date(principal.expires).toLocaleString() + ".");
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
const decisions = [
  {
    key: "create",
    asks: "Exact client and launch settings, isolated test data, a supported sign-in, a known workspace and session creation.",
    evidence: [
      "Client 2.0.15, SHA-256 7e3a8ac9…ab91, signature valid (X Corp.). The build just re-hashed it.",
      "The build accepted the sign-in form above before any attempt is used.",
      "Profile, workspace and test ledger measured just now. Settings file holds exactly the reviewed bytes.",
      "Session creation observed only offline, against a local stand-in (signed-in-check, 28 cases pass).",
    ],
    recommend: "pass, if the account and model above are right.",
    unsure: "A real session has never been opened with this sign-in. A model the service does not offer ends the attempt.",
    reference: "five-decisions.md at d36e98e; client 7e3a8ac9 signed; sign-in form and measurement " + short + " checked by owner",
  },
  {
    key: "message",
    asks: "Approved model and destination, the exact synthetic prompt, one Connector dispatch, client requests within the offline counts under your amendment.",
    evidence: [
      "Your amendment of 22 December 2026, first trial only: a resend after a connection failure and its charges are accepted.",
      "Connector writes the prompt once after an answer, a failure, a retry report and a stop (tests in the build).",
      "Offline launcher cases: answer 2 requests (turn and title); server error 1; dropped connection 2, second unread; no answer 1 or 2, closed at 30 s.",
    ],
    recommend: "pass under the amendment. Without the amendment this would be a fail.",
    unsure: "Hosted behavior is unproven. Whether the second request after a drop repeats the prompt was not read. Nothing bounds hosted resends.",
    reference: "Owner amendment 2026-12-22 (first trial only); PR 265 d36e98e; signed-in-check launcher cases offline; not zero retries",
  },
  {
    key: "cancel",
    asks: "An independent way to cancel a running turn, with a bounded timeout.",
    evidence: [
      "Offline, through the trial's launcher: Stop ended the turn as cancelled and the client closed the model request in about 20 to 35 ms.",
      "With no Stop, Connector closed the client at the 30-second turn limit, with no further request.",
    ],
    recommend: "pass, on offline evidence.",
    unsure: "A fast live answer leaves live cancellation unobserved.",
    reference: "signed-in-check launcher cancel and time-limit cases at d36e98e, offline stand-in only",
  },
  {
    key: "cleanup",
    asks: "Confirmed shutdown of the client, its descendants and pipes, including after a failed start.",
    evidence: [
      "Offline, through the launcher: the client had ended 24 to 36 ms after each failure. The check fails if anything runs after Close.",
      "The trial account is used for this run only and is disabled again afterwards.",
    ],
    recommend: "pass for the local shutdown.",
    unsure: "Revoking the new dashboard session can only be done and checked by you after the run.",
    reference: "signed-in-check launcher close cases at d36e98e; dashboard session revoked by owner after the run",
  },
  {
    key: "billing",
    asks: "The account and tenant match, and Provider Managed is admitted and revocable before any effect.",
    evidence: [
      "Provider Managed starts off, needs its own consent in the app, and withdrawing it stops a session (tests in the build).",
      "The account above is the one the build will require at startup.",
    ],
    recommend: "pass only if you have checked this account's plan and balances today and accept possible charges for one attempt.",
    unsure: "Which plan pays is not settled by anything the client reports. No ceiling is guaranteed, and cancelling does not guarantee a refund.",
    reference: "Owner checked plan and balances today; account matches the sign-in; Provider Managed consent given separately in the app",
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
  const verdict = await askUntil("\nYour verdict for " + d.key + ". Type pass or fail:", (a) => ["pass", "fail"].includes(a.toLowerCase()), "Type pass or fail.");
  console.log("  Evidence reference, kept with the decision (no secrets, at most 200 characters). Press Enter to use:");
  console.log("    " + d.reference);
  const reference = await askUntil("Reference:", (a) => a.length <= 200, "At most 200 characters.").then((a) => a || d.reference);
  results[d.key] = { passed: verdict.toLowerCase() === "pass", evidence: reference };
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
if (recorded.status !== 0) stop("the build refused the import.\n" + (recorded.stderr ?? "").trim() + "\nThe files are in " + folder);
console.log("\n" + recorded.stdout.trim());
console.log("Files kept in " + folder);
console.log("Next: tell the agent the review is recorded. Do not start a session yet.");
