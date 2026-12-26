// What the sessions of a team run sent about its tasks, for the owner's Team page (docs/team.md, "The Team page"):
// every note with something to read, every completion proposal and every verdict, over every claim a task had; and the
// latest word on each acceptance criterion. The board lists only the newest notes of a claim (src/working-claims.ts):
// a page about a whole run would lose a report as soon as a few notes came after it. Reads only, and everything read
// is agent-reported.
import type { CriterionWord, TaskEvidence, TeamUpdate, TeamUpdates } from "./api-types.ts";
import type { Db } from "./db.ts";
import { storedCompletionReport, storedProgressReport } from "./working-reports.ts";
import { storedReview } from "./working-reviews.ts";

/**
 * What was sent last is told by its place in the ledger, never by its time: two can have the same one, and the computer's
 * clock can be set back. Its place is that of the event written with it (work_events.seq): a call that reports and isn't
 * refused leaves one, in the order of the claim's notes, and a proposal and a verdict each name theirs. `tasks`: a query
 * for the ids of the tasks concerned.
 */
const noteEvents = (tasks: string) =>
  `SELECT claim, seq AS event, row_number() OVER (PARTITION BY claim ORDER BY seq) AS note FROM work_events
    WHERE task IN (${tasks}) AND action = 'report' AND outcome <> 'refused'`;
const proposalEvent = "(SELECT min(e.seq) FROM work_events e WHERE e.task = p.task AND e.action = 'propose' AND e.proposal = p.id)";
const verdictEvent = "(SELECT min(e.seq) FROM work_events e WHERE e.review = r.id AND e.action = 'review-verdict')";

/**
 * For each of a revision's criteria, the last report that says something of it, by whichever session: a progress
 * report, or a proposal's. A report names criteria by position in its own revision, so no other revision's counts.
 */
export function latestWords(db: Db, task: string, revision: number, criteria: number): Array<CriterionWord | null> {
  const words: Array<CriterionWord | null> = Array.from({ length: criteria }, () => null);
  const reports = db
    .prepare(
      `WITH written AS (${noteEvents(":task")})
       SELECT w.event, n.at, 0 AS completes, c.session, n.report FROM work_claims c JOIN work_claim_notes n ON n.claim = c.id
         LEFT JOIN written w ON w.claim = n.claim AND w.note = n.seq
        WHERE c.task = :task AND n.report IS NOT NULL
       UNION ALL
       SELECT ${proposalEvent}, p.at, 1, c.session, p.report FROM work_proposals p JOIN work_claims c ON c.id = p.claim
        WHERE p.task = :task AND p.report IS NOT NULL
       ORDER BY 1`,
    )
    .all({ task }) as Array<{ at: number; completes: number; session: string; report: string }>;
  for (const r of reports) {
    const report = r.completes ? storedCompletionReport(r.report) : storedProgressReport(r.report);
    if (report?.revision !== revision) continue;
    for (const c of report.criteria ?? []) if (c.index in words) words[c.index] = { status: c.status, session: r.session, at: Number(r.at) };
  }
  return words;
}

/** The newest `limit` updates of a run's tasks, oldest first, and how many came before them. */
export const runUpdates = (db: Db, run: string, limit: number, criteriaAt: (task: string, revision: number) => string[] | null): TeamUpdates =>
  updatesOf(db, { run }, limit, criteriaAt);

/** The same for a project's tasks that no run has or had: what its independent sessions sent is read the same way. */
export function updatesOf(
  db: Db,
  of: { run: string } | { project: string },
  limit: number,
  criteriaAt: (task: string, revision: number) => string[] | null,
): TeamUpdates {
  const [tasks, id] =
    "run" in of
      ? ["SELECT task FROM team_run_tasks WHERE run = :id", of.run]
      : ["SELECT id AS task FROM work_tasks WHERE json_extract(body, '$.project') = :id AND id NOT IN (SELECT task FROM team_run_tasks)", of.project];
  const rows = db
    .prepare(
      `WITH tasks AS (${tasks}),
            written AS (${noteEvents("SELECT task FROM tasks")}),
            sent AS (
              SELECT 0 AS place, n.claim || ':' || n.seq AS id, n.at, c.session, c.task, w.event, n.progress AS did,
                     n.text, n.blocker, n.report AS body, NULL AS evidence
                FROM work_claims c JOIN work_claim_notes n ON n.claim = c.id
                LEFT JOIN written w ON w.claim = n.claim AND w.note = n.seq
               WHERE c.task IN tasks AND (n.text IS NOT NULL OR n.report IS NOT NULL OR n.progress = 'blocked')
              UNION ALL
              SELECT 1, p.id, p.at, c.session, p.task, ${proposalEvent}, NULL, NULL, NULL, p.report, p.evidence
                FROM work_proposals p JOIN work_claims c ON c.id = p.claim WHERE p.task IN tasks
              UNION ALL
              SELECT 2, r.id, r.verdict_at, r.session, r.task, ${verdictEvent}, r.state, NULL, NULL, r.review, NULL
                FROM work_reviews r WHERE r.task IN tasks AND r.review IS NOT NULL)
       SELECT *, count(*) OVER () AS total FROM sent ORDER BY event DESC LIMIT :limit`,
    )
    .all({ id, limit }) as Array<{
    place: number;
    id: string;
    at: number;
    session: string;
    task: string;
    did: string | null;
    text: string | null;
    blocker: string | null;
    body: string | null;
    evidence: string | null;
    total: number;
  }>;
  const updates = rows.reverse().map((r): TeamUpdate => {
    const of = { at: Number(r.at), session: r.session, task: r.task };
    if (r.place === 2) {
      const review = storedReview(r.body);
      return {
        ...of,
        id: `review:${r.id}`,
        did: r.did === "approved" ? "approved" : "changes-requested",
        summary: review?.summary ?? null,
        text: review?.findings.map((f) => f.text).join("\n") || null,
        report: null,
      };
    }
    const proposed = r.place === 1;
    const evidence = proposed ? (JSON.parse(r.evidence ?? "[]") as TaskEvidence[]) : [];
    const progress = proposed ? null : storedProgressReport(r.body);
    const completion = proposed ? storedCompletionReport(r.body) : null;
    const report = progress ?? completion;
    return {
      ...of,
      id: proposed ? `proposal:${r.id}` : `note:${r.id}`,
      did: proposed ? "proposed" : r.did === "blocked" ? "blocked" : "progress",
      summary: report?.summary ?? null,
      // A proposal that came with no report has its links to show.
      text:
        (proposed ? (completion ? [] : evidence.map((e) => `${e.label}: ${e.ref}`)) : [r.text, r.text === r.blocker ? null : r.blocker])
          .filter(Boolean)
          .join("\n") || null,
      report: report && {
        ...(progress ? { progress } : { completion: completion!, evidence }),
        revision: report.revision,
        acceptance: criteriaAt(r.task, report.revision),
      },
    };
  });
  return { run: "run" in of ? of.run : "", updates, more: rows.length ? Number(rows[0].total) - rows.length : 0 };
}
