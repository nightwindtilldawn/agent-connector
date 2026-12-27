// One sitting in which a person reviews the session types of an installed client and types each decision.
// The setup tools of the clients share it. A tool supplies its own folders, questions and wording.
//
// Nothing here starts a client, selects a release or trusts anything. The measurement and the record are
// done by src/native-qualification.ts of this checkout.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

const REPO = resolve(import.meta.dirname, "..", "..");
const source = (file) => import(pathToFileURL(join(REPO, "src", file)).href);

/** What a sitting leaves next to the setup's folders. A rehearsal has files of its own and never reads or removes the owner's. */
export function reviewFiles(root, rehearsal) {
  return {
    // Left by a review whose import ended with an error. The next review waits until the owner has checked what was recorded.
    unreconciled: join(root, rehearsal ? "rehearsal-unreconciled.json" : "review-unreconciled.json"),
    // Held from the last look at that marker until the imports end, so two reviews cannot clear each other's warning.
    recording: join(root, rehearsal ? "rehearsal-recording.sqlite" : "review-recording.sqlite"),
  };
}

/** The offline part of an operation's evidence. The text says that no live run was checked. */
export const offlineEvidence = (kind, op, offline) =>
  (op === "collaboration" ? "Accepts agent-started paid turns. " : "") + "Offline: " + offline + ". Live run not checked in this review.";

/** Typed lines in one queue, so piped rehearsal answers are not lost between questions. */
export function typedLines(stop, nothing = "Nothing was recorded.") {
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
    if (answer === null) stop("the input ended. " + nothing);
    if (answer.trim().toLowerCase() === "stop") stop("you typed stop. " + nothing);
    return answer.trim();
  };
  const askUntil = async (question, valid, hint) => {
    for (;;) {
      const answer = await ask(question);
      if (valid(answer)) return answer;
      console.log("  " + hint);
    }
  };
  return { ask, askUntil, close: () => rl.close() };
}

/**
 * @param sitting
 *   client      the client as the owner knows it
 *   place       where its releases are chosen in the app
 *   policy      its NativePolicy
 *   kinds       per session type: title, what, offline (the check that covers each operation)
 *   asked       the session types named on the command line
 *   reconciled  whether the owner says an earlier unfinished import was checked
 *   ready       stops the tool when something is missing
 *   begin       asks what only this client needs and gives { binding, firstExchange, unchanged }
 *   covers      prints what the review covers
 *   billing     what the owner accepts about charges
 *   next        prints what to do afterwards
 */
