// Shared Working State, increment 3 (docs/working-state-teams.md §6): the structured report an agent may attach to what
// it already sends with report_progress. One schema, report/1, in two forms: a progress report on a note, and a
// completion report on a completion proposal. Each names the task revision it was written against, and a criterion by
// its position, counted from 0, in that revision's acceptance list: never by its text, since two criteria may read the
// same.
//
// Pure functions: no database and no clock. WorkClaims calls them inside the write's transaction, after increment 2's
// own checks and before anything is written, and stores what they return as it is. A report is the agent's own
// account. Team can hold a contradictory proposal, but nothing here records anything as verified. A refusal's text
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

/**
 * Every bound on a report. The number of criteria is bounded by the task's own acceptance list. A text's characters
 * are counted as JSON Schema counts them, one per Unicode code point, so the engine and the `maxLength` the tool
 * advertises agree: 500 emoji are a 500-character summary.
 */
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

/** Whether a text has at most `max` characters, one per code point: a pair of surrogates is one character. */
function withinCharacters(text: string, max: number): boolean {
  // Every character is one or two UTF-16 units, so most texts are settled by their length alone.
  if (text.length <= max) return true;
  if (text.length > 2 * max) return false;
  let characters = 0;
  for (let i = 0; i < text.length; i += (text.codePointAt(i) as number) > 0xffff ? 2 : 1) if (++characters > max) return false;
  return true;
}

/**
 * A report's own text: the same rule as `agentText`, with its length counted in characters (REPORT_LIMITS) instead of
 * UTF-16 units. A note and an evidence link keep increment 2's measure; only a report's fields are measured this way.
 */
export function reportText(value: unknown, max: number, line: boolean): string | null {
  if (typeof value !== "string" || !withinCharacters(value, max)) return null;
  return agentText(value, Number.POSITIVE_INFINITY, line);
}

/** An optional text: left out when absent, refused when it is given and doesn't qualify. */
function optionalText(value: unknown, max: number, line: boolean, refusal: string): string | undefined {
  if (absent(value)) return undefined;
  const text = reportText(value, max, line);
  if (text === null) throw invalid(refusal);
  return text;
}

/** An object with no field outside `known`. The refusal names the fields it may have, never the one it was sent. */
function fieldsOf(raw: unknown, known: readonly string[], refusal: string): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalid(refusal);
  if (Object.keys(raw).some((key) => !known.includes(key))) throw invalid(refusal);
  return raw as Record<string, unknown>;
}

/**
 * Every entry of a list a caller sent, checked in order. A position the list leaves empty is an entry too, and is
 * checked as the undefined value it reads as: `map` would pass over it, and the list would count as complete.
 */
