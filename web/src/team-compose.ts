// The Team page's data, put together from what the engine answered (web/src/team-source.ts), the board among it, and
// what the workbench already holds: the sessions, the owner's placements and the permission requests. One pure
// function, so every join is tested without a window (test/team-requests.test.ts, test/team-page-work.test.ts). It
// only joins by ids the engine gave. It makes nothing up: what this engine doesn't answer is null, and the page says so.
//
// The board is the read's own (`answers.board`), asked for with the runs, and never the copy the workbench holds: who
// leads outside a run and every role is on it, and the page sends to that leader (Currency in team-room.ts). The
// board and the run's answer are still two answers of one read. What a task's buttons act on (its proposal and
// verdicts, claim and revision) is taken from the run's answer alone, and while the board shows it otherwise the task
// is marked `settling`, which takes its buttons away (web/src/team-view.ts, taskActs).
import { lastSeen } from "./team-activity.ts";
import { readThread } from "./team-thread.ts";
import { organizes } from "./team-organized.ts";
import {
  TASK_STATUSES,
  type Board,
  type BoardColumn,
  type BoardTask,
  type ClaimState,
  type DesignationView,
  type GoalBy,
  type RequestView,
  type ReviewView,
  type TeamRunTask,
  type TeamTaskView,
  type TeamUpdate,
} from "../../src/api-types.ts";
import type { ConversationItem } from "./api.ts";
import { otherSessions, rolesFor } from "./roles-view.ts";
import { agentOf, runProgress, taskNeeds, teamShown } from "./team-view.ts";
import { transcriptFrame } from "./transcriptFrame.ts";
import type {
  CriterionClaim,
  CriterionFinding,
  EarlierRun,
  ListedSession,
  TeamAnswers,
  TeamCriterion,
  TeamEntry,
  TeamLeader,
  TeamPageData,
  TeamRole,
  TeamSession,
  TeamTask,
} from "./team-contract.ts";
import { unanswered } from "./waiting.ts";
import { needsOwner, type Task } from "./workspace.ts";

/**
 * What the workbench gives the page beside the page's own reads. None of it says who leads or who holds a role: that
 * is the board's, and the board is the read's own (`TeamAnswers.board`), never the copy the workbench holds, which is
 * read at another moment.
 */
export interface TeamContext {
  project: string;
  /** The workbench's session list: the newest sessions, and no others. */
  sessions: readonly ListedSession[];
  /** The workstream each task is placed in by the owner, by task id. A task without a placement isn't in it. */
  placed: ReadonlyMap<string, string>;
  /** What sessions ask the owner, whatever session asks, answered or not. */
  requests: ReadonlyArray<Pick<RequestView, "id" | "agent" | "sessionId" | "kind" | "toolName" | "delivery">>;
  agentName: (agent: string) => string;
}

/** What leading a run needs, and what assigning directly and reviewing need: read from what a role or a designation grants. */
const LEAD = "propose";
const OFFER = "offer";
const REVIEW = "review";
/** The action of a coordinator that can be given authority (src/working-roles.ts). */
const DIRECT = "direct";

const grants = (d: DesignationView, action: string) => d.actions.some((a) => a.action === action);

/** The board's review that counts most now: the latest counting verdict on this proposal, or null. */
const countingVerdict = (reviews: readonly ReviewView[]): ReviewView | null =>
  reviews.findLast((r) => r.counts === true && r.review !== null && r.review.verdict === r.state) ?? null;

const same = (a: readonly string[] | null, b: readonly string[]) => a?.length === b.length && a.every((text, i) => text === b[i]);

/** What the holder reported of each criterion in the notes the board shows, for the task's revision. For `criteriaOf` alone: the board shows only the newest. */
function notedOf(t: BoardTask): Map<number, CriterionClaim> {
  const worker = new Map<number, CriterionClaim>();
  // Oldest first, by their number in the claim, so the newest word on a criterion stands. A report names criteria by
  // position in its own revision: one written against another revision says nothing about these.
  for (const n of [...t.notes].sort((a, b) => a.seq - b.seq))
    if (n.report?.revision === t.revision) for (const c of n.report.criteria ?? []) worker.set(c.index, c.status);
  return worker;
}

/** The run's latest verdict that counts now, by the engine's own word: one given before the owner changed the reviewer doesn't. */
export const standingVerdict = (w: TeamTaskView) => w.reviews.findLast((r) => r.counts) ?? null;
const pendingOf = (w: TeamTaskView) => (w.proposal?.state === "pending" ? w.proposal : null);
const claimOf = (w: TeamTaskView) => (w.claim?.state === "active" ? w.claim : null);

/** Whether the board shows a task as the run's answer does, in everything the owner can act on. */
const agrees = (t: BoardTask, w: TeamTaskView): boolean =>
  t.revision === w.revision &&
  t.status === w.status &&
  (t.claim?.id ?? null) === (claimOf(w)?.id ?? null) &&
  (t.proposal?.id ?? null) === (pendingOf(w)?.id ?? null);

const ENDED_CLAIMS = new Set<string>(["released", "lapsed", "revoked", "policy-ended", "superseded", "completed"] satisfies ClaimState[]);

/** A task status and a claim's progress have narrower vocabularies than a
 * board column. Only a known open, unclaimed task defers to the board. */