export async function reviewSitting(sitting) {
  const { client, place, policy, kinds: KINDS, asked, root, rehearsal, appRunning, dataDir, stop } = sitting;
  const { unreconciled: UNRECONCILED, recording: RECORDING } = reviewFiles(root, rehearsal);
  const markerNow = () => (existsSync(UNRECONCILED) ? readFileSync(UNRECONCILED, "utf8") : null);
  if (!rehearsal && (!process.stdin.isTTY || !process.stdout.isTTY)) stop("the review needs a person at this window. Piped or redirected input is refused.");
  if (appRunning) stop("Agent Connector is running. Quit it from its tray icon, run this again, then start it again.");
  if (!existsSync(join(dataDir, "ledger.db"))) stop("Agent Connector has not been started on this computer yet.");
  sitting.ready();
  // The warning this sitting saw when it began. Only that one can be reconciled by it.
  const seenMarker = markerNow();
  if (seenMarker !== null) {
    if (!sitting.reconciled)
      stop(
        "an earlier review's import ended with an error, so some of its decisions may or may not be recorded.\n" +
          "Start Agent Connector and look at " + place + ": a session type that is offered there was recorded.\n" +
          "Details: " +
          UNRECONCILED +
          "\nWhen you have checked, quit Agent Connector and add --reconciled to this command.",
      );
    // The marker stays until this sitting is confirmed with RECORD: a review that stops earlier leaves the warning in place.
  }
  for (const kind of asked) if (!KINDS[kind]) stop("unknown session type: " + kind + ". Use owner, coding or collaboration.");
  const kinds = asked.length ? asked : Object.keys(KINDS);
  const { ask, askUntil, close } = typedLines(stop);
  const rule = () => console.log("\n" + "-".repeat(78));

  console.log("\nReview of " + client + " session types. It records what you type and decides nothing. Type stop to end.");
  if (rehearsal) console.log("REHEARSAL: an invented account and a stand-in client. Whatever is recorded is labelled a rehearsal, not an owner decision.");

  const { binding, firstExchange, unchanged } = await sitting.begin({ ask, askUntil, rule });
  const { model } = binding;
  const reviewer = rehearsal ? "rehearsal" : await askUntil("Your name, kept with the review:", (a) => a.length > 0 && a.length <= 60, "Type a name of up to 60 characters.");
  const folder = join(root, "reviews", new Date().toISOString().replace(/[:.]/g, "-"));
  mkdirSync(folder, { recursive: true });
  const tool = join(REPO, "src", "native-qualification.ts");
  const run = (...rest) => spawnSync(process.execPath, [tool, ...rest], { encoding: "utf8", env: process.env, windowsHide: true });
  const measure = (name, expires, kind) => {
    const file = join(folder, name);
    writeFileSync(file, JSON.stringify({ ...binding, expires }, null, 2) + "\n", { flag: "wx" });
    const prepared = run("prepare", file, kind, "--provider", policy.provider);
    if (prepared.status !== 0) stop("the product refused to measure this setup for " + kind + ".\n" + (prepared.stderr ?? "").trim() + "\nNothing was recorded.");
    const draft = JSON.parse(prepared.stdout);
    if (draft.protocol !== policy.protocol || draft.mode !== kind || !/^[0-9a-f]{64}$/.test(draft.id) || draft.release.model !== model || draft.release.account !== binding.account)
      stop("unexpected measurement. Nothing was recorded.");
    return draft;
  };
  // One release per client, sign-in, folders, model and account. While a review of exactly this setup is current, the
  // product accepts further decisions only under that review's expiry, so it is found before any question is asked.
  const { catalogAt, catalogPath } = await source("native-releases.ts");
  const { conversationMaxAge } = await source("native-policy.ts");
  const fresh = Date.now() + conversationMaxAge - 3_600_000;
  const subject = policy.subject(measure("probe.json", fresh, kinds[0]).release);
  let current;
  try {
    current = catalogAt(catalogPath(dataDir, policy), policy).find((r) => r.expires > Date.now() && policy.subject(r) === subject);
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
  sitting.covers({ binding, until: new Date(expires).toLocaleString() + (current ? "  (the current review's time)" : "") });

  const date = new Date().toISOString().slice(0, 10);
  const who = rehearsal ? "REHEARSAL " + date + ", no owner decision. " : "Owner in person " + date + ". ";
  // The texts carry no model name, so their length is the same for every model. The record itself is bound to the model.
  const evidenceFor = (kind, op) => {
    if (op === "billing") return who + sitting.billing;
    const offline = KINDS[kind].offline[op];
    if (!offline) stop("the product asks for an operation this tool has no evidence for: " + op + ". Nothing was recorded.");
    return who + offlineEvidence(kind, op, offline);
  };
  const reviews = [];
  for (const kind of kinds) {
    const { title, what } = KINDS[kind];
    const draft = measure("candidate-" + kind + ".json", expires, kind);
    if (policy.subject(draft.release) !== subject) stop("the setup changed during the review. Start again. Nothing was recorded.");
    const results = Object.fromEntries(Object.keys(draft.results).map((op) => [op, { passed: true, evidence: evidenceFor(kind, op) }]));
    for (const [op, result] of Object.entries(results)) if (result.evidence.length > 200) stop("the record for " + op + " would be too long. Nothing was recorded.");
    rule();
    console.log(title);
    console.log("  " + what);
    console.log("  What would be recorded:");
    for (const [op, result] of Object.entries(results)) console.log("    " + op + ": " + result.evidence);
    const answer = await askUntil("Type pass to record these for this session type, or skip:", (a) => ["pass", "skip"].includes(a.toLowerCase()), "Type pass or skip.");
    if (answer.toLowerCase() !== "pass") continue;
    if ((kind === "collaboration" || kind === "team") && (await ask("Approved agents will be able to start turns that can be charged, without you sending anything. Type peers to accept that:")).toLowerCase() !== "peers") {
      console.log("  Not accepted. Collaboration is skipped.");
      continue;
    }
    reviews.push({ kind, report: { ...draft, firstExchange, reviewedAt: 0, reviewer, results } });
  }
  const changed = unchanged();
  if (changed) stop(changed + " changed during the review. Start again. Nothing was recorded.");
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
        "\nCheck " + place + " as described there, then run the review with --reconciled.",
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
    console.log("\nDo not repeat the review yet. Start Agent Connector and look at " + place + ": a session type");
    console.log("that is offered there was recorded. Then quit it and run the review with --reconciled for what is missing.");
    close();
    process.exit(2);
  }
  close();
  console.log("\nReview files: " + folder);
  sitting.next();
}
