// Shared Working State, increment 3, milestone 5 (docs/working-state-teams.md §7, docs/working-state-teams-specs.md
// "M5"): a review is one designated session's verdict on one completion proposal, `approved` or `changes-requested`,
// with findings (review/1).
//
// A review advises the owner. It closes nothing and completes nothing: the proposal stays pending, and only the
// owner's confirmation sets a task done. Under the `owner-after-review` policy a verdict can supply, or take away, a
// condition of that confirmation; it still isn't the confirmation. Everything in a review is what the reviewer says.
// It is stored and shown as inert text, and nothing reads it to decide anything but the verdict itself.
//
// "Independent" here means separation of sessions, which is what the engine can show: the reviewer is another
// session than every session that ever held a claim on the task, in no owning or subordinate relation with any of
// them, and, where the owner asks, of another integration. It can't show who contributed outside a claim.
//
// WorkClaims owns the transactions. Nothing here opens one, sends a message, starts a turn, calls a model or reads
// billing state.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  REVIEW_SCHEMA,
  REVIEW_VERDICTS,
  type ProjectWorkSettings,
  type Review,
  type ReviewFinding,
  type ReviewSeparation,
  type ReviewState,
  type ReviewVerdict,
  type ReviewView,
  type TaskRecord,
} from "./api-types.ts";
import type { Db } from "./db.ts";
import type { Unavailable } from "./messaging/integration.ts";
import { type AgentSessionPrincipal, meetsTrust, sessionKey, type TrustLevel } from "./messaging/principal.ts";
import type { Actor, AgentCaller, AgentOutcome, DesignationGrant, WorkEvent } from "./working-claims.ts";
import { ClaimError } from "./working-errors.ts";
import { reportText } from "./working-reports.ts";

export { REVIEW_SCHEMA };

/** Every bound on a review. Texts are counted as a report's are: one per Unicode code point. */
export const REVIEW_LIMITS = Object.freeze({
  findings: 20,
  /** Characters of one finding's text, and of the summary. */
  text: 500,
  summary: 500,
  /** Bytes of a whole review as it is stored: its JSON, in UTF-8. */
  bytes: 8 * 1024,
});

/** The action a designation must grant (src/working-roles.ts). Never a role's name. */
const REVIEW_ACTION = "review";
const ENGINE: Actor = { kind: "engine", component: "working-claims" };
const iso = (ms: number) => new Date(ms).toISOString();
const isVerdict = (state: string): state is ReviewVerdict => (REVIEW_VERDICTS as readonly string[]).includes(state);

const invalid = (message: string) => new ClaimError("invalid", message);
/** No proposal with that id, one that isn't pending, one in another project, or one whose task has moved on: the same answer. */
const noProposal = () => new ClaimError("no-proposal", "There's no pending completion proposal with that id that this session could review.");
/** No review with that id, another session's, or one taken under another integration: the same answer. */
const noReview = () => new ClaimError("no-review", "This session has no review with that id in this project.");
const ended = (state: string) =>
  new ClaimError(
    "review-ended",
    `That review has ended (${state.replace("-", " ")}). If the proposal is still waiting, take a review of it again: a new review gets a new id.`,
  );
const underReview = () => new ClaimError("under-review", "Another session is reviewing that proposal now.");
const reviewLimit = () => new ClaimError("review-limit", "That proposal already has every verdict it takes at this session's identity level.");
/** One refusal for a reviewer that isn't separate enough, whichever condition failed: it says nothing of who held the task. */
const notSeparate = () =>
  new ClaimError(
    "separation",
    "This session can't review that proposal: it isn't separate from the sessions that have held the task, as this project requires.",
  );
const separationUnknown = () =>
  new ClaimError(
    "separation-unknown",
    "Whether this session is separate from the sessions that have held the task can't be told now. Nothing changed. Try again shortly.",
  );

// ---- review/1 ----

const VERDICT_FIELDS = ["verdict", "findings", "summary"] as const;
const FINDING_FIELDS = ["blocking", "text", "criterion"];

/**
 * A verdict as it will be stored, from what the reviewer sent, or a refusal. `criteria` is the number of acceptance
 * criteria in the proposal's revision: a finding may name one by its position, counted from 0. A refusal's text never
 * repeats what the reviewer sent.
 */
