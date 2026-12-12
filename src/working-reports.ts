// Shared Working State, increment 3 (docs/working-state-teams.md §6): the structured report an agent may attach to what
// it already sends with report_progress. One schema, report/1, in two forms: a progress report on a note, and a
// completion report on a completion proposal. Each names the task revision it was written against, and a criterion by
// its position, counted from 0, in that revision's acceptance list: never by its text, since two criteria may read the
// same.
//
// Pure functions: no database and no clock. WorkClaims calls them inside the write's transaction, after increment 2's
// own checks and before anything is written, and stores what they return as it is. A report is the agent's own
// account: nothing here records anything as verified, and nothing reads a report to make a decision. A refusal's text
// never repeats what the agent sent.
import {
  COMPLETION_CRITERION_STATUSES,
  PROGRESS_CRITERION_STATUSES,
  REPORT_SCHEMA,
  VERIFICATION_RESULTS,
  type CompletionCriterion,
  type CompletionReport,
  type ProgressReport,
  type TaskEvidence,
} from "./api-types.ts";

export { REPORT_SCHEMA };

/** Every bound on a report. The number of criteria is bounded by the task's own acceptance list. */
export const REPORT_LIMITS = Object.freeze({
  /** Characters: a summary, a progress report's next step, a completion report's limitations. */
  summary: 500,
  next: 500,
  limitations: 500,
  /** Characters: why a criterion is not applicable, a criterion's note, what one verification entry ran. */
  reason: 300,
  criterionNote: 300,
  verificationWhat: 200,
  /** Verification entries in one completion report. */
  verification: 10,
  /** Bytes of a whole report as it is stored: its JSON, in UTF-8. */
  bytes: 8 * 1024,
});

/** A refused report. `code` is the reason recorded with the refused write: `stale-revision` as for a stale proposal. */
export class ReportError extends Error {
  readonly code: "invalid" | "stale-revision";
  constructor(code: "invalid" | "stale-revision", message: string) {
    super(message);
    this.code = code;
  }
}

const invalid = (message: string) => new ReportError("invalid", message);
const absent = (value: unknown): value is null | undefined => value === undefined || value === null;
const among = <T extends string>(values: readonly T[], value: unknown): value is T => (values as readonly unknown[]).includes(value);

/**
 * Agent-reported text, by the one rule increment 2 applies to a note and to an evidence label or reference: a string
 * with something in it, measured as it was sent and kept trimmed. `line` also refuses a line break, as an evidence
 * label does; without it the text may run over several lines, as a note may. Null when the value doesn't qualify: the
 * caller words the refusal.
 */
export function agentText(value: unknown, max: number, line: boolean): string | null {
  if (typeof value !== "string" || !value.trim() || value.length > max || (line && /[\r\n]/.test(value))) return null;
  return value.trim();
}

/** An optional text: left out when absent, refused when it is given and doesn't qualify. */
function optionalText(value: unknown, max: number, line: boolean, refusal: string): string | undefined {
  if (absent(value)) return undefined;
  const text = agentText(value, max, line);
  if (text === null) throw invalid(refusal);
  return text;
}

/** An object with no field outside `known`. The refusal names the fields it may have, never the one it was sent. */
function fieldsOf(raw: unknown, known: readonly string[], refusal: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid(refusal);
  if (Object.keys(raw).some((key) => !known.includes(key))) throw invalid(refusal);
  return raw as Record<string, unknown>;
}

/** A position in a list of `length` entries, counted from 0. */
const isPosition = (value: unknown, length: number): value is number => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) < length;
const positionsIn = (length: number) => (length === 1 ? "here only 0" : `here 0 to ${length - 1}`);

/** The criterion an entry names: a position in the acceptance list of the revision the report was written against. */
function criterionIndex(value: unknown, criteria: number): number {
  if (!isPosition(value, criteria))
    throw invalid(`A criterion's index is its position in the task's acceptance list, counted from 0: ${positionsIn(criteria)}.`);
  return value;
}