export function runColumn(w: TeamTaskView): BoardColumn | null {
  const status = TASK_STATUSES.find((s) => s === w.status);
  if (!status) throw new Error("Unknown Team task status");
  if (status !== "open") return status;
  if (!w.claim || ENDED_CLAIMS.has(w.claim.state)) return null;
  if (w.claim.state === "active" && (w.claim.progress === "in_progress" || w.claim.progress === "blocked")) return w.claim.progress;
  throw new Error("Unknown Team claim status");
}

/** Each criterion of a run's task with the worker's claim and the finding of the verdict that counts, by the run's answer. */
function rubricOf(t: BoardTask | undefined, w: TeamTaskView): TeamCriterion[] {
  // Confirming a proposal makes the task's next revision, so a confirmed one is about these criteria when the ones it
  // was made against read the same. Any other that isn't pending is an earlier attempt.
  const texts = w.rubric.map((r) => r.criterion);
  const current = pendingOf(w) ? w.proposal?.revision === w.revision : w.status === "done" && same(t?.context?.confirmed?.snapshot ?? null, texts);
  const verdict = current ? standingVerdict(w) : null;
  const has = claimOf(w)?.session ?? w.reservedFor;
  return w.rubric.map((r) => {
    let reviewer: CriterionFinding | null = null;
    // An earlier engine doesn't say which review a finding is of: only that it is of one that counts.
    if (verdict && r.findings.some((f) => (f.review === undefined ? f.counts : f.review === verdict.id) && f.blocking)) reviewer = "not-met";
    else if (verdict?.verdict === "approved") reviewer = "approved";
    // Nor the last word on a criterion, only what the latest proposal said of it.
    if (r.latest === undefined) return { text: r.criterion, worker: r.reported?.status ?? null, by: null, reviewer };
    return { text: r.criterion, worker: r.latest?.status ?? null, by: r.latest && r.latest.session !== has ? r.latest.session : null, reviewer };
  });
}

/** The same from the board alone, for an engine that doesn't say where a run's tasks stand. */
export function criteriaOf(t: BoardTask): TeamCriterion[] {
  const proposal = t.proposal ?? t.context?.confirmed ?? null;
  const worker = notedOf(t);
  const current = !!proposal && (t.proposal ? proposal.revision === t.revision : same(t.context?.confirmed?.snapshot ?? null, t.acceptance));
  if (current) for (const c of proposal.report?.criteria ?? []) worker.set(c.index, c.status);
  const verdict = current ? countingVerdict(proposal.reviews)?.review : null;
  return t.acceptance.map((text, i) => {
    let reviewer: CriterionFinding | null = null;
    if (verdict?.findings.some((f) => f.blocking && f.criterion === i)) reviewer = "not-met";
    else if (verdict?.verdict === "approved") reviewer = "approved";
    return { text, worker: worker.get(i) ?? null, by: null, reviewer };
  });
}

/** Text Agent Connector itself put into a conversation: another agent's message, or anything else under its own heading. */
const framed = (text: string) => transcriptFrame(text) !== null || text.trimStart().startsWith("[Agent Connector ·");

/**
 * What was said in a leader's own conversation while it led the run, from `since` until `until` (null: it still
 * leads): what was written to it, and the last thing the leader said in each turn. A log doesn't say who wrote to it:
 * a client can hold another agent's message as plain text (test/fixtures/peer-plan.ts), as it holds the owner's. What
 * it said between tool calls, its tool calls, and what Agent Connector put there are left out: the leader's
 * conversation has them all.
 *
 * `others`: when somebody else led. A turn that goes on across the start of a run, or the end of one, still answers the
 * message it began with, so what it says belongs to that message's workstream, wherever between `since` and `until`
 * the message itself was written. Not so once another led between the two: that is asked of each thing it says, since
 * a run can come and go within the time that one session leads the project.
 */
export function leaderTalk(
  items: readonly ConversationItem[],
  session: string,
  since: number,
  until: number | null,
  threads?: TeamAnswers["threads"],
  others: readonly Led[] = [],
): TeamEntry[] {
  const out: TeamEntry[] = [];
  let asked: { at: number; workstream: string } | null = null;
  let last: Extract<TeamEntry, { kind: "leader-said" }> | null = null;
  const close = () => {
    if (last) out.push(last);
    last = null;
  };
  for (const item of items) {
    // Even a framed, empty or undated user turn ends the previous thread.
    if (item.role === "user") {
      close();
      const { workstream } = item.background || framed(item.text ?? "") ? {} : readThread(item.text ?? "", threads);
      asked = item.at !== undefined && workstream ? { at: item.at, workstream } : null;
    }
    if (item.at === undefined || item.at < since || (until !== null && item.at >= until) || !item.text?.trim()) continue;
    if (item.background) {
      out.push({ kind: "background", id: `talk:${session}:${item.id}`, at: item.at, session, event: item.background, text: item.text });
    } else if (item.role === "user") {
      if (framed(item.text)) continue;
      out.push({ kind: "to-leader", id: `talk:${session}:${item.id}`, at: item.at, ...readThread(item.text, threads), session });
    } else if (item.role === "assistant" && !item.tool && !item.planEvent) {
      const [from, to] = [asked?.at ?? 0, item.at];
      const workstream = others.some((o) => o.from < to && (o.until === null || o.until > from)) ? undefined : asked?.workstream;
      last = { kind: "leader-said", id: `talk:${session}:${item.id}`, at: item.at, session, text: item.text, ...(workstream && { workstream }) };
    }
  }
  close();
  return out;
}

/**
 * The parts of a conversation as one, oldest first. Each part is in its own order already, by its place in the ledger or
 * in a log, and keeps it: a later line has an earlier time once the computer's clock was set back. Which of two parts'
 * lines came first is known only by their times. There a line counts as no earlier than the one before it in its part,
 * nor than the first line of all, and two at one time stand as the parts do.
 */