export function reviewOf(raw: { verdict?: unknown; findings?: unknown; summary?: unknown }, criteria: number): Review {
  if (!isVerdict(raw.verdict as string)) throw invalid(`A verdict is ${REVIEW_VERDICTS.join(" or ")}.`);
  const verdict = raw.verdict as ReviewVerdict;
  const list = raw.findings === undefined || raw.findings === null ? [] : raw.findings;
  if (!Array.isArray(list) || list.length > REVIEW_LIMITS.findings) throw invalid(`Findings are a list of at most ${REVIEW_LIMITS.findings}.`);
  // Every position is read, an empty one too: `map` would pass over it.
  const findings = Array.from(list, (entry: unknown): ReviewFinding => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry) || Object.keys(entry).some((key) => !FINDING_FIELDS.includes(key)))
      throw invalid("Each finding has only blocking, text and, optionally, criterion.");
    const { blocking, text, criterion } = entry as Record<string, unknown>;
    if (typeof blocking !== "boolean") throw invalid("Each finding says whether it is blocking: true or false.");
    const said = reportText(text, REVIEW_LIMITS.text, false);
    if (said === null) throw invalid(`Each finding's text has 1 to ${REVIEW_LIMITS.text} characters.`);
    if (criterion === undefined || criterion === null) return { blocking, text: said };
    if (!Number.isSafeInteger(criterion) || (criterion as number) < 0 || (criterion as number) >= criteria)
      throw invalid(
        `A finding's criterion is its position in the task's acceptance list, counted from 0: ${criteria === 1 ? "here only 0" : `here 0 to ${criteria - 1}`}.`,
      );
    return { blocking, text: said, criterion: criterion as number };
  });
  if (verdict === "approved" && findings.some((f) => f.blocking))
    throw invalid("An approved verdict has no blocking finding. Request changes, or mark the finding as not blocking.");
  let summary: string | undefined;
  if (raw.summary !== undefined && raw.summary !== null) {
    const said = reportText(raw.summary, REVIEW_LIMITS.summary, false);
    if (said === null) throw invalid(`A summary has 1 to ${REVIEW_LIMITS.summary} characters.`);
    summary = said;
  }
  const review: Review = { schema: REVIEW_SCHEMA, verdict, findings, ...(summary !== undefined && { summary }) };
  if (new TextEncoder().encode(JSON.stringify(review)).length > REVIEW_LIMITS.bytes)
    throw invalid(`A review is at most ${REVIEW_LIMITS.bytes / 1024} KiB in all. Shorten it.`);
  return review;
}

/** A stored verdict, read back only when it is a review/1 as this engine writes one: nothing is guessed from another shape. */
export function storedReview(json: string | null): Review | null {
  if (json === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const r = value as Record<string, unknown>;
  if (r.schema !== REVIEW_SCHEMA || !isVerdict(r.verdict as string) || !Array.isArray(r.findings)) return null;
  if (Object.keys(r).some((key) => key !== "schema" && !(VERDICT_FIELDS as readonly string[]).includes(key))) return null;
  if (r.summary !== undefined && typeof r.summary !== "string") return null;
  const findings = r.findings.every(
    (f) =>
      !!f &&
      typeof f === "object" &&
      typeof (f as ReviewFinding).blocking === "boolean" &&
      typeof (f as ReviewFinding).text === "string" &&
      ((f as ReviewFinding).criterion === undefined || Number.isSafeInteger((f as ReviewFinding).criterion)),
  );
  return findings ? (value as Review) : null;
}

/**
 * Whether a stored verdict is an approval that can be relied on: its state says approved, and its body is exactly a
 * review/1 this engine would have stored for an approval of a task with `criteria` acceptance criteria. That is every
 * rule a reviewer's call is held to (reviewOf), applied again to what the ledger holds: the fields, the lengths, each
 * finding's criterion in range, and no blocking finding. Storage holds new rows to part of this; a row that isn't
 * wholly so, or whose criteria can't be counted (null), is read as no approval.
 */
function approves(r: { state: string; review: string | null }, criteria: number | null): boolean {
  if (r.state !== "approved" || r.review === null || criteria === null) return false;
  let stored: unknown;
  try {
    stored = JSON.parse(r.review);
  } catch {
    return false;
  }
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) return false;
  const { schema, ...said } = stored as Record<string, unknown>;
  if (schema !== REVIEW_SCHEMA || Object.keys(said).some((key) => !(VERDICT_FIELDS as readonly string[]).includes(key))) return false;
  try {
    const sound = reviewOf(said, criteria);
    return sound.verdict === "approved" && isDeepStrictEqual(sound, stored);
  } catch (error) {
    if (error instanceof ClaimError) return false;
    throw error;
  }
}

// ---- the session hierarchy ----

/** A session's owner as the ledger records it (src/session-hierarchy.ts): a key, "" when unknown, undefined when it has none. */
type OwnerOf = (agent: string, sessionId: string) => string | undefined | Unavailable;

/**
 * Whether two sessions are in an owning or subordinate relation, as far as the ledger's session hierarchy knows:
 * `related` when one is among the other's owners, however far up; `unknown` when either's place can't be told now (not
 * classified yet, an owner that isn't known, a lookup that failed), which is not a verdict; else `none`.
 */