/** The revision a report names. One written against another revision than `current` is refused as stale. */
function revisionOf(value: unknown, current: number, stale: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 1) throw invalid("A report names the task revision you read.");
  if (value !== current) throw new ReportError("stale-revision", stale);
  return current;
}

/** The report as it will be stored, refused when its JSON is over the bound. */
function bounded<T extends ProgressReport | CompletionReport>(report: T): T {
  if (Buffer.byteLength(JSON.stringify(report), "utf8") > REPORT_LIMITS.bytes)
    throw invalid(`A report is at most ${REPORT_LIMITS.bytes / 1024} KiB in all. Shorten it.`);
  return report;
}

/**
 * A progress report, checked against the task as it is now: its revision must be the task's, and each criterion it
 * touches a position in the task's acceptance list, named at most once. Returns what is stored with the note.
 */
export function progressReport(raw: unknown, task: { revision: number; acceptance: readonly string[] }): ProgressReport {
  const r = fieldsOf(
    raw,
    ["revision", "summary", "criteria", "next"],
    "A progress report has a revision and a summary, and may have criteria and a next step. It has no other field.",
  );
  const revision = revisionOf(
    r.revision,
    task.revision,
    `The task changed since you read it: it's at revision ${task.revision}. Read it again and write your report against that revision.`,
  );
  const summary = agentText(r.summary, REPORT_LIMITS.summary, false);
  if (summary === null) throw invalid(`A progress report's summary is text of 1 to ${REPORT_LIMITS.summary} characters.`);
  let criteria: ProgressReport["criteria"];
  if (!absent(r.criteria)) {
    if (!Array.isArray(r.criteria)) throw invalid("A progress report's criteria are a list.");
    const seen = new Set<number>();
    // Each entry is a position in the list or refused, and none repeats, so this never runs past the list's length.
    criteria = r.criteria.map((entry) => {
      const refusal = `Each criterion in a progress report has an index and a status: ${PROGRESS_CRITERION_STATUSES.join(" or ")}. It has no other field.`;
      const c = fieldsOf(entry, ["index", "status"], refusal);
      const index = criterionIndex(c.index, task.acceptance.length);
      if (!among(PROGRESS_CRITERION_STATUSES, c.status)) throw invalid(refusal);
      if (seen.has(index)) throw invalid("A progress report names each criterion at most once.");
      seen.add(index);
      return { index, status: c.status };
    });
  }
  const next = optionalText(r.next, REPORT_LIMITS.next, false, `A progress report's next step is text of 1 to ${REPORT_LIMITS.next} characters.`);
  return bounded({ schema: REPORT_SCHEMA, revision, summary, ...(criteria && { criteria }), ...(next !== undefined && { next }) });
}

const REPORT_PROGRESS_INSTEAD = "If a criterion isn't met yet, report progress instead of proposing completion.";

/**
 * A completion report, checked against its own proposal: the revision the proposal names, that revision's acceptance
 * list, and the proposal's evidence links. Every criterion appears exactly once, met or not applicable: there is no
 * value for one that isn't met. A met criterion points into the proposal's evidence by position, so a report adds no
 * link of its own. Returns what is stored with the proposal.
 */