const entriesOf = <T>(list: readonly unknown[], check: (entry: unknown) => T): T[] => Array.from(list, check);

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
  if (new TextEncoder().encode(JSON.stringify(report)).length > REPORT_LIMITS.bytes)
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
  const summary = reportText(r.summary, REPORT_LIMITS.summary, false);
  if (summary === null) throw invalid(`A progress report's summary is text of 1 to ${REPORT_LIMITS.summary} characters.`);
  let criteria: ProgressReport["criteria"];
  if (!absent(r.criteria)) {
    if (!Array.isArray(r.criteria)) throw invalid("A progress report's criteria are a list.");
    // A longer list names a criterion twice or one the task doesn't have: this check refuses it without reading an entry.
    if (r.criteria.length > task.acceptance.length)
      throw invalid(`A progress report names each criterion at most once, so at most as many as the task has: here ${task.acceptance.length}.`);
    const seen = new Set<number>();
    criteria = entriesOf(r.criteria, (entry) => {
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
  // A longer list repeats a criterion or names one the task doesn't have: this check refuses it without reading an entry.
  if (r.criteria.length > acceptance.length) throw everyOnce("lists more criteria than the task has");
  const seen = new Set<number>();
  const criteria = entriesOf(r.criteria, (entry): CompletionCriterion => {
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
    const reason = reportText(c.reason, REPORT_LIMITS.reason, true);
    if (reason === null) throw invalid(`A not-applicable criterion needs a reason: one line of 1 to ${REPORT_LIMITS.reason} characters.`);
    return { index, status: "not-applicable", reason, ...(note !== undefined && { note }) };
  });
  if (criteria.length < acceptance.length) throw everyOnce("leaves one out");
  let verification: CompletionReport["verification"];
  if (!absent(r.verification)) {
    if (!Array.isArray(r.verification) || r.verification.length > REPORT_LIMITS.verification)
      throw invalid(`Verification is a list of at most ${REPORT_LIMITS.verification} entries.`);
    verification = entriesOf(r.verification, (entry) => {
      const refusal = `Each verification entry needs what (one line of up to ${REPORT_LIMITS.verificationWhat} characters), result (${VERIFICATION_RESULTS.join(", ")}), optionally criterion or exploratory and no other field.`;
      const v = fieldsOf(entry, ["what", "result", "criterion", "exploratory"], refusal);
      const what = reportText(v.what, REPORT_LIMITS.verificationWhat, true);
      if (what === null || !among(VERIFICATION_RESULTS, v.result)) throw invalid(refusal);
      const criterion = Object.hasOwn(v, "criterion") ? criterionIndex(v.criterion, acceptance.length) : undefined;
      const exploratory = Object.hasOwn(v, "exploratory") ? v.exploratory : undefined;
      if (exploratory !== undefined && exploratory !== true) throw invalid("For an unrelated check set exploratory to true. Otherwise leave it out.");
      if (exploratory && criterion !== undefined) throw invalid("An exploratory check cannot name an acceptance criterion.");
      return { what, result: v.result, ...(criterion !== undefined && { criterion }), ...(exploratory && { exploratory: true as const }) };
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

/** A pass in the same proposal cannot cancel a reported failure, including an old unscoped one. */
export const failedAcceptance = (report: CompletionReport) => report.verification?.some((v) => v.result === "failed" && v.exploratory !== true) ?? false;

/** What supports a met criterion: one or more positions in the proposal's own evidence list, each once. */
function evidencePositions(value: unknown, links: number): number[] {
  const refusal = `A met criterion lists its evidence: one or more positions in this proposal's evidence list, counted from 0 (${positionsIn(links)}), each once.`;
  if (!Array.isArray(value) || value.length === 0 || value.length > links) throw invalid(refusal);
  const positions = entriesOf(value, (position) => {
    if (!isPosition(position, links)) throw invalid(refusal);
    return position;
  });
  if (new Set(positions).size !== positions.length) throw invalid(refusal);
  return positions;
}

// ---- reading a report back ----
//
// A stored report is returned to the views, and shown on a card, only when it is one this version reads: of this
// schema, with every field of the type and shape the checks above write, and nothing that no write could have stored
// whatever the task: a blank text, a criterion named twice, a met criterion with no evidence or with one link twice, a
// not-applicable one with no reason. Anything else is left out, never guessed at, so a record this code didn't write
// can't break the board. These need no task. They don't check the bounds, which may change, or a position's range,
// which belongs to the task's revision: the card names a position the task doesn't have by its number. The card uses
// the same two tests (web/src/report-view.ts), so nothing here may need Node.

const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const onlyFields = (value: Record<string, unknown>, known: readonly string[]) => Object.keys(value).every((key) => known.includes(key));
const isCount = (value: unknown, least: number): value is number => Number.isSafeInteger(value) && (value as number) >= least;
/** Text as the checks store it: with something in it. */
const isText = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const isOptional = <T>(value: unknown, is: (value: unknown) => value is T): value is T | undefined => value === undefined || is(value);
/** A list whose every position holds an entry that passes. */
const isList = <T>(value: unknown, is: (entry: unknown) => entry is T): value is T[] => Array.isArray(value) && Array.from(value).every(is);
const distinct = (positions: readonly number[]) => new Set(positions).size === positions.length;
/** An object of this schema with no field outside `known`. */
const ofSchema = (value: unknown, known: readonly string[]): value is Record<string, unknown> =>
  isObject(value) && value.schema === REPORT_SCHEMA && onlyFields(value, known);

const isProgressCriterion = (c: unknown): c is NonNullable<ProgressReport["criteria"]>[number] =>
  isObject(c) && onlyFields(c, ["index", "status"]) && isCount(c.index, 0) && among(PROGRESS_CRITERION_STATUSES, c.status);

function isCompletionCriterion(c: unknown): c is CompletionCriterion {
  if (!isObject(c) || !isCount(c.index, 0) || !isOptional(c.note, isText)) return false;
  if (c.status === "met") {
    if (!onlyFields(c, ["index", "status", "evidence", "note"]) || !isList(c.evidence, (p): p is number => isCount(p, 0))) return false;
    return c.evidence.length > 0 && distinct(c.evidence);
  }
  return c.status === "not-applicable" && onlyFields(c, ["index", "status", "reason", "note"]) && isText(c.reason);
}

const isVerification = (v: unknown): v is NonNullable<CompletionReport["verification"]>[number] =>
  isObject(v) &&
  onlyFields(v, ["what", "result", "criterion", "exploratory"]) &&
  isText(v.what) &&
  among(VERIFICATION_RESULTS, v.result) &&
  (v.exploratory === undefined || v.exploratory === true) &&
  (v.criterion === undefined || (!v.exploratory && isCount(v.criterion, 0)));

/** Whether a value is a progress report as this version writes one. */
export function isProgressReport(value: unknown): value is ProgressReport {
  if (!ofSchema(value, ["schema", "revision", "summary", "criteria", "next"])) return false;
  if (!isCount(value.revision, 1) || !isText(value.summary) || !isOptional(value.next, isText)) return false;
  if (value.criteria === undefined) return true;
  return isList(value.criteria, isProgressCriterion) && distinct(value.criteria.map((c) => c.index));
}

/** Whether a value is a completion report as this version writes one. */
export function isCompletionReport(value: unknown): value is CompletionReport {
  if (!ofSchema(value, ["schema", "revision", "criteria", "verification", "limitations", "summary"])) return false;
  if (!isCount(value.revision, 1) || !isList(value.criteria, isCompletionCriterion) || !distinct(value.criteria.map((c) => c.index))) return false;
  if (value.verification !== undefined && !isList(value.verification, isVerification)) return false;
  return isOptional(value.limitations, isText) && isOptional(value.summary, isText);
}

/** A stored column's JSON, or undefined when there is none or it doesn't parse. */
function parsed(json: string | null): unknown {
  if (json === null) return undefined;
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

/** The progress report stored with a note, when it is one this version reads; otherwise null. */
export function storedProgressReport(json: string | null): ProgressReport | null {
  const value = parsed(json);
  return isProgressReport(value) ? value : null;
}

/** The completion report stored with a proposal, when it is one this version reads; otherwise null. */
export function storedCompletionReport(json: string | null): CompletionReport | null {
  const value = parsed(json);
  return isCompletionReport(value) ? value : null;
}