export function hierarchyRelation(ownerOf: OwnerOf): (a: string, b: string) => "none" | "related" | "unknown" {
  const owners = (key: string): { owners: string[]; unknown: boolean } => {
    const found: string[] = [];
    let current = key;
    // Far deeper than any harness nests its agents: a longer chain, or a loop, is treated as not known.
    for (let depth = 0; depth < 32; depth++) {
      const split = current.indexOf(":");
      let owner: ReturnType<OwnerOf>;
      try {
        owner = ownerOf(current.slice(0, split), current.slice(split + 1));
      } catch {
        return { owners: found, unknown: true };
      }
      if (owner === undefined) return { owners: found, unknown: false };
      if (typeof owner !== "string" || owner === "" || owner === key || found.includes(owner)) return { owners: found, unknown: true };
      found.push(owner);
      current = owner;
    }
    return { owners: found, unknown: true };
  };
  return (a, b) => {
    const above = { a: owners(a), b: owners(b) };
    if (above.a.owners.includes(b) || above.b.owners.includes(a)) return "related";
    return above.a.unknown || above.b.unknown ? "unknown" : "none";
  };
}

// ---- storage ----

export interface ReviewRow {
  id: string;
  proposal: string;
  claim: string;
  task: string;
  project: string;
  revision: number;
  session: string;
  integration: string;
  principal: string;
  designation: string;
  state: ReviewState;
  reason: string | null;
  /** review/1 as stored. */
  review: string | null;
  /** The identity trust observed when the verdict was given. */
  trust: string | null;
  verdict_seq: number | null;
  taken_at: number;
  lapses_at: number;
  verdict_at: number | null;
  ended_at: number | null;
  decision: string | null;
}

/** What a review needs of a proposal: read from the claims' own table. */
interface ProposalRow {
  id: string;
  claim: string;
  task: string;
  revision: number;
  evidence: string;
  report: string | null;
  state: string;
  at: number;
}

/** What the reviews need of the engine that owns the transactions (src/working-claims.ts). */
export interface ReviewHost {
  db: Db;
  event(actor: Actor, e: WorkEvent, at: number): void;
  settings(project: string): ProjectWorkSettings;
  task(id: string): TaskRecord | null;
  /** Whether a session's access to Agent Connector holds now. */
  access(principal: AgentSessionPrincipal, integration: string): boolean;
  /** Refuses a caller whose access doesn't hold now, with its reason. */
  admit(caller: AgentCaller): void;
  /** The designated-write check (M1), inside the write's transaction. */
  checkScope(task: string, grant: string, integration: string): void;
  checkDesignation(caller: AgentCaller, project: string | null, designation: unknown, action: string): DesignationGrant;
  actorOf(caller: AgentCaller): Actor;
  /**
   * Whether two sessions are in an owning or subordinate relation (hierarchyRelation). Without it nothing can be
   * told, so no review is let through.
   */
  related?: (a: string, b: string) => "none" | "related" | "unknown";
  /**
   * Team (src/team-work.ts): what one of a run's tasks says of its review while Team is on and the run hasn't
   * ended, or null for every other task. It names the one session that may review its proposals, or null when any
   * may. `byRule`: an approving review that counts may complete it now. `cutoff`: the number of the ledger event of
   * the owner's last change of its reviewer, or null. No verdict recorded before that takes a place among a proposal's
   * verdicts while these rules hold, and every verdict does from the moment they don't.
   */
  named?: (task: string) => { reviewer: string | null; byRule?: boolean; cutoff: number | null } | null;
  /**
   * Team (src/team-review-rounds.ts): whether a run's task is held after review rounds without measurable progress.
   * No review of it is taken until its leader, an arbiter or the owner has ended that.
   */
  held?: (task: string) => boolean;
}

type Reviewer = { session: string; integration: string };
type Independence = ReviewView["independence"];

export class WorkReviews {
  private readonly host: ReviewHost;
  private readonly db: Db;

  constructor(host: ReviewHost) {
    this.host = host;
    this.db = host.db;
  }

  // ---- reads ----

  get(id: unknown): ReviewRow | undefined {
    return typeof id === "string" ? this.row<ReviewRow>("SELECT * FROM work_reviews WHERE id = ?", id) : undefined;
  }

  /** Every review of a proposal, oldest first. */
  of(proposal: string): ReviewRow[] {
    return this.rows<ReviewRow>("SELECT * FROM work_reviews WHERE proposal = ? ORDER BY taken_at, coalesce(verdict_seq, 0), id", proposal);
  }

  /** A proposal's verdicts, in the order they were given. */
  verdicts(proposal: string): ReviewRow[] {
    return this.rows<ReviewRow>("SELECT * FROM work_reviews WHERE proposal = ? AND verdict_seq IS NOT NULL ORDER BY verdict_seq", proposal);
  }

  /**
   * The reviews of one task, or taken by one session, newest first: every one the ledger keeps, whatever became of
   * its proposal or claim. For the owner's pages only.
   */
  listed(by: { task: string } | { session: string }, limit: number): { rows: ReviewRow[]; more: boolean } {
    const [column, value] = "task" in by ? ["task", by.task] : ["session", by.session];
    const found = this.rows<ReviewRow>(`SELECT * FROM work_reviews WHERE ${column} = ? ORDER BY taken_at DESC, id LIMIT ?`, value, limit + 1);
    return { rows: found.slice(0, limit), more: found.length > limit };
  }