export function completionReport(
  raw: unknown,
  proposal: { revision: number; evidence: readonly TaskEvidence[] },
  acceptance: readonly string[],
): CompletionReport {
  const r = fieldsOf(
    raw,
    ["revision", "criteria", "verification", "limitations", "summary"],
    "A completion report has a revision and criteria, and may have verification, limitations and a summary. It has no other field.",
  );
  const revision = revisionOf(
    r.revision,
    proposal.revision,
    `A completion report is written against the revision its proposal names: here revision ${proposal.revision}. Read the task again and report against that revision.`,
  );
  const everyOnce = (problem: string) =>
    invalid(`A completion report covers every acceptance criterion exactly once, and this one ${problem}. ${REPORT_PROGRESS_INSTEAD}`);
  if (!Array.isArray(r.criteria)) throw invalid("A completion report's criteria are a list, with every acceptance criterion in it exactly once.");
  const seen = new Set<number>();
  // Each entry is a position in the list or refused, and none repeats, so this never runs past the list's length.
  const criteria = r.criteria.map((entry): CompletionCriterion => {
    const c = fieldsOf(
      entry,
      ["index", "status", "evidence", "note", "reason"],
      "Each criterion in a completion report has an index and a status, with evidence when it is met or a reason when it is not-applicable, and may have a note. It has no other field.",
    );
    const index = criterionIndex(c.index, acceptance.length);
    if (!among(COMPLETION_CRITERION_STATUSES, c.status))
      throw invalid(`A completion report marks each criterion ${COMPLETION_CRITERION_STATUSES.join(" or ")}. ${REPORT_PROGRESS_INSTEAD}`);
    if (seen.has(index)) throw everyOnce("repeats one");
    seen.add(index);
    const note = optionalText(c.note, REPORT_LIMITS.criterionNote, true, `A criterion's note is one line of 1 to ${REPORT_LIMITS.criterionNote} characters.`);
    if (c.status === "met") {
      if (!absent(c.reason)) throw invalid("Only a not-applicable criterion has a reason.");
      return { index, status: "met", evidence: evidencePositions(c.evidence, proposal.evidence.length), ...(note !== undefined && { note }) };
    }
    // An empty list is no evidence: it is taken as none, and not kept.
    if (!absent(c.evidence) && !(Array.isArray(c.evidence) && c.evidence.length === 0))
      throw invalid("A not-applicable criterion has a reason and no evidence.");
    const reason = agentText(c.reason, REPORT_LIMITS.reason, true);
    if (reason === null) throw invalid(`A not-applicable criterion needs a reason: one line of 1 to ${REPORT_LIMITS.reason} characters.`);
    return { index, status: "not-applicable", reason, ...(note !== undefined && { note }) };
  });
  if (criteria.length < acceptance.length) throw everyOnce("leaves one out");
  let verification: CompletionReport["verification"];
  if (!absent(r.verification)) {
    if (!Array.isArray(r.verification) || r.verification.length > REPORT_LIMITS.verification)
      throw invalid(`Verification is a list of at most ${REPORT_LIMITS.verification} entries.`);
    verification = r.verification.map((entry) => {
      const refusal = `Each verification entry has what was run, as one line of 1 to ${REPORT_LIMITS.verificationWhat} characters, and a result: ${VERIFICATION_RESULTS.join(", ")}. It has no other field.`;
      const v = fieldsOf(entry, ["what", "result"], refusal);
      const what = agentText(v.what, REPORT_LIMITS.verificationWhat, true);
      if (what === null || !among(VERIFICATION_RESULTS, v.result)) throw invalid(refusal);
      return { what, result: v.result };
    });
  }
  const limitations = optionalText(r.limitations, REPORT_LIMITS.limitations, false, `Limitations are text of 1 to ${REPORT_LIMITS.limitations} characters.`);
  const summary = optionalText(r.summary, REPORT_LIMITS.summary, false, `A completion report's summary is text of 1 to ${REPORT_LIMITS.summary} characters.`);
  return bounded({
    schema: REPORT_SCHEMA,
    revision,
    criteria,
    ...(verification && { verification }),
    ...(limitations !== undefined && { limitations }),
    ...(summary !== undefined && { summary }),
  });
}

/** What supports a met criterion: one or more positions in the proposal's own evidence list, each once. */
function evidencePositions(value: unknown, links: number): number[] {
  const refusal = `A met criterion lists its evidence: one or more positions in this proposal's evidence list, counted from 0 (${positionsIn(links)}), each once.`;
  if (!Array.isArray(value) || value.length === 0 || value.length > links) throw invalid(refusal);
  if (value.some((p) => !isPosition(p, links)) || new Set(value).size !== value.length) throw invalid(refusal);
  return [...(value as number[])];
}

/**
 * A stored report, as the views return it: the report when it is of the schema this version reads, otherwise null.
 * A report of another schema is left out, never guessed at.
 */
export function storedReport<T extends ProgressReport | CompletionReport>(json: string | null): T | null {
  if (json === null) return null;
  const parsed = JSON.parse(json) as { schema?: unknown };
  return parsed.schema === REPORT_SCHEMA ? (parsed as T) : null;
}