export function oneConversation(...parts: TeamEntry[][]): TeamEntry[] {
  const first = parts.flat()[0]?.at ?? 0;
  const placed: Array<{ entry: TeamEntry; from: number }> = [];
  for (const part of parts) {
    let from = first;
    for (const entry of part) {
      from = Math.max(from, entry.at);
      placed.push({ entry, from });
    }
  }
  return placed.sort((a, b) => a.from - b.from).map((p) => p.entry);
}

/**
 * The page's conversation with the own conversations of the sessions the owner picked to look at: one session, or one
 * agent's sessions in a group. Each line stays under the session it is from, and is marked as that session's own
 * (`own`): it says nothing of who led. A line the conversation has already (a leader's, read for the time it led) is
 * not added again. Nothing here is sent to anybody: it is what the owner could read in each session's own pane.
 */
export function withOwn(data: TeamPageData, own: TeamAnswers["own"], sessions: readonly string[], threads?: TeamAnswers["threads"]): TeamPageData {
  const have = new Set(data.conversation.map((e) => e.id));
  const parts = sessions.flatMap((session) => {
    const talk = own?.[session];
    if (!talk) return [];
    return [
      leaderTalk(talk.items, session, 0, null, threads)
        .filter((e) => !have.has(e.id))
        .map((e) => (e.kind === "to-leader" || e.kind === "leader-said" || e.kind === "background" ? { ...e, own: true as const } : e)),
    ];
  });
  return parts.some((p) => p.length) ? { ...data, conversation: oneConversation(data.conversation, ...parts) } : data;
}

/** One thing a session sent, as a line of the conversation. Criteria that are no longer kept are named by position (web/src/report-view.ts). */
function updateOf(u: TeamUpdate, workstream: string | null): TeamEntry {
  const { report, text, ...rest } = u;
  const task = report && (report.acceptance ? { revision: report.revision, acceptance: report.acceptance } : { revision: 0, acceptance: [] });
  return {
    ...rest,
    kind: "update",
    workstream,
    original: text,
    report: report && task && ("progress" in report ? { task, progress: report.progress } : { task, completion: report.completion, evidence: report.evidence }),
  };
}

/** The live roles in a project, each with the workstream it is for, or null for the whole project. */
const liveRoles = (board: Board, project: string) =>
  [
    ...board.designations.map((d) => ({ d, scope: null as string | null })),
    ...(board.roleScopes?.grants ?? []).map((d) => ({ d: d as DesignationView, scope: d.scope as string | null })),
  ].filter(({ d }) => d.project === project && d.state === "live");

/** One time a session led the whole project, by the engine's record of the designation it led by. */
export interface ProjectLeader {
  designation: string;
  session: string;
  from: number;
  /** When the designation ended, or null while it is live. */
  until: number | null;
}

/**
 * Who led in this scope, oldest first. Use the board's windows for the times between runs. In independent mode
 * the project leader never stands in for a workstream leader.
 */
export function projectLeaders(board: Pick<Board, "designations" | "roleScopes">, project: string, scope: string | null = null): ProjectLeader[] {
  const rows = scope === null ? board.designations : [...(board.roleScopes?.grants ?? []), ...(board.roleScopes?.ended ?? [])].filter((d) => d.scope === scope);
  return rows
    .filter((d) => d.project === project && (grants(d, OFFER) || grants(d, LEAD)))
    .map((d) => ({ designation: d.id, session: d.session, from: d.createdAt, until: d.state === "live" ? null : (d.endedAt ?? d.createdAt) }))
    .sort((a, b) => a.from - b.from);
}

/** A run as far as who led it, by its own record. An earlier engine keeps none. */
type RunLeaders = { startedAt: number; endedAt: number | null; leaders?: readonly { session: string | null; from: number; until: number | null }[] };

/** A time in which somebody led; `until` null: they still do. */
export type Led = { from: number; until: number | null };

/**
 * When another than this session led the project. During a run the run's own record says who led, and a run whose
 * record names nobody was led by somebody unknown; outside every run it is the project's designation. A moment in
 * which nobody led, such as between two appointments of the same session, is not here: it changes nobody's conversation.
 */
export function ledByOthers(led: readonly ProjectLeader[], runs: readonly RunLeaders[], session: string): Led[] {
  const out: Led[] = [];
  const other = (from: number, until: number | null) => {
    if (until === null || until > from) out.push({ from, until });
  };
  for (const r of runs)
    for (const l of r.leaders ?? [{ session: null, from: r.startedAt, until: null }]) if (l.session !== session) other(l.from, l.until ?? r.endedAt);
  const inOrder = [...runs].sort((a, b) => a.startedAt - b.startedAt);
  for (const l of led) {
    if (l.session === session) continue;
    // The parts of its time that no run covers: during one, the project's designation leads nothing.
    let from = l.from;
    for (const r of inOrder) {
      if (r.endedAt !== null && r.endedAt <= from) continue;
      if (l.until !== null && r.startedAt >= l.until) break;
      if (r.startedAt > from) other(from, r.startedAt);
      from = r.endedAt ?? Number.POSITIVE_INFINITY;
    }
    if (from < (l.until ?? Number.POSITIVE_INFINITY)) other(from, l.until);
  }
  return out;
}

/** Every session that holds a role in a project now. */
export const rolesHeld = (board: Board, project: string): string[] => [...new Set(liveRoles(board, project).map(({ d }) => d.session))].sort();