  /** The owner's board uses listed()'s order and one extra row to tell whether each task has more. */
  histories(limit: number): Map<string, ReviewRow[]> {
    const rows = this.rows<ReviewRow>(
      `WITH ranked AS (
         SELECT id, task, row_number() OVER (PARTITION BY task ORDER BY taken_at DESC, id) AS n FROM work_reviews
       ) SELECT v.* FROM ranked r JOIN work_reviews v ON v.id = r.id WHERE r.n <= ? ORDER BY r.task, r.n`,
      limit + 1,
    );
    return Map.groupBy(rows, (r) => r.task);
  }

  activeOn(proposal: string): ReviewRow | undefined {
    return this.row<ReviewRow>("SELECT * FROM work_reviews WHERE proposal = ? AND state = 'active'", proposal);
  }

  /** A session's active reviews under one designation. */
  activeUnder(designation: string): ReviewRow[] {
    return this.rows<ReviewRow>("SELECT * FROM work_reviews WHERE designation = ? AND state = 'active' ORDER BY taken_at, id", designation);
  }

  /** The latest verdicts on earlier proposals of each active claim, newest first. */
  earlier(limit: number): Map<string, ReviewRow[]> {
    const rows = this.rows<ReviewRow>(
      `WITH ranked AS (
         SELECT v.id, v.claim, row_number() OVER (PARTITION BY v.claim ORDER BY p.rowid DESC, v.verdict_seq DESC) AS n
         FROM work_reviews v JOIN work_proposals p ON p.id = v.proposal JOIN work_claims c ON c.id = v.claim
         WHERE c.state = 'active' AND p.state <> 'pending' AND v.verdict_seq IS NOT NULL
       ) SELECT v.* FROM ranked r JOIN work_reviews v ON v.id = r.id WHERE r.n <= ? ORDER BY r.claim, r.n`,
      limit,
    );
    return Map.groupBy(rows, (r) => r.claim);
  }

  /**
   * Two in a row (design §7, "Disagreement goes to the owner"): the claim's newest proposal that has a verdict, and
   * the proposal just before it, each have `changes-requested` as their latest verdict. A newer proposal nobody has
   * reviewed yet doesn't clear it: the next verdict does. In the order they were made, whatever the clock said. Worked out when read; nothing is stored.
   */
  disagreement(claim: string): boolean {
    const latest = this.rows<{ state: string | null }>(
      `SELECT (SELECT v.state FROM work_reviews v WHERE v.proposal = p.id AND v.verdict_seq IS NOT NULL ORDER BY v.verdict_seq DESC LIMIT 1) AS state
       FROM work_proposals p WHERE p.claim = ? ORDER BY p.rowid`,
      claim,
    );
    const reviewed = latest.findLastIndex((r) => r.state !== null);
    return reviewed >= 1 && latest[reviewed].state === "changes-requested" && latest[reviewed - 1].state === "changes-requested";
  }

  /** Whether a verdict given with `trust` counts toward a required review under the project's setting now. */
  counts(trust: string | null, settings: ProjectWorkSettings): boolean {
    return trust !== null && meetsTrust(trust as TrustLevel, settings.reviewTrust);
  }

  /**
   * Whether a verdict counts for a run's rule, which completes a task without the owner: under the project's setting
   * now, and under the one that stood when the verdict was given. A verdict below what the owner let count then is
   * advice, and stays advice when the owner lets such verdicts count later: only a verdict given after that counts.
   * The level that stood then was written with the verdict (`team_review_levels`, migration 44), and is read from
   * there alone: a verdict with no such record counts for no rule.
   */
  countsByRule(v: Pick<ReviewRow, "id" | "trust">, settings: ProjectWorkSettings): boolean {
    if (!this.counts(v.trust, settings)) return false;
    const then = this.levelThen(v.id);
    return then !== undefined && meetsTrust(v.trust as TrustLevel, then);
  }

  /**
   * Whether a verdict was advice when it was given: there is a record of the level that stood then, and the verdict
   * was below it. One with no record, given when no run's rule held for its task, was not: nothing is said of it.
   */
  adviceThen(v: Pick<ReviewRow, "id" | "trust">): boolean {
    const then = this.levelThen(v.id);
    return then !== undefined && v.trust !== null && !meetsTrust(v.trust as TrustLevel, then);
  }

  private levelThen(review: string): ProjectWorkSettings["reviewTrust"] | undefined {
    return this.row<{ level: ProjectWorkSettings["reviewTrust"] }>("SELECT level FROM team_review_levels WHERE review = ?", review)?.level;
  }

