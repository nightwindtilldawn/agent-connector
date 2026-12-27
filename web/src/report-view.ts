// What a task card says about a structured report (web/src/ReportView.tsx renders it): kept apart from the component
// so the pairing rule is testable. A report (report/1, docs/working-state-teams.md §6) is the agent's own account, and
// names each criterion by its position in the acceptance list of the task revision it was written against. So a
// status is paired only with the matching revision's text, from the task or its saved history. If the text is
// unavailable, the card names criteria by position within the report's revision. Nothing here adds to a report or checks what it says. A value that isn't a report this version
// reads, whatever it is typed as, gets no view at all: the card then shows no report, and never fails on one.
import type { BoardTask, CompletionReport, NoteView, ProgressReport, TaskEvidence, ReviewView, ProposalView } from "../../src/api-types.ts";
import { isCompletionReport, isProgressReport } from "../../src/working-reports.ts";

/** What the card needs of the task a report is shown on: a revision and its own acceptance list. */
export interface ReportedTask {
  revision: number;
  acceptance: string[];
}

/** A missing earlier revision stays unavailable. Never substitute the task's latest criteria. */
export function criteriaAt(task: BoardTask, revision: number): string[] | null {
  const confirmed = task.context?.confirmed;
  if (confirmed?.revision === revision) return confirmed.snapshot;
  return revision === task.revision ? task.acceptance : (task.context?.criteriaByRevision?.[revision] ?? null);
}

export function reportTarget(task: BoardTask, revision: number): ReportedTask {
  const acceptance = criteriaAt(task, revision);
  // ReportView names criteria by position when the requested revision differs from the task.
  return acceptance ? { revision, acceptance } : { revision: task.revision, acceptance: [] };
}

/** Notes with something to read. A completion proposal sent without a note is stored as a note with nothing in it. */
export const readableNotes = (notes: readonly NoteView[]) => notes.filter((n) => n.text || n.progress || n.report);

export function matchesProposal(task: BoardTask, p: Pick<ProposalView, "id" | "claim" | "revision">, r: ReviewView) {
  return task.id === r.task && p.id === r.proposal && p.claim === r.claim && p.revision === r.revision;
}

/** An open or ended attempt has no findings, even if the body is inconsistent. */
export function verdictBody(r: ReviewView) {
  return (r.state === "approved" || r.state === "changes-requested") && r.counts !== null && r.review?.verdict === r.state ? r.review : null;
}

export function findingCriterion(task: BoardTask, r: ReviewView, index: number) {
  const position = "Criterion " + (index + 1) + " of revision " + r.revision;
  const text = criteriaAt(task, r.revision)?.[index];
  return text === undefined ? position + " · text unavailable" : position + " · " + text;
}

export interface ReportLine {
  /** The criterion's position in its revision's acceptance list, counted from 0. */
  index: number;
  /** The criterion as the card names it: its text at the report's revision, or its position when the task moved on. */
  criterion: string;
  status: string;
  /** For a met criterion of a completion report: the proposal's evidence links it points to, each with its position. */
  evidence: Array<TaskEvidence & { position: number }>;
  reason: string | null;
  note: string | null;
}

export interface ReportView {
  /** How the card introduces the report: always as what the agent reports. */
  heading: string;
  /** Set when the task is no longer at the revision the report was written against. */
  movedOn: string | null;
  summary: string | null;
  criteria: ReportLine[];
  next: string | null;
  /** What the agent says it ran, in the report's order. Two entries may read the same, so each keeps its position. */
  verification: Array<{ position: number; what: string; result: string; scope?: string }>;
  limitations: string | null;
}

/** A status or result as the card words it. */
const worded = (value: string) => value.replaceAll("-", " ");

export function verificationLines(checks: CompletionReport["verification"]): ReportView["verification"] {
  return (checks ?? []).map((v, position) => {
    const scope = v.exploratory ? "Exploratory" : v.criterion !== undefined ? "Criterion " + (v.criterion + 1) : null;
    return { position, what: v.what, result: worded(v.result), ...(scope && { scope }) };
  });
}
/** Criteria in the acceptance list's order, however the agent ordered them. */
const inListOrder = <T extends { index: number }>(criteria: readonly T[]) => [...criteria].sort((a, b) => a.index - b.index);

/** Whether the task is still at the revision a report was written against, so its criteria can be shown by their text. */
export const reportIsCurrent = (report: { revision: number }, task: ReportedTask) => report.revision === task.revision;

function movedOn(report: { revision: number }, task: ReportedTask): string | null {
  if (reportIsCurrent(report, task)) return null;
  return `Written against revision ${report.revision}. The task is now at revision ${task.revision}, so its criteria are named here by their position in revision ${report.revision}, not by their current text.`;
}

/**
 * A criterion by its text while the task is at the report's revision; otherwise by its position, counted from 1 for a
 * reader. When another criterion of the list reads the same, the text alone doesn't say which one is meant, so its
 * position is shown with it.
 */
function criterionOf(index: number, report: { revision: number }, task: ReportedTask): string {
  const text = reportIsCurrent(report, task) ? task.acceptance[index] : undefined;
  if (text === undefined) return `Criterion ${index + 1} of revision ${report.revision}`;
  const readsTheSame = task.acceptance.filter((other) => other === text).length > 1;
  return readsTheSame ? `${text} (criterion ${index + 1} of ${task.acceptance.length})` : text;
}

/** A note's progress report, as the card shows it, or null when it isn't a report this version reads. */
export function progressReportView(report: ProgressReport, task: ReportedTask): ReportView | null {
  if (!isProgressReport(report)) return null;
  return {
    heading: `The agent's progress report, at revision ${report.revision}:`,
    movedOn: movedOn(report, task),
    summary: report.summary,
    criteria: inListOrder(report.criteria ?? []).map((c) => ({
      index: c.index,
      criterion: criterionOf(c.index, report, task),
      status: worded(c.status),
      evidence: [],
      reason: null,
      note: null,
    })),
    next: report.next ?? null,
    verification: [],
    limitations: null,
  };
}

/**
 * A proposal's completion report, as the card shows it, or null when it isn't a report this version reads. `evidence`
 * is the proposal's own list, which the report points into.
 */
export function completionReportView(report: CompletionReport, task: ReportedTask, evidence: TaskEvidence[]): ReportView | null {
  if (!isCompletionReport(report)) return null;
  return {
    heading: `The agent's completion report, at revision ${report.revision}:`,
    movedOn: movedOn(report, task),
    summary: report.summary ?? null,
    criteria: inListOrder(report.criteria).map((c) => ({
      index: c.index,
      criterion: criterionOf(c.index, report, task),
      status: worded(c.status),
      evidence: c.status === "met" ? c.evidence.flatMap((position) => (evidence[position] ? [{ ...evidence[position], position }] : [])) : [],
      reason: c.status === "not-applicable" ? c.reason : null,
      note: c.note ?? null,
    })),
    next: null,
    verification: verificationLines(report.verification),
    limitations: report.limitations ?? null,
  };
}