/** Keep the list read and the detail it asks for on the same immutable run scope. All Workstreams has no implicit run. */
export function runsFor(answer: TeamAnswers["runs"], scope?: string | null) {
  if (answer.execution?.mode !== "workstreams") return answer.runs;
  return scope ? answer.runs.filter((r) => r.leaderScope === scope) : [];
}

export function composeTeam(answers: TeamAnswers, context: TeamContext, now = Date.now()): TeamPageData {
  const { project } = context;
  const { board } = answers;
  const settings = board.projects.find((p) => p.project === project);
  const { execution } = answers.runs;
  const scoped = execution?.mode === "workstreams";
  const scopeId = scoped ? answers.scope : null;
  const history = runsFor(answers.runs, scopeId);
  const run = history.find((r) => r.state !== "ended") ?? history[0] ?? null;
  const open = run !== null && run.state !== "ended";
  // Only an answer about this project counts: one read for another is nobody's coordinator here.
  const coordination = scoped && answers.coordination?.project === project ? answers.coordination : null;
  // Whose words a run's goal is. The run's own record says that the coordinator wrote it, and the coordinator's record
  // of starting that run, while it is still listed, says which session that was.
  const goalOf = (r: { id: string; goalBy?: GoalBy }) =>
    r.goalBy === "delegated"
      ? { delegated: { session: coordination?.acts.find((a) => a.kind === "start-run" && a.detail.run === r.id)?.session ?? null } }
      : {};

  // ---- roles and leaders ----
  const offered = rolesFor(board, project);
  const role = (action: string): TeamRole | null => {
    const found = offered.find((r) => r.actions.includes(action));
    return found ? { id: found.id, label: found.label } : null;
  };
  const teamRole = offered.find((r) => r.actions.includes(LEAD));
  const live = liveRoles(board, project);
  const leaderOf = ({ d, scope }: (typeof live)[number]): TeamLeader => {
    const offer = d.actions.find((a) => a.action === OFFER);
    return {
      designation: d.id,
      session: d.session,
      scope,
      lacks: (teamRole?.actions ?? []).filter((a) => !grants(d, a)),
      leads: grants(d, LEAD),
      // A leader offers tasks itself only where the owner lets a designated session offer.
      offers: settings?.offers !== "designated" || !offer ? false : offer.usable,
    };
  };
  const leading = live.filter(({ d }) => grants(d, OFFER) || grants(d, LEAD)).map(leaderOf);
  // The engine says what an open run's leader lacks. A leader the board doesn't show yet is still the run's.
  const runLeader = open && run.leader && run.leaderSession ? leading.find((l) => l.designation === run.leader) : undefined;
  const address = scoped && scopeId ? execution.targets.find((t) => t.scope === scopeId && t.project === project) : undefined;
  const selected = address && leading.find((l) => l.scope === address.scope && l.designation === address.designation && l.session === address.session);
  // The board and runs are separate reads. If they disagree, wait for the next read instead of addressing a different session.
  const target =
    address &&
    address.run === (open ? run.id : null) &&
    (!open || (address.designation === run.leader && address.session === run.leaderSession)) &&
    (selected || (!address.designation && !address.session))
      ? address
      : undefined;
  const leader: TeamLeader | null = scoped
    ? (target && selected) || null
    : open
      ? run.leader && run.leaderSession
        ? {
            ...(runLeader ?? { designation: run.leader, session: run.leaderSession, scope: run.leaderScope ?? null, leads: true, offers: null }),
            lacks: run.leaderLacks,
          }
        : null
      : (leading.find((l) => l.scope === null) ?? null);

  // ---- tasks ----
  const byId = new Map(board.tasks.map((t) => [t.id, t]));
  // The workbench also has a default place for tasks the owner put nowhere. That is no workstream of the project.
  const streamOf = (task: string) => {
    const placed = context.placed.get(task);
    return answers.workstreams.some((w) => w.id === placed) ? (placed ?? null) : null;
  };
  const organized = organizes(answers.organization) ? answers.organization : null;
  const listed = new Map((organized?.sessions ?? []).map((s) => [s.session, s]));
  // Who does an independent task, once nobody holds it any more: whoever last reported on it, other than to judge it.
  const did = new Map(
    (answers.projectUpdates?.updates ?? []).flatMap((u) => (u.did === "approved" || u.did === "changes-requested" ? [] : [[u.task, u.session]])),
  );
  /**
   * The workstream of a task of no run. The owner may have put it in none: then it counts to where the session that
   * does it is placed, so that a workstream's filter has what its sessions report and ask. It moves no task.
   */
  const streamBeside = (task: string, does: string | undefined) => streamOf(task) ?? (does ? listed.get(does)?.place.workstream : null) ?? null;
  /** Where a report on it is shown: with whoever has the task, or else did it last. */
  const streamOfReport = (task: string, by: string) => streamBeside(task, byId.get(task)?.claim?.holder ?? did.get(task) ?? by);
  /** Where a question about it is shown: with whoever asks for it now, before one that gave it up. */
  const streamOfQuestion = (t: BoardTask) =>
    streamBeside(t.id, t.claim?.holder ?? t.requests[0]?.session ?? t.offers.find((o) => o.state === "held")?.to ?? did.get(t.id));
  /** What a task's buttons act on, and what the card says of it: one answer's word for all of it. */
  const standing = (t: BoardTask | undefined, w: TeamTaskView | undefined): Pick<TeamTask, "column" | "holder" | "blocker" | "proposal" | "criteria"> => {
    if (!w)
      return {
        column: t?.column ?? "waiting",
        holder: t?.claim?.holder ?? null,
        blocker: t?.claim?.blocker ?? null,
        proposal: t?.proposal
          ? {
              id: t.proposal.id,
              verdict: countingVerdict(t.proposal.reviews)?.review?.verdict ?? null,
              confirmable: t.proposal.confirmationNeeds === null,
            }
          : null,
        criteria: t ? criteriaOf(t) : [],
      };
    const [claim, proposal] = [claimOf(w), pendingOf(w)];
    const verdict = standingVerdict(w)?.verdict;
    return {
      column: runColumn(w) ?? (t && t.status === "open" && !t.claim ? t.column : "ready"),
      holder: claim?.session ?? null,
      // Its words are the board's, and only the claim's own.
      blocker: claim && t?.claim?.id === claim.id ? t.claim.blocker : null,
      proposal: proposal && {
        id: proposal.id,
        verdict: verdict === "approved" || verdict === "changes-requested" ? verdict : null,
        confirmable: proposal.confirmNeeds === null,
      },
      criteria: rubricOf(t, w),
    };
  };
  const taskOf = (rt: TeamRunTask, w: TeamTaskView | undefined, scope?: string | null): TeamTask => {
    const t = byId.get(rt.task);
    const part = board.roleScopes?.tasks.find((p) => p.task === rt.task);
    return {
      ...standing(t, w),
      id: rt.task,
      key: rt.key,
      title: w?.title ?? t?.title ?? rt.key,
      objective: t?.objective ?? "",
      workstream: scoped ? (scope ?? null) : streamOf(rt.task),
      revision: w?.revision ?? t?.revision ?? rt.revision,
      approvedRevision: rt.revision,
      moved: t ? t.project !== project : !w,
      settling: !!w && !(t && agrees(t, w)),
      dependencies: t?.dependencies ?? [],
      agent: rt.agent,
      reviewer: rt.reviewer,
      part: part?.scope ?? null,
      suspended: part?.suspended ?? false,
      needsOwner: rt.needsOwner,
      // The run's mark says whether two reviews disagree with the work: the reviews themselves still do after the owner
      // has settled it. The board's word is for an engine that doesn't say where a run's tasks stand.
      disagreement: rt.needsOwner.includes("disagreement") || (!w && !!t?.reviewDisagreement),
      asks: t ? t.requests.length + t.offers.filter((o) => o.state === "held").length : 0,
    };
  };
  type RunAnswer = TeamAnswers["runs"]["runs"][number];
  const tasksOf = (of: RunAnswer) =>
    of.tasks.map((rt) =>
      taskOf(
        rt,
        of.work?.find((w) => w.task === rt.task),
        of.leaderScope,
      ),
    );
  const statesOf = (of: RunAnswer) => (of.work ? Object.fromEntries(of.work.map((w) => [w.task, w])) : null);
  const tasks = run ? tasksOf(run) : [];
  // The page shows one run. What the owner has to settle in another is theirs all the same, and nothing else says so.
  const others = (scoped && !scopeId ? answers.runs.runs.filter((r) => !r.leaderScope) : history).filter((r) => {
    if (r === run) return false;
    const of = { run: r, tasks: tasksOf(r), taskStates: statesOf(r), sessions: [], workstreams: [] };
    return of.tasks.some((t) => taskNeeds(of, t).length > 0);
  });
  const earlier = others.map((r): EarlierRun => ({ run: r, tasks: tasksOf(r), states: statesOf(r) }));

  // ---- the conversation ----
  const line = (id: string, at: number, event: Extract<TeamEntry, { kind: "run" }>["event"]): TeamEntry => ({ kind: "run", id, at, event });
  // What the run did and what its sessions sent, its state now, and who led it with what each said.
  const work: TeamEntry[] = [];
  const state: TeamEntry[] = [];
  const leads: TeamEntry[] = [];
  const ledProject = scoped && !scopeId ? [] : projectLeaders(board, project, scopeId);
  const said = (items: readonly ConversationItem[], session: string, from: number, until: number | null) =>
    leaderTalk(items, session, from, until, answers.threads, ledByOthers(ledProject, history, session));
  // The plans of the run that is shown, and of no other: approving one creates its tasks in its own run.
  const planned = answers.plans !== null && answers.plans.run === run?.id ? answers.plans : null;
  const plans = [...(planned?.plans ?? [])].sort((a, b) => a.revision - b.revision);
  const sent = answers.updates !== null && answers.updates.run === run?.id ? answers.updates : null;
  // What independent sessions sent is part of the team's conversation where their places are organized. It has its own
  // order in the ledger, and stands among the run's lines by its times.
  const reports = answers.projectUpdates?.updates ?? [];
  const independent = reports.map((u) => updateOf(u, streamOfReport(u.task, u.session)));
  if (run) {
    work.push({ kind: "owner", id: "goal", at: run.startedAt, text: run.goal, ...goalOf(run) }, line("started", run.startedAt, "started"));
    for (const p of plans) {
      work.push(line(`plan:${p.id}`, p.proposedAt, p.author === "owner" ? "plan-edited" : "plan-proposed"));
      if (p.decidedAt !== null && (p.state === "approved" || p.state === "declined" || p.state === "stale"))
        work.push(line(`plan:${p.id}:decided`, p.decidedAt, `plan-${p.state}`));
    }
    // The last plan is the approved one, if any is: whatever was sent of its tasks came after it.
    for (const u of sent?.updates ?? []) work.push(updateOf(u, scopeId ?? streamOf(u.task)));
    if (run.state === "paused" && run.pausedAt !== null) state.push(line("paused", run.pausedAt, "paused"));
    if (run.endedAt !== null) state.push(line("ended", run.endedAt, "ended"));
    // Each leader's words for the time it led, by the engine's own record of it. An engine without one can't say whose
    // words are the run's, so none are shown and the page says so.
    const led = run.leaders ?? [{ designation: "", session: null, from: run.startedAt, until: null }];
    for (const [i, l] of led.entries()) {
      if (i > 0) leads.push({ kind: "leader-changed", id: `leader:${i}`, at: l.from, to: l.session });
      const talk = l.session === null ? null : answers.talks[l.session];
      const first = talk?.items.find((x) => x.at !== undefined)?.at;
      const why = l.session === null ? "unkept" : !talk ? "unread" : talk.cut && (first === undefined || first > l.from) ? "cut" : null;
      if (why) leads.push({ kind: "missing", id: `leader:${i}:missing`, at: l.from, of: l.session, why });
      if (talk && l.session !== null) leads.push(...said(talk.items, l.session, l.from, l.until));
      // The next leader and the run's end each have a line of their own.
      if (l.until !== null && l.until !== led[i + 1]?.from && l.until !== run.endedAt) leads.push(line(`leader:${i}:lost`, l.until, "leader-lost"));
    }
  }
  // The conversation goes on between runs. Who led then, and when, is the engine's record and nothing else. Outside
  // every run it is whoever led the whole project by a designation the board lists, for that designation's own time
  // (`projectLeaders`). During a run it is whoever that run's own record names, so what a project's leader said while
  // another session led a run, or what a workstream's leader said before its run began, is nobody's here. Runs before
  // the one shown keep their goal, their start and end, and what their leaders were told and said while they led:
  // what their sessions sent is in each session's own conversation.
  const before: TeamEntry[] = [];
  const after: TeamEntry[] = [];
  const have = new Set(leads.map((e) => e.id));
  const between = (entries: TeamEntry[]) => {
    for (const e of entries) {
      if (have.has(e.id)) continue;
      have.add(e.id);
      (run && e.at >= run.startedAt ? after : before).push(e);
    }
  };
  const duringRun = (at: number) => history.some((r) => at >= r.startedAt && (r.endedAt === null || at < r.endedAt));
  for (const [i, l] of ledProject.entries()) {
    const talk = answers.talks[l.session];
    // Outside a scoped run one session can hold several designations. Untagged native chat cannot be attributed safely.
    if (talk)
      between(said(talk.items, l.session, l.from, l.until).filter((e) => !duringRun(e.at) && (!scoped || ("workstream" in e && e.workstream === scopeId))));
    // The same session appointed again is no change of leader, and a change during a run is in that run's record.
    const last = ledProject[i - 1];
    if (last && last.session !== l.session && !duringRun(l.from)) between([{ kind: "leader-changed", id: `led:${l.designation}`, at: l.from, to: l.session }]);
  }
  const past: TeamEntry[] = [];
  for (const r of history.filter((r) => run && r !== run && r.startedAt < run.startedAt).sort((a, b) => a.startedAt - b.startedAt)) {
    past.push({ kind: "owner", id: `goal:${r.id}`, at: r.startedAt, text: r.goal, ...goalOf(r) }, line(`started:${r.id}`, r.startedAt, "started"));
    if (r.endedAt !== null) past.push(line(`ended:${r.id}`, r.endedAt, "ended"));
    for (const l of r.leaders ?? []) {
      const talk = l.session === null ? null : answers.talks[l.session];
      if (talk && l.session !== null) between(said(talk.items, l.session, l.from, l.until ?? r.endedAt));
    }
  }
  before.sort((a, b) => a.at - b.at);
  after.sort((a, b) => a.at - b.at);
  const talked = oneConversation(oneConversation(past, before), work, state, leads, after);
  // The earlier of the two begins: nothing stands before the first line of all.
  const conversation = oneConversation(...[talked, independent].sort((a, b) => (a[0]?.at ?? 0) - (b[0]?.at ?? 0))).filter(
    (e) => !scoped || (scopeId ? !("workstream" in e) || e.workstream === scopeId || (e.kind !== "update" && !e.workstream) : e.kind === "update"),
  );

  // ---- loops among this project's tasks ----
  const loops = (board.waitingLoops ?? [])
    .filter((l) => l.project === project && l.steps.length > 0 && (!scopeId || l.steps.some((s) => tasks.some((t) => t.id === s.task))))
    .map((l) => {
      const steps = l.steps.map((s) => ({ session: s.session ?? null, task: s.task, waitsOn: s.waitsOn, title: byId.get(s.waitsOn)?.title ?? null }));
      return {
        id: steps.map((s) => `${s.task}>${s.waitsOn}`).join("|"),
        sessions: l.sessions,
        steps,
        cut: l.truncated === true,
      };
    });

  // ---- everyone the page names ----
  const card = planned?.card ?? null;
  const known = new Map([...answers.unlisted, ...context.sessions].map((s) => [s.key, s]));
  const placed = new Map((answers.candidates ?? []).map((c) => [c.session, c]));
  const facts = new Map((card?.sessions ?? []).map((f) => [f.session, f]));
  const trustOf = (key: string): TeamSession["trust"] => {
    const seen = live.filter(({ d }) => d.session === key && d.lastTrust !== null).sort((a, b) => (b.d.lastSeenAt ?? 0) - (a.d.lastSeenAt ?? 0))[0];
    const trust = facts.get(key)?.trust ?? seen?.d.lastTrust ?? null;
    return trust === "verified" || trust === "corroborated" || trust === "routing" ? trust : null;
  };
  // Independent sessions' work is part of this room, so what it asks of the owner is said here too, by the Workbench's rule.
  const about = (t: BoardTask) => [
    ...new Set([
      ...(t.claim ? [t.claim.holder] : []),
      ...t.requests.map((r) => r.session),
      ...t.offers.filter((o) => o.state === "held").map((o) => o.to),
      ...(t.proposal?.reviews ?? []).map((r) => r.reviewer),
    ]),
  ];
  const ofRuns = new Set(answers.runs.runs.flatMap((r) => r.tasks.map((t) => t.task)));
  const outside = organized
    ? board.tasks
        .filter((t) => t.project === project && t.column !== "done" && t.column !== "cancelled" && !ofRuns.has(t.id) && needsOwner(t as Task))
        .map((t) => ({ id: t.id, title: t.title, workstream: streamOfQuestion(t), sessions: about(t) }))
    : [];
  const named = new Set<string>([...(answers.candidates?.map((c) => c.session) ?? []), ...listed.keys()]);
  for (const { d } of live) named.add(d.session);
  if (leader) named.add(leader.session);
  if (scoped) {
    for (const t of execution.targets) if (t.session) named.add(t.session);
    for (const r of answers.runs.runs) for (const task of r.tasks) for (const key of [task.agent, task.reviewer]) if (key) named.add(key);
    // A workstream's row names who works on it, and that can be a session its plan doesn't name.
    for (const r of answers.runs.runs) for (const key of r.sessions?.now ?? []) named.add(key);
  }
  for (const p of plans) {
    if (p.author !== "owner") named.add(p.author.session);
    for (const t of p.proposal.tasks) for (const s of [t.agent, t.reviewer]) if (s) named.add(s);
  }
  for (const t of [tasks, ...earlier.map((e) => e.tasks)].flat()) for (const s of [t.agent, t.reviewer, t.holder]) if (s) named.add(s);
  for (const e of conversation) for (const s of ["session" in e && e.session, "to" in e && e.to, "of" in e && e.of]) if (s) named.add(s);
  for (const l of loops) for (const s of l.steps) if (s.session) named.add(s.session);
  // The engine may answer a run's wake-ups with those of another run that hold one of them: they are told apart by their run.
  const wakes = (answers.wakes?.wakes ?? []).filter((w) => w.run === run?.id);
  for (const w of wakes) for (const s of [w.recipient, w.heldBy]) if (s) named.add(s);
  for (const u of answers.wakes?.unsent ?? []) if (u.recipient) named.add(u.recipient);
  for (const w of [run, ...others].flatMap((r) => r?.work ?? []))
    for (const s of [
      w.offer?.to,
      w.claim?.session,
      w.proposal?.by,
      ...w.reviews.map((r) => r.reviewer),
      ...w.found.map((f) => f.session),
      ...(w.late ?? []).map((l) => l.session),
    ])
      if (s) named.add(s);
  for (const t of run?.unfinished?.turns ?? []) named.add(t.session);
  // Who is in the run is the engine's to say: a session its plan doesn't name can be offered a task, hold one or review
  // it. What one of them asks can have come from its part, also once that is over.
  const { now: inRun, earlier: wereIn } = (open && run.sessions) || {
    now: [...(leader && open ? [leader.session] : []), ...tasks.flatMap((t) => [t.agent, t.reviewer, t.holder].filter((s): s is string => !!s))],
    earlier: [],
  };
  // A wake-up of another run that isn't finished holds later ones to its session, whichever run they are for. An uncertain
  // one is the owner's until they dismiss it or that session reads its tasks (docs/adr/0007-team-coordination-loop.md,
  // "Sent at most once").
  const projectWakes = new Map([...(answers.wakes?.wakes ?? []), ...answers.projectWakes].map((w) => [w.id, w]));
  const earlierWakes = [...projectWakes.values()]
    .filter((w) => w.run !== run?.id && w.settledAt === null && (!scoped || history.some((r) => r.id === w.run) || inRun.includes(w.recipient)))
    .map((w) => ({ ...w, of: answers.runs.runs.find((r) => r.id === w.run) ?? null }));
  for (const w of earlierWakes) named.add(w.recipient);
  const asking = new Set([...inRun, ...wereIn]);
  for (const s of inRun) named.add(s);
  const sessionAs = (key: string): TeamSession => {
    const s = known.get(key);
    const c = placed.get(key);
    const o = listed.get(key);
    const agent = s?.agent ?? c?.agent ?? o?.agent ?? key.split(":")[0];
    return {
      session: key,
      agent,
      agentName: context.agentName(agent),
      title: s?.title ?? c?.title ?? o?.title ?? null,
      open: s ? s.state !== "closed" : c ? true : o ? o.state !== "closed" : null,
      working: s?.working ?? o?.state === "running",
      state: s?.state ?? o?.state,
      trust: trustOf(key),
      replies: s?.replies ?? null,
    };
  };
  const asks = unanswered(context.requests).map((r) => ({ id: r.id, session: `${r.agent}:${r.sessionId}`, kind: r.kind, title: r.toolName }));
  const permissions = asks.filter((r) => open && asking.has(r.session));
  for (const p of permissions) named.add(p.session);
  const sessions = [...named].sort().map(sessionAs);
  // The list is newest first. An open run always wins over ended history for this workstream.
  const latestByScope = new Map<string, RunAnswer>();
  if (scoped)
    for (const entry of answers.runs.runs) {
      if (entry.leaderScope && (entry.state !== "ended" || !latestByScope.has(entry.leaderScope))) latestByScope.set(entry.leaderScope, entry);
    }

  const billing = answers.wakes?.billing?.map((b) => ({ agent: b.agent, agentName: b.name, reason: b.refuses })) ?? null;
  const used = new Set(open ? inRun.map(agentOf) : []);
  // An engine from before loops were cut project by project says only that some are missing: they can be this one's.
  const cutLoops = board.waitingLoopsMore as string[] | true | undefined;

  return {
    at: now,
    execution,
    turnsTotal: answers.runs.turns,
    target,
    // An owner can still settle a worker duty from an ended scoped run after returning to single mode.
    history: scoped ? (scopeId ? history : answers.runs.runs) : execution?.revision ? answers.runs.runs.filter((r) => r.leaderScope) : undefined,
    streams: scoped
      ? answers.workstreams.map(({ id }) => {
          const latest = latestByScope.get(id) ?? null;
          const scopeTasks = latest === run ? tasks : latest ? tasksOf(latest) : [];
          const attention: string[] = [];
          if (latest && latest.state !== "ended") {
            if (!latest.leaderSession) attention.push("Choose a leader");
            if (latest.latestPlan?.state === "proposed") attention.push("Plan waiting");
            if (latest.planBlocked || latest.planStalled) attention.push("Plan blocked");
            if (latest.turnsUsed >= latest.turnLimit) attention.push("Turn limit reached");
          }
          // By the same rule as the workstream's own "Needs you": work that a reviewer, the leader or an arbiter has
          // now isn't the owner's, though it is proposed or held.
          const of = { run: latest, tasks: scopeTasks, taskStates: latest && statesOf(latest), sessions: [], workstreams: [] };
          const kinds = new Set(scopeTasks.flatMap((t) => taskNeeds(of, t)));
          if (kinds.delete("blocker")) attention.push("Blocked work");
          // An engine that doesn't say where a run's tasks stand: what was set aside or changed is the owner's to look at.
          const untold = latest && latest.state !== "ended" && !latest.work && runProgress(latest, scopeTasks).exceptions;
          if (kinds.size || untold) attention.push("Task decision");
          const going = latest && latest.state !== "ended" ? latest : null;
          return {
            scope: id,
            run: latest,
            tasks: scopeTasks,
            attention,
            wakes: answers.wakes && [...projectWakes.values()].filter((w) => w.run === going?.id),
            permissions: asks.filter((p) => going?.sessions?.now.includes(p.session)),
          };
        })
      : undefined,
    project,
    team: teamShown(settings) && settings ? settings.team : "off",
    mode: settings?.mode ?? "off",
    pausedAll: answers.runs.pausedAll.paused,
    run,
    runScope: open && run.leaderScope !== undefined ? { workstream: run.leaderScope } : null,
    planBlocked: (open && run.planBlocked) || null,
    planStalled: (open && run.planStalled) || null,
    leader,
    // Of the session that leads now, and of no other: another leader's is another session's.
    seen: leader && lastSeen(answers.talks[leader.session]?.items ?? [], leader.session),
    planless: answers.runs.planless ?? [],
    leaders: leading
      .filter((l) => l.leads && (!scoped || (target && l.designation === target.designation && l.scope === target.scope)))
      .sort((a, b) => Number(a.scope !== null) - Number(b.scope !== null)),
    roles: { lead: role(LEAD), review: role(REVIEW), direct: role(DIRECT) },
    // The coordinator is who the engine's own view of the project names: with authority or without, it is who the
    // owner writes to about the project as a whole.
    coordinator: coordination?.coordinator ? { session: coordination.coordinator.session, designation: coordination.coordinator.designation } : null,
    coordination,
    ...(answers.coordinationUnread && { coordinationUnread: true as const }),
    candidates: answers.candidates?.map((c) => c.session) ?? null,
    recipients: answers.recipients ?? null,
    holders: rolesHeld(board, project),
    held: live.map(({ d, scope }) => ({ session: d.session, label: d.label, workstream: scope })),
    others: otherSessions(context.sessions, new Set(placed.keys())).map((s) => sessionAs(s.key)),
    sessions,
    workstreams: answers.workstreams.map((w) => ({
      id: w.id,
      name: w.name,
      purpose: w.purpose,
      archived: w.state === "archived",
      hiddenFromAgents: w.hiddenFromAgents,
    })),
    needsPlan: planned?.needsPlan ?? false,
    plans,
    card,
    tasks,
    earlier,
    conversation,
    organization: organized,
    outside,
    moreUpdates: run && !sent ? null : (sent?.more ?? 0) + (answers.projectUpdates?.more ?? 0),
    loops,
    moreLoops: cutLoops === true || cutLoops?.includes(project) === true,
    permissions,
    taskStates: run ? statesOf(run) : {},
    wakes: answers.wakes && wakes,
    earlierWakes,
    unsent: scoped && !open ? [] : (answers.wakes?.unsent ?? []),
    messaging: answers.messaging,
    turns: run ? (run.turns ?? null) : [],
    unfinished: run ? (run.unfinished ?? null) : { turns: [], more: 0 },
    billingHeld: billing && billing.flatMap((b) => (b.reason !== null && used.has(b.agent) ? [{ ...b, reason: b.reason }] : [])),
    billing,
  };
}