  /**
   * How separate a session is from every session that ever held a claim on a task, as far as the engine can show
   * now. The hierarchy is read from the ledger at this moment, never cached.
   */
  independence(reviewer: Reviewer, task: string): Independence {
    // A provisioned helper and the leader who assigned it are on the author side, even before a claim or after retirement.
    // A request no session made has no caller to put there: the engine's own, to take a named reviewer's headless
    // session up again (TeamWorkers.reviewerRound), is written under a word that is no session's key.
    const holders = this.rows<Reviewer>(
      `SELECT session, integration FROM work_claims WHERE task = ?
      UNION SELECT session, substr(session,1,instr(session,':')-1) FROM team_worker_requests
      WHERE task=? AND action IN ('assign','create') AND session IS NOT NULL AND state<>'refused'
      UNION SELECT caller, substr(caller,1,instr(caller,':')-1) FROM team_worker_requests
      WHERE task=? AND action IN ('assign','create') AND state NOT IN ('refused','cancelled') AND instr(caller,':')>0`,
      task,
      task,
      task,
    );
    return this.independenceFrom(reviewer, holders);
  }

  /**
   * The same reading against a given set of sessions: the ones that held a task, or, for a plan the owner hasn't
   * approved yet, the session it names to do the work (src/team-plans.ts). One rule, whoever asks.
   */
  independenceFrom(reviewer: Reviewer, holders: readonly Reviewer[]): Independence {
    if (holders.some((h) => h.session === reviewer.session)) return "none";
    let unknown = false;
    for (const h of holders) {
      const relation = this.host.related ? this.host.related(reviewer.session, h.session) : "unknown";
      if (relation === "related") return "none";
      if (relation === "unknown") unknown = true;
    }
    if (unknown) return "unknown";
    return holders.some((h) => h.integration === reviewer.integration) ? "same-integration" : "cross-integration";
  }

  /**
   * Conditions 2 to 4 of "Who may review", as they are now: null when they hold, else `separation`, or
   * `separation-unknown` when the hierarchy can't answer. Integrations are compared for equality only.
   */
  separate(reviewer: Reviewer, task: string, required: ReviewSeparation): "separation" | "separation-unknown" | null {
    return this.separationOf(this.independence(reviewer, task), required);
  }

  /** What those conditions make of one reading of independence, under the separation a project requires. */
  separationOf(found: Independence, required: ReviewSeparation): "separation" | "separation-unknown" | null {
    if (found === "none") return "separation";
    if (required === "integration" && found === "same-integration") return "separation";
    return found === "unknown" ? "separation-unknown" : null;
  }

  /** Whether `session` may review a task's proposals: always, unless a run's task names another session to (Team). */
  mayReview(session: string, task: string): boolean {
    const named = this.host.named?.(task)?.reviewer ?? null;
    return named === null || named === session;
  }

  /** The place of a verdict in the ledger's ordered sequence of events: the number of the event that recorded it. */
  verdictEvent(review: string): number | null {
    const row = this.row<{ seq: number }>(
      "SELECT max(seq) AS seq FROM work_events WHERE review = ? AND action = 'review-verdict' AND outcome <> 'refused'",
      review,
    );
    return row?.seq == null ? null : Number(row.seq);
  }

  /**
   * A proposal's verdicts that stand now: all of them, unless its task is a run's task whose reviewer the owner
   * changed or cleared, and then only those recorded after that change. Once Team is off or the run has ended, the
   * task is any other task and all of them stand again.
   */
  standing(proposal: string): ReviewRow[] {
    const all = this.verdicts(proposal);
    return this.since(all, all.length ? (this.host.named?.(all[0].task)?.cutoff ?? null) : null);
  }

  /** Those of these verdicts recorded after an event, by the ledger's event sequence: all of them where there is none. */
  since(verdicts: ReviewRow[], cutoff: number | null): ReviewRow[] {
    return cutoff === null ? verdicts : verdicts.filter((v) => (this.verdictEvent(v.id) ?? 0) > cutoff);
  }

  /**
   * The verdict a completion by the rule stands or falls on: the latest that stands, counts under the project's trust
   * setting, counted under it when it was given (`countsByRule`), and is the named reviewer's where the task names
   * one. No other verdict starts, moves or ends anything.
   */
  deciding(p: { id: string; task: string }, settings: ProjectWorkSettings): ReviewRow | undefined {
    const named = this.host.named?.(p.task)?.reviewer ?? null;
    return this.standing(p.id)
      .filter((v) => this.countsByRule(v, settings) && (named === null || v.session === named))
      .at(-1);
  }

  /**
   * What completion by a project's Team rule needs of a proposal's reviews that it doesn't have, or null: every
   * check the owner's own confirmation makes under `owner-after-review`, whatever the project's completion setting,
   * read over the verdicts that stand (`standing`) and, for a task that names a reviewer, only that reviewer's.
   */
  ruleNeeds(p: { id: string; task: string; report: string | null }, settings: ProjectWorkSettings): string | null {
    if (p.report === null) return "needs-report";
    const latest = this.deciding(p, settings);
    const task = latest && this.host.task(p.task);
    if (!latest || !approves(latest, task && task.revision === latest.revision ? task.acceptance.length : null)) return "needs-approving-review";
    if (!this.host.access(JSON.parse(latest.principal) as AgentSessionPrincipal, latest.integration)) return "reviewer-revoked";
    return this.separate(latest, p.task, settings.reviewSeparation);
  }

