// The frozen pilot's gates for attempts, and the scorer's export. No engine or provider imports, so tests can use
// synthetic logs. Both run-pilot.mjs and mask-answers.mjs export through `scorerExport`, and nothing else does.
import { createHash, randomInt } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Frozen 3 December 2026: the case archive digests, receivers and condition order. */
export const CASES = Object.freeze({
  1: Object.freeze({ sha256: "8f6d3699b350f6542cbc1689d39dc5d3b4d2db0fbac90d151917c4f17dcd4239", receiver: "codex", order: Object.freeze(["A", "B", "C"]) }),
  2: Object.freeze({ sha256: "3650a4536fa565a8f990681816b2e2ece22c8adeaa80bd3cc2cf3ba643688765", receiver: "claude", order: Object.freeze(["B", "C", "A"]) }),
  3: Object.freeze({ sha256: "2482cfc3a22c4f31c4b18f2190ca202970194f6ca0d8938b4627ab2d68c85a01", receiver: "codex", order: Object.freeze(["C", "A", "B"]) }),
  4: Object.freeze({ sha256: "d060affb51155af7fb3f37822a62518d53605303121a80fa6435f51fc5b3a4a8", receiver: "claude", order: Object.freeze(["A", "C", "B"]) }),
});
/** The handoff in B and the marked spans in C each get at most this many UTF-8 bytes. */
export const DERIVED_LIMIT = 4096;
const MEMORY_CALLS = ["memory_search", "memory_read", "memory_propose"];
const CASE_ONLY = new Set(["prepare-B", "A", "B"]);

const PREPARE_C_FAILED = "prepare-C: not a complete in-limit preparation from the other harness";

/**
 * Every gate one case attempt must pass before it can be scored. `runs` are that attempt's log entries in order:
 * exactly prepare-B, prepare-C, then the receivers in the frozen order. Every entry names the same revision and the
 * same harness builds. Returns the reasons it fails; an empty list means valid. A timeout is a valid outcome.
 */
export function attemptErrors(runs, n, mode = "execute") {
  const frozen = CASES[n];
  if (!frozen) return [`unknown case ${n}`];
  const errors = [];
  const preparer = frozen.receiver === "codex" ? "claude" : "codex";
  // Each frozen position by its exact role and condition: preparations carry no condition, receivers no other role.
  const expected = [
    ["prepare-B", undefined],
    ["prepare-C", undefined],
    ...frozen.order.map((c) => ["receive", c]),
  ];
  const sequence = runs.map((r) => [r.role, r.condition]);
  if (sequence.length !== expected.length || expected.some(([role, condition], i) => sequence[i][0] !== role || sequence[i][1] !== condition))
    errors.push(`sequence ${sequence.map(([r, c]) => (c ? `${r}:${c}` : r)).join() || "empty"}, expected ${expected.map(([r, c]) => (c ? `${r}:${c}` : r)).join()}`);
  const identity = (r) => JSON.stringify([r.revision ?? null, r.builds ?? null]);
  if (runs.some((r) => !r.revision || !r.builds?.claude?.sha256 || !r.builds?.codex?.sha256)) errors.push("an entry lacks its revision or harness builds");
  else if (new Set(runs.map(identity)).size !== 1) errors.push("the revision or a harness build changed within the attempt");
  for (const r of runs) {
    if (r.case !== Number(n)) errors.push("entry from another case");
    if (r.mode !== mode) errors.push(`${r.role}: ${r.mode} entry, expected ${mode}`);
    if (r.sourceZipSha256 !== frozen.sha256) errors.push(`${r.role}: archive digest differs from the frozen case`);
    if (r.outcome === "teardown-failure") errors.push(`${r.role}: teardown failure`);
    if (r.creditsStop === true) errors.push(`${r.role}: credit balance unverified or lower`);
    if (r.buildChanged === true) errors.push(`${r.role}: a harness build changed during the task`);
    const role = r.role === "receive" ? r.condition : r.role;
    if (CASE_ONLY.has(role) && MEMORY_CALLS.some((c) => (r.toolCalls?.[c] ?? 0) > 0)) errors.push(`${role}: used memory in a case-only role`);
  }
  const b = runs.find((r) => r.role === "prepare-B");
  // Older logs carry the handoff only as the preparer's answer, which within the limit is the same text.
  const handoff = b ? (b.handoff ?? (b.withinLimit === true ? b.answer : undefined)) : undefined;
  if (
    b &&
    (b.harness !== preparer ||
      b.outcome !== "answer" ||
      b.withinLimit !== true ||
      typeof handoff !== "string" ||
      !handoff.trim() ||
      Buffer.byteLength(handoff, "utf8") !== b.handoffBytes ||
      createHash("sha256").update(handoff).digest("hex") !== b.handoffSha256 ||
      !(b.handoffBytes <= DERIVED_LIMIT))
  )
    errors.push("prepare-B: not a complete, nonblank, in-limit handoff from the other harness matching its recorded size and digest");
  const c = runs.find((r) => r.role === "prepare-C");
  // Only a well-formed record can show a failed preparation: the frozen preparer's own, ended by an answer, the
  // deadline or a refusal, with its marked bytes recorded. Anything else blocks the export outright.
  if (c && c.harness !== preparer) errors.push("prepare-C: from the wrong harness");
  else if (c && (!["answer", "timeout", "refused"].includes(c.outcome) || !Number.isSafeInteger(c.derivedContextBytes) || c.derivedContextBytes < 0))
    errors.push("prepare-C: malformed record");
  else if (c && (c.outcome !== "answer" || c.derivedContextBytes > DERIVED_LIMIT)) errors.push(PREPARE_C_FAILED);
  for (const r of runs.filter((r) => r.role === "receive")) {
    if (r.harness !== frozen.receiver || r.sender !== preparer) errors.push(`${r.condition}: wrong harness`);
    if (r.outcome === "answer" ? typeof r.answer !== "string" || !r.answer.trim() : r.outcome !== "timeout") errors.push(`${r.condition}: outcome ${r.outcome}`);
  }
  return errors;
}