  /**
   * What the owner's confirmation of a proposal needs that it doesn't have, under `owner-after-review` (the
   * specification's four conditions, in order), or null. Read in the confirming transaction, as everything is then.
   */
  confirmationNeeds(p: { id: string; task: string; report: string | null }, settings: ProjectWorkSettings): string | null {
    if (settings.acceptance !== "owner-after-review") return null;
    if (p.report === null) return "needs-report";
    // A verdict that doesn't count is shown and can't replace one that does: only the counting ones are read.
    const latest = this.verdicts(p.id)
      .filter((v) => this.counts(v.trust, settings))
      .at(-1);
    // The latest one decides, sound or not: a stored verdict that isn't the approval its state claims, by every rule
    // a verdict is held to when it is given, is no approval, and an earlier approval never stands in for it. Its
    // criteria are those of the revision it was given against, which a pending proposal's task still has.
    const task = latest && this.host.task(p.task);
    if (!latest || !approves(latest, task && task.revision === latest.revision ? task.acceptance.length : null)) return "needs-approving-review";
    if (!this.host.access(JSON.parse(latest.principal) as AgentSessionPrincipal, latest.integration)) return "reviewer-revoked";
    return this.separate(latest, p.task, settings.reviewSeparation);
  }

  view(r: ReviewRow, settings = this.host.settings(r.project), independence = this.independence(r, r.task)): ReviewView {
    return {
      id: r.id,
      proposal: r.proposal,
      claim: r.claim,
      task: r.task,
      revision: r.revision,
      reviewer: r.session,
      integration: r.integration,
      designation: r.designation,
      state: r.state,
      reason: r.reason,
      review: storedReview(r.review),
      trust: r.trust,
      counts: r.verdict_seq === null ? null : this.counts(r.trust, settings),
      independence,
      takenAt: r.taken_at,
      lapsesAt: r.lapses_at,
      verdictAt: r.verdict_at,
      endedAt: r.ended_at,
    };
  }

  /** A proposal a caller placed in `project` could take a review of, with what it needs; refuses with the one answer otherwise. */
  pendingProposal(project: string | null, proposalId: unknown): { p: ProposalRow; task: TaskRecord; settings: ProjectWorkSettings } {
    const p = typeof proposalId === "string" ? this.row<ProposalRow>("SELECT * FROM work_proposals WHERE id = ?", proposalId) : undefined;
    if (p?.state !== "pending" || !project) throw noProposal();
    const claim = this.row<{ state: string; project: string }>("SELECT state, project FROM work_claims WHERE id = ?", p.claim);
    const task = this.host.task(p.task);
    if (claim?.state !== "active" || claim.project !== project || !task || task.project !== project || task.revision !== p.revision) throw noProposal();
    return { p, task, settings: this.host.settings(project) };
  }

  /**
   * What a reviewer placed in `project` sees of a task it could review now (design §7, "A reviewer gets no access"):
   * the pending proposal's id and revision, its evidence links and report as inert text, and its own active review.
   * Never who holds the task. Nothing when it couldn't review it: no proposal, its own task, not separate, or a
   * separation that can't be told now.
   */
  reviewable(
    reviewer: Reviewer,
    project: string,
    task: TaskRecord,
    claim: { id: string; session: string },
  ): { proposal: ProposalRow; mine?: ReviewRow; underReview?: true } | null {
    if (claim.session === reviewer.session || !this.mayReview(reviewer.session, task.id)) return null;
    const p = this.row<ProposalRow>("SELECT * FROM work_proposals WHERE claim = ? AND state = 'pending'", claim.id);
    if (!p || p.revision !== task.revision) return null;
    if (this.separate(reviewer, task.id, this.host.settings(project).reviewSeparation) !== null) return null;
    if (this.host.held?.(task.id)) return null;
    const active = this.activeOn(p.id);
    const mine = active?.session === reviewer.session && active.integration === reviewer.integration;
    return { proposal: p, ...(active && (mine ? { mine: active } : { underReview: true as const })) };
  }

  // ---- inside a transaction: what is due ----

  /** Reviews past their lapse time lapse, and those whose reviewer's access was revoked end: each frees its proposal. */
  settleDue(at: number) {
    for (const r of this.rows<ReviewRow>("SELECT * FROM work_reviews WHERE state = 'active'")) {
      if (!this.host.access(JSON.parse(r.principal) as AgentSessionPrincipal, r.integration)) this.end(r, "ended", "revoked", ENGINE, at);
      else if (at >= r.lapses_at) this.end(r, "lapsed", "no-verdict", ENGINE, at);
    }
  }

  /** Ends an active review without a verdict. Storage refuses any later change to it. */
  end(
    r: ReviewRow,
    state: "lapsed" | "stale" | "ended",
    reason: string,
    actor: Actor,
    at: number,
    extra: { decision?: string | null; request?: string | null } = {},
  ) {
    const endedAt = Math.max(at, r.taken_at);
    this.db
      .prepare("UPDATE work_reviews SET state = ?, reason = ?, ended_at = ?, decision = ? WHERE id = ? AND state = 'active'")
      .run(state, reason, endedAt, extra.decision ?? null, r.id);
    this.host.event(
      actor,
      {
        action: "review-end",
        outcome: state,
        reason,
        request: extra.request,
        task: r.task,
        revision: r.revision,
        proposal: r.proposal,
        review: r.id,
        designation: r.designation,
        decision: extra.decision,
      },
      endedAt,
    );
  }

  /** Ends every active review a condition selects, each with its own event. */
  endWhere(where: string, args: Array<string | number>, state: "stale" | "ended", reason: string, actor: Actor, at: number, decision: string | null = null) {
    for (const r of this.rows<ReviewRow>(`SELECT * FROM work_reviews WHERE state = 'active' AND ${where}`, ...args))
      this.end(r, state, reason, actor, at, { decision });
  }

  // ---- inside an agent write ----