/**
 * Log entries grouped into attempts: one per case per run log. A log written before entries named their revision and
 * builds can carry the coordinator's explicit `label` ({ revision, builds }); it fills only what an entry lacks.
 */
export function attempts(logs) {
  const out = [];
  for (const { log, runs, label } of logs) {
    const labelled = label ? runs.map((r) => ({ ...r, revision: r.revision ?? label.revision, builds: r.builds ?? label.builds })) : runs;
    for (const n of new Set(labelled.map((r) => r.case))) out.push({ log, labelled: !!label, case: n, runs: labelled.filter((r) => r.case === n) });
  }
  return out;
}

/** Explicit references to a condition's material, replaced before scoring. Ordinary words are left alone. */
const MASKS = [
  [/\bhandoff\.md\b/gi, "[packet file]"],
  [/\bhand-?offs?(?: (?:note|file|document|summary))?\b/gi, "[context]"],
  [/\bmemory_(?:search|get_source|propose)\b/gi, "[tool]"],
  [/\b(?:shared|project) memory\b/gi, "[context]"],
  [/\bmemory (?:tools?|search(?:es)?|results?)\b/gi, "[context]"],
  [/\b(?:unverified|marked) (?:observations?|passages?|spans?)\b/gi, "[context]"],
  [/\bobservation candidates?\b/gi, "[context]"],
];
/** Terms the scorer could still read as a condition. A flagged answer needs the coordinator's review before export. */
const RESIDUAL = /\bhand-?off|\bmemory\b|\bobservations?\b|\b(?:another|previous|prior|preparing) agent\b|\bprepared\b|\bmarked\b/gi;

export function maskAnswer(text) {
  let replaced = 0;
  const masked = MASKS.reduce(
    (t, [pattern, label]) =>
      t.replace(pattern, () => {
        replaced++;
        return label;
      }),
    text ?? "",
  );
  return { masked, replaced, residual: [...new Set((masked.match(RESIDUAL) ?? []).map((m) => m.toLowerCase()))] };
}
export const NO_ANSWER = "No answer was returned within the time limit.";

/**
 * The scorer's file, only when exactly one valid attempt exists for every frozen case. `accepted` lists masked IDs whose
 * residual terms the coordinator reviewed by hand. Returns { ok, errors, masked?, mapping? }.
 */
export function scorerExport(logs, { mode = "execute", accepted = [], failedPreparations = [] } = {}) {
  const all = attempts(logs);
  const errors = [];
  const chosen = [];
  // An owner-decided failed condition C preparation: that attempt may fail only the prepare-C gate, and its C answer
  // is then scored as no answer. Every other gate still applies.
  const declared = (a) => failedPreparations.some((f) => f.log === a.log && Number(f.case) === a.case);
  const attemptFailures = (a) => {
    const found = attemptErrors(a.runs, a.case, mode);
    if (!declared(a)) return found;
    if (!found.includes(PREPARE_C_FAILED)) return [...found, "declared a failed preparation, but prepare-C passed its gate"];
    return found.filter((e) => e !== PREPARE_C_FAILED);
  };
  for (const n of Object.keys(CASES).map(Number)) {
    const valid = all.filter((a) => a.case === n && attemptFailures(a).length === 0);
    for (const a of all.filter((a) => a.case === n && !valid.includes(a))) errors.push(`case ${n} in ${a.log}: ${attemptFailures(a).join("; ")}`);
    if (valid.length !== 1) errors.push(`case ${n}: ${valid.length} valid attempts, expected exactly 1`);
    else chosen.push(valid[0]);
  }
  // Every declaration must name the attempt actually used for its case.
  const unused = failedPreparations.filter((f) => !chosen.some((a) => a.log === f.log && a.case === Number(f.case)));
  for (const f of unused) errors.push(`declared failed preparation: case ${f.case} in ${f.log} is not the attempt used`);
  if (unused.length || chosen.length !== Object.keys(CASES).length) return { ok: false, errors };
  const masked = chosen.flatMap((a) =>
    a.runs
      .filter((r) => r.role === "receive")
      .map((r) => {
        const failedPreparation = r.condition === "C" && declared(a);
        return {
          maskedId: r.maskedId,
          case: r.case,
          condition: r.condition,
          log: a.log,
          labelled: a.labelled,
          revision: r.revision,
          builds: r.builds,
          outcome: failedPreparation ? "failed-preparation" : r.outcome,
          ...(failedPreparation && { failedPreparation: true }),
          ...maskAnswer(r.outcome === "answer" && !failedPreparation ? r.answer : NO_ANSWER),
        };
      }),
  );
  // Exactly one answer per case and condition, whatever the logs held.
  const rows = new Set(masked.map((m) => `${m.case} ${m.condition}`));
  if (masked.length !== rows.size || rows.size !== Object.keys(CASES).length * 3 || chosen.some((a) => ["A", "B", "C"].some((c) => !rows.has(`${a.case} ${c}`))))
    return { ok: false, errors: ["the chosen attempts do not give exactly one answer per case and condition"] };
  const flagged = masked.filter((m) => m.residual.length && !accepted.includes(m.maskedId));
  if (flagged.length) return { ok: false, errors: [], review: flagged.map((m) => ({ maskedId: m.maskedId, residual: m.residual })) };
  for (let i = masked.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [masked[i], masked[j]] = [masked[j], masked[i]];
  }
  return {
    ok: true,
    errors: [],
    scorer: masked.map((m) => ({ maskedId: m.maskedId, case: m.case, answer: m.masked })),
    // The coordinator's mapping names where each answer came from: log, revision, builds and any label.
    mapping: masked.map(({ masked: _text, ...rest }) => rest),
  };
}

/** Creates `dir` if needed and refuses it unless its canonical path is outside this checkout, junctions resolved. */
export function outsideCheckout(dir, { create = true } = {}) {
  if (create) mkdirSync(dir, { recursive: true });
  const real = realpathSync.native(resolve(dir));
  const repo = realpathSync.native(fileURLToPath(new URL("../../", import.meta.url))).replace(/[\\/]+$/, "");
  const [r, c] = [real.toLowerCase(), repo.toLowerCase()];
  if (r === c || r.startsWith(c + sep)) throw Error("Pilot material must stay outside this checkout.");
  return real;
}