  /**
   * Takes a review (specification, "Taking a review"): the designated-write check first, so a caller without the
   * designation learns nothing of any proposal; then the proposal, the separation conditions, that no one else is
   * reviewing it, and an early check of room so a reviewer isn't set to work that can't be recorded.
   */
  take(caller: AgentCaller, project: string | null, args: { designation?: unknown; proposal?: unknown }, at: number): AgentOutcome {
    const h = this.host;
    const grant = h.checkDesignation(caller, project, args.designation, REVIEW_ACTION);
    const { p, task, settings } = this.pendingProposal(project, args.proposal);
    const me: Reviewer = { session: sessionKey(caller.principal), integration: caller.integration };
    // A run's task that names a reviewer: any other session is answered as for a proposal there isn't, before anything
    // else is said of this one.
    if (!this.mayReview(me.session, task.id)) throw noProposal();
    h.checkScope(task.id, grant.id, caller.integration);
    this.requireSeparate(me, task.id, settings.reviewSeparation);
    // Said only to a session that could review it: another round of the same isn't begun while the task is held.
    if (h.held?.(task.id))
      throw new ClaimError(
        "review-held",
        "This task is held after review rounds without measurable progress. No review of it is taken until its run's leader, an arbiter or the owner has ended that.",
      );
    const active = this.activeOn(p.id);
    // Its own review of this proposal, asked for again: the one it has, unchanged.
    if (active?.session === me.session && active.integration === me.integration)
      return { ok: true, review: active.id, proposal: p.id, task: task.id, revision: p.revision, lapsesAt: iso(active.lapses_at), existing: true };
    this.requireFree(p.id, me, [caller.principal.trust], settings);
    const id = randomUUID();
    const lapsesAt = at + settings.limits.reviewLapsesAfterMs;
    this.db
      .prepare(
        `INSERT INTO work_reviews(id, proposal, claim, task, project, revision, session, integration, principal, designation, state, taken_at, lapses_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .run(id, p.id, p.claim, task.id, grant.project, p.revision, me.session, me.integration, JSON.stringify(caller.principal), grant.id, at, lapsesAt);
    h.event(
      h.actorOf(caller),
      {
        action: "review-take",
        outcome: "active",
        request: caller.request,
        task: task.id,
        revision: p.revision,
        proposal: p.id,
        review: id,
        designation: grant.id,
      },
      at,
    );
    return {
      ok: true,
      review: id,
      proposal: p.id,
      task: task.id,
      revision: p.revision,
      lapsesAt: iso(lapsesAt),
      // Said now so the reviewer knows what its verdict would be: the binding answer is the trust at the verdict's own call.
      wouldCount: this.counts(caller.principal.trust, settings),
    };
  }

  /**
   * Every check of "Giving a verdict", read-only: the review is the caller's, active and not past its lapse; its own
   * designation live and usable by this call; the proposal still pending, its claim active, the revision unchanged;
   * the separation conditions; and the verdict itself a valid review/1. Returns what recording it needs.
   */
  private checkVerdict(
    caller: AgentCaller,
    project: string | null,
    args: { review?: unknown; verdict?: unknown; findings?: unknown; summary?: unknown },
    at: number,
  ): { r: ReviewRow; settings: ProjectWorkSettings; review: Review } {
    const h = this.host;
    h.admit(caller);
    const r = this.get(args.review);
    // The review is its session's under the integration that took it: the same record separation is judged by when
    // the verdict is given and when the owner confirms. Under another integration it is not this caller's review.
    if (!r || r.session !== sessionKey(caller.principal) || r.integration !== caller.integration || !project || r.project !== project) throw noReview();
    const me: Reviewer = { session: r.session, integration: r.integration };
    if (r.state !== "active") throw ended(r.state);
    if (at >= r.lapses_at) throw ended("lapsed");
    h.checkDesignation(caller, project, r.designation, REVIEW_ACTION);
    h.checkScope(r.task, r.designation, caller.integration);
    let found: ReturnType<WorkReviews["pendingProposal"]>;
    try {
      found = this.pendingProposal(project, r.proposal);
    } catch {
      throw ended("stale");
    }
    // Who may review is asked again at the verdict, as it was when the review was taken: a run's task that names
    // another session now takes no verdict from this one, whatever ended or didn't end its review meanwhile.
    if (!this.mayReview(me.session, r.task)) throw new ClaimError("review-ended", "That review has ended: the task names another reviewer now.");
    this.requireSeparate(me, r.task, found.settings.reviewSeparation);
    return { r, settings: found.settings, review: reviewOf(args, found.task.acceptance.length) };
  }

  /**
   * The narrow settlement of a verdict refused for room (specification, "Classes, room and counting"). Called for a
   * fresh verdict call, after the replay, request-conflict and rate checks and outside the operation's savepoint.
   * Only when every other check holds and the class this verdict would fall in is full: the review ends as `ended`
   * with the reason `review-limit`, stays ended, and the call is refused with that reason. A call that would be
   * refused for anything else ends nothing here.
   */
  settleRoom(
    caller: AgentCaller,
    project: string | null,
    args: { review?: unknown; verdict?: unknown; findings?: unknown; summary?: unknown },
    at: number,
  ): ClaimError | null {
    let checked: ReturnType<WorkReviews["checkVerdict"]>;
    try {
      checked = this.checkVerdict(caller, project, args, at);
    } catch (error) {
      if (error instanceof ClaimError) return null;
      throw error;
    }
    if (this.room(checked.r.proposal, caller.principal.trust, checked.settings)) return null;
    this.end(checked.r, "ended", "review-limit", ENGINE, at, { request: caller.request });
    return reviewLimit();
  }

  /** Records a verdict, with the identity trust observed at this call. It is final, and it closes nothing. */
  verdict(
    caller: AgentCaller,
    project: string | null,
    args: { review?: unknown; verdict?: unknown; findings?: unknown; summary?: unknown },
    at: number,
  ): AgentOutcome {
    const { r, settings, review } = this.checkVerdict(caller, project, args, at);
    const trust = caller.principal.trust;
    if (!this.room(r.proposal, trust, settings)) throw reviewLimit();
    const seq = 1 + this.verdicts(r.proposal).length;
    this.db
      .prepare("UPDATE work_reviews SET state = ?, review = ?, trust = ?, verdict_seq = ?, verdict_at = ? WHERE id = ? AND state = 'active'")
      .run(review.verdict, JSON.stringify(review), trust, seq, at, r.id);
    this.host.event(
      this.host.actorOf(caller),
      {
        action: "review-verdict",
        outcome: review.verdict,
        request: caller.request,
        task: r.task,
        revision: r.revision,
        proposal: r.proposal,
        review: r.id,
        designation: r.designation,
      },
      at,
    );
    const counts = this.counts(trust, settings);
    return {
      ok: true,
      review: r.id,
      verdict: review.verdict,
      counts,
      note: counts
        ? this.host.named?.(r.task)?.byRule
          ? "Recorded. It counts under this project's rule, which completes the task on an approving review when nothing about it needs the owner."
          : "Recorded. It advises the owner, who alone confirms or declines the proposal."
        : "Recorded as advice. At this session's identity level it doesn't count toward a review this project requires.",
    };
  }

  // ---- private ----

  /** Whether the class a verdict given with `trust` would fall in still has room on this proposal, under the setting now. */
  private room(proposal: string, trust: TrustLevel, settings: ProjectWorkSettings): boolean {
    const counting = this.counts(trust, settings);
    const held = this.standing(proposal).filter((v) => this.counts(v.trust, settings) === counting).length;
    return held < settings.limits.verdictsPerClass;
  }

  /**
   * Refuses while another session has the proposal in review, or once no verdict of a session identified at any of
   * these levels would have room on it.
   */
  requireFree(proposal: string, reviewer: Reviewer, trust: readonly TrustLevel[], settings: ProjectWorkSettings) {
    const active = this.activeOn(proposal);
    if (active && (active.session !== reviewer.session || active.integration !== reviewer.integration)) throw underReview();
    if (!trust.some((t) => this.room(proposal, t, settings))) throw reviewLimit();
  }

  private requireSeparate(reviewer: Reviewer, task: string, required: ReviewSeparation) {
    const failed = this.separate(reviewer, task, required);
    if (failed === "separation") throw notSeparate();
    if (failed === "separation-unknown") throw separationUnknown();
  }

  private row<T>(sql: string, ...args: Array<string | number | null>): T | undefined {
    return this.db.prepare(sql).get(...args) as T | undefined;
  }

  private rows<T>(sql: string, ...args: Array<string | number | null>): T[] {
    return this.db.prepare(sql).all(...args) as unknown as T[];
  }
}
