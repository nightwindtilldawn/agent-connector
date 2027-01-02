// Display-only joins. All identifiers come from the owner's board or session registry.
// Never resolve membership by matching titles, folders, labels or Git remotes: a session's project is the id the
// engine gives it (SessionView.project), and its workstream comes from the owner's placement, the engine's verified
// match or the board's records, in that order.
import { shortIds } from "./short-ids.ts";
import { folderLabels } from "./folder-labels.ts";
import type {
  AutomaticPlace,
  Board,
  BoardTask,
  PlanRun,
  ReviewView,
  SessionTarget,
  SessionView,
  TaskContext,
  RequestView as PendingRequest,
  WorkstreamsSnapshot,
} from "../../src/api-types.ts";
import { placeOf } from "../../src/session-place.ts";
import { DEFAULT_GROUP, groupKey } from "../../src/browser-grouping.ts";
import { matchesProposal, readableNotes } from "./report-view.ts";
import { projectName } from "./api.ts";
import { workingRows } from "./activity.ts";
import { waitingRows } from "./waiting.ts";
import { sessionName, sessionTree, ancestorsOf } from "./sessionTree.ts";
import { marksOf, teamListingLabel } from "./team-view.ts";

export type Review = ReviewView;
export type Task = BoardTask & {
  planWork?: { run: PlanRun; work: PlanRun["work"][number]; decision: boolean };
  movedFrom?: PlanRun;
  cancelledDependency?: boolean;
  stream: string;
  milestone: string;
  participants: string[];
  confirmed: TaskContext["confirmed"];
  progress: NonNullable<BoardTask["notes"][number]["report"]> | null;
};
/** A browser's own grouping (src/browser-grouping.ts). The engine's is a WorkstreamsSnapshot, whose ids are UUIDs. */
export interface Layout {
  tasks: Record<string, { stream: string; milestone: string }>;
  sessions: Record<string, string>;
}
/** Where a top session is shown: a workstream ("" for a chosen Unassigned), else a project's general group, else Unassigned. */
export interface Placement {
  /** What decided it: the owner, a verified checkout, current work, session organization, the folder, board records, or nothing. */
  source: "choice" | "match" | "work" | "automatic" | "folder" | "records" | "none";
  /** The place session organization gave it, which can be undone. */
  automatic?: AutomaticPlace;
  stream?: string;
  project?: string;
}
/** The place of a project's tasks that have no placement. It is no workstream, whatever one is named. */
export const defaultStream = (project: string) => groupKey({ project, name: DEFAULT_GROUP });
export const placementKey = (t: BoardTask) => JSON.stringify([t.project, t.id, t.createdAt]);

/** Compare only where the title is already visible. Keep word boundaries and the original display text. */
export function inspectorObjective({ title, objective }: Pick<BoardTask, "title" | "objective">) {
  if (!objective?.trim()) return null;
  const key = (text: string) =>
    text
      .trim()
      .replace(/\s+/gu, " ")
      .replace(/[\p{Sentence_Terminal}…,:;，：； ]+$/u, "")
      .toLowerCase();
  return key(objective) === key(title) ? null : objective;
}

export const active = (r: Review) => r.state === "active";
export function current(t: Task, v: Review) {
  const p = t.proposal ?? t.confirmed;
  return !!p && matchesProposal(t, p, v);
}
export const reviewClass = (r: Review) => (r.counts === null ? "No verdict" : r.counts ? "Counting" : "Advisory");
export const reviewLabel = (r: Review) =>
  ({ approved: "Approved", active: "In review", "changes-requested": "Changes requested", lapsed: "Lapsed", stale: "Stale", ended: "Ended" })[r.state];
/** Repeated attempts can share a reviewer, verdict and revision. Add the shortest
 * unique review prefix only when those rows would otherwise look identical. */
export function reviewCaptions(rows: Review[], name: (r: Review) => string) {
  const captions = new Map<string, string>();
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const row of rows) {
    const caption = name(row) + " · Rev " + row.revision;
    captions.set(row.id, caption);
    if (seen.has(caption)) duplicates.add(caption);
    seen.add(caption);
  }
  if (duplicates.size) {
    const short = shortIds(captions.keys());
    for (const [id, caption] of captions) if (duplicates.has(caption)) captions.set(id, caption + " · " + short(id));
  }
  return captions;
}
export const needsOwner = (t: Task) =>
  !!t.requests.length ||
  t.offers.some((o) => o.state === "held") ||
  t.reviewDisagreement ||
  (t.planWork ? t.planWork.decision : t.proposal?.confirmationNeeds === null);

/** Planning counts, never a verdict on whether Team can end its run. */
export const planOpen = (t: Task) => !!t.proposal || !!t.claim || (t.column !== "done" && t.column !== "cancelled");
export const planBlocked = (t: Task) => t.column === "blocked" || !!t.blocker || !!t.cancelledDependency;
export const runLabel = (run: PlanRun) =>
  [run.state === "paused" ? "Team paused" : "Team run open", run.proposed ? "Plan awaiting approval" : run.stalled ? "Planning stalled" : ""]
    .filter(Boolean)
    .join(" · ");

export function planProgress(tasks: readonly Task[], runs: readonly PlanRun[] = [], moved: readonly Task[] = []) {
  const cancelled = tasks.filter((t) => t.column === "cancelled").length;
  const total = tasks.length - cancelled;
  const done = tasks.filter((t) => t.column === "done" && !planOpen(t)).length;
  const decisions = tasks.filter(needsOwner).length + moved.length;
  const open = tasks.some(planOpen);
  const state = !tasks.length ? "empty" : open ? "open" : !total ? "cancelled" : cancelled ? "closed" : "completed";
  // Navigation and folding keep obligations visible, even beside a full planning meter.
  const settled = !open && !!tasks.length && !decisions && !runs.length;
  const count = total ? `${done} of ${total} done` : "";
  const label = [
    state === "empty"
      ? "No tasks"
      : state === "cancelled"
        ? `Fully cancelled (${cancelled})`
        : settled && state === "closed"
          ? "Closed"
          : settled
            ? "Completed"
            : "",
    count,
    cancelled && total ? `${cancelled} cancelled` : "",
    moved.length ? "Moved work needs you" : decisions ? "Needs you" : "",
    ...runs.map(runLabel),
  ]
    .filter(Boolean)
    .join(" · ");
  return { state, settled, total, done, cancelled, decisions, label };
}

/** Describe recorded state only. Session activity is separate and never establishes a stall. */
export function planStatus(t: Task, moving?: boolean): string {
  const work = t.planWork?.work;
  if (t.movedFrom) return "Moved · Original Team run still open";
  if (work?.listed) return teamListingLabel(work.listed);
  if (work?.needsOwner.includes("late-change")) return "Late change in Team";
  if (t.column === "cancelled") return "Cancelled";
  if (t.cancelledDependency) return "Waiting on a cancelled task";
  if (t.column === "blocked") return t.claim ? "Blocked" : "Blocked by owner";
  if (t.reviewDisagreement) return "Review disagreement";
  if (t.proposal) {
    const review = latestReview(t);
    if (review?.state === "active") return "In review";
    if ((work ? work.verdict : review?.state) === "changes-requested") return "Changes requested";
    if (work && !needsOwner(t) && t.planWork?.run.state !== "ended")
      return work.verdict === "approved" ? "Review approved · Completion pending" : "Awaiting review";
    if (t.proposal.confirmationNeeds === "needs-approving-review") return "Awaiting review";
    if (t.proposal.confirmationNeeds === "changes-unread") return "Checking changes";
    return t.proposal.confirmationNeeds ? "Confirmation pending" : "Awaiting confirmation";
  }
  if (t.column === "done") return "";
  if (t.column === "waiting") return "Waiting on dependencies";
  if (t.claim) return moving === false ? "Claimed · No active turn reported" : "Claimed";
  if (t.requests.length) return "Claim requested";
  if (t.offers.some((o) => o.state === "held")) return "First contact pending";
  if (t.reservedFor) return "Offered";
  if (work?.queued) return "Queued by Team";
  if (work?.reserved) return "Reserved by Team";
  return t.assignee ? "Assigned · no claim" : "Unassigned";
}
export const ownerOf = (t: Task) => t.claim?.holder ?? t.confirmed?.reportedBy;
export function latestReview(t: Task) {
  const rows = (t.proposal ?? t.confirmed)?.reviews.filter((r) => current(t, r)) ?? [];
  // A new advisory verdict cannot replace the counting verdict used at confirmation.
  return rows.find(active) ?? rows.findLast((r) => r.counts === true) ?? rows.findLast((r) => r.counts === false) ?? rows.at(-1);
}

export function workspace(
  board: Board,
  input: SessionView[],
  requests: PendingRequest[],
  layout: Layout | WorkstreamsSnapshot,
  aliases: Record<string, { name?: string; hidden?: boolean }> = {},
  registered: { root: string; display: string }[] = [],
  now = Date.now(),
  /** Projects the owner keeps guidelines for, which stay reachable whatever else is known of them. */
  guided: string[] = [],
  /** What session organization placed by itself (docs/adr/0008-session-organization.md). */
  organized: readonly AutomaticPlace[] = [],
) {
  // An engine from before roles gives none.
  const designations = board.designations ?? [];
  const shared = "schema" in layout ? layout : null;
  const local = "schema" in layout ? null : layout;
  const sessions = input.map((s) => ({ ...s, title: sessionName(s, aliases[s.key]?.name), archived: !!aliases[s.key]?.hidden }));
  const tree = sessionTree(sessions);
  // Reuse the All sessions preference. A hidden native branch moves together.
  // Keep the original tree for task participants and historical references.
  const archiveOwner = new Map<string, string>();
  const archived = sessions.filter((s) => {
    const owner = ancestorsOf(tree, s.key).findLast((key) => aliases[key]?.hidden) ?? (s.archived ? s.key : undefined);
    if (owner) archiveOwner.set(s.key, owner);
    return owner === s.key;
  });
  const roots = new Map(registered.map((r) => [r.root, r.display]));
  for (const root of [...board.projects, ...designations, ...board.tasks].map((p) => p.project)) if (root && !roots.has(root)) roots.set(root, root);
  // A project the engine places a listed session in is shown without a task or a registration: its sessions go there.
  // In the order of their names, not of the sessions, so the list doesn't move as sessions are used.
  const placed = new Set(tree.roots.filter((s) => s.project && !s.archived).map((s) => s.project as string));
  // So is one known only by its workstreams, empty and archived ones included, or by the owner's General choice.
  for (const w of shared?.workstreams ?? []) placed.add(w.project);
  for (const c of shared?.sessions ?? []) if (c.applies && c.target.kind === "general") placed.add(c.target.project);
  for (const project of guided) if (project) placed.add(project);
  const byName = (a: string, b: string) => projectName(a).localeCompare(projectName(b)) || (a < b ? -1 : a > b ? 1 : 0);
  for (const id of [...placed].sort(byName)) if (id && !roots.has(id)) roots.set(id, id);
  if (!roots.size || placed.has("") || board.tasks.some((t) => !t.project)) roots.set("", "");
  const projects = [...roots].map(([id, path]) => ({ id, path: id, name: id ? projectName(path || id) : "No project" }));
  // The same names appear in the rail, assignment destinations and the final
  // move review. Distinguish collisions using the actual project roots.
  const rootsByName = new Map<string, string[]>();
  for (const p of projects) {
    const key = p.name.toLowerCase();
    const group = rootsByName.get(key);
    if (group) group.push(p.id);
    else rootsByName.set(key, [p.id]);
  }
  for (const ids of rootsByName.values()) {
    if (ids.length < 2) continue;
    const labels = folderLabels(ids);
    for (const p of projects) {
      const label = labels.get(p.id);
      if (label && p.id) p.name += " · " + (label.duplicate ? label.parent : p.id);
    }
  }
  const streams: { id: string; project: string; name: string; archived: boolean }[] = (shared?.workstreams ?? []).map((w) => ({
    id: w.id,
    project: w.project,
    name: w.name,
    archived: w.state === "archived",
  }));
  /** The default plan, told apart from a workstream of the same name. */
  const fallback = (project: string) => {
    const doubled = !!shared && streams.some((s) => s.project === project && s.name === DEFAULT_GROUP && s.id !== defaultStream(project));
    return { id: defaultStream(project), project, name: doubled ? DEFAULT_GROUP + " · Not placed" : DEFAULT_GROUP, archived: false };
  };
  const homes = new Map((shared?.tasks ?? []).filter((p) => p.applies).map((p) => [JSON.stringify([p.project || null, p.task, p.createdAt]), p]));
  const runs = board.planRuns ?? [];
  const runTasks = new Map(runs.flatMap((run) => run.work.map((work) => [work.task, { run, work }] as const)));
  const tasks = board.tasks.map((t): Task => {
    const project = t.project ?? "";
    const home = homes.get(placementKey(t));
    const link = home ? { stream: home.workstream, milestone: home.milestone } : local?.tasks[placementKey(t)];
    const named = link?.stream && !home ? { ...fallback(project), id: groupKey({ project, name: link.stream }), name: link.stream } : fallback(project);
    const stream = home?.workstream ?? named.id;
    if (!streams.some((s) => s.id === stream)) streams.push(named);
    const confirmed = t.context?.confirmed ?? null;
    const owner = t.claim?.holder ?? confirmed?.reportedBy;
    const member = runTasks.get(t.id);
    const team = member?.run.project === project ? member : undefined;
    const marks = team ? marksOf({ run: team.run }, { column: t.column, needsOwner: team.work.needsOwner }) : [];
    // As on Team, permission to confirm does not make a pending review the owner's job.
    // After a stop the proposal returns to the board, except work sent back to the worker.
    const confirm =
      !!t.proposal &&
      !!team &&
      team.work.verdict !== "changes-requested" &&
      (team.run.state === "ended" ? t.proposal.confirmationNeeds === null || !!team.work.evidenceFull || team.work.needsOwner.length > 0 : marks.length > 0);
    const decision = !!team?.work.listed || confirm || marks.some((r) => r === "late-change" || r === "unassignable" || r === "disagreement");
    return {
      ...t,
      // After a stop Team no longer raises marks. Keep new board disagreements
      // and suppress only the exact one the owner cleared.
      ...(team && {
        planWork: { ...team, decision },
        reviewDisagreement: marks.includes("disagreement") || (team.run.state === "ended" && t.reviewDisagreement && !team.work.disagreementCleared),
      }),
      ...(!team && member?.run.state !== "ended" && member?.work.listed?.reason === "task-moved" && { movedFrom: member.run }),
      stream,
      milestone: link?.milestone || "Tasks",
      blocker: t.claim?.blocker ?? t.blocker,
      confirmed,
      participants: owner ? [owner] : [],
      progress: t.notes.find((n) => n.report)?.report ?? null,
    };
  });
  // Every project has a place that isn't archived.
  for (const p of projects) if (!streams.some((s) => s.project === p.id && !s.archived)) streams.push(fallback(p.id));
  const index = new Map(tasks.map((t) => [t.id, t]));
  const taskById = (id: string) => index.get(id)!;
  for (const t of tasks) t.cancelledDependency = planOpen(t) && !!t.waitingOn?.some((id) => index.get(id)?.column === "cancelled");
  const groups = new Map<string, Task[]>();
  for (const task of tasks) {
    const group = groups.get(task.stream) ?? [];
    group.push(task);
    groups.set(task.stream, group);
  }
  const scope = (id: string) => groups.get(id) ?? [];
  const projectRuns = (project: string) => runs.filter((r) => r.project === project && r.state !== "ended");
  const plans = new Map(
    streams.map(({ id, project }) => {
      const list = scope(id);
      const active = projectRuns(project).filter((r) => r.stream === id || list.some((t) => t.planWork?.run === r));
      const moved = tasks.filter((t) => t.movedFrom?.stream === id && t.movedFrom.project === project);
      const progress = planProgress(list, active, moved);
      const milestones = new Map(
        [...new Set(list.map((t) => t.milestone))].map((name) => {
          const rows = list.filter((t) => t.milestone === name);
          return [
            name,
            planProgress(
              rows,
              active.filter((r) => rows.some((t) => t.planWork?.run === r)),
            ),
          ] as const;
        }),
      );
      return [id, { ...progress, active, moved, milestones }] as const;
    }),
  );
  const plan = (id: string) => plans.get(id)!;
  const settled = (id: string) => !!plans.get(id)?.settled;
  const last = (s: (typeof streams)[number]) => (s.archived ? 2 : Number(settled(s.id)));
  streams.sort((a, b) => last(a) - last(b));
  const firstStream = streams.find((s) => !s.archived && !settled(s.id) && (scope(s.id).length || plan(s.id).active.length)) ?? streams[0];
  const reviews = [
    ...new Map(
      tasks.flatMap((t) =>
        [...(t.context?.history ?? []), ...t.earlierReviews, ...(t.confirmed?.reviews ?? []), ...(t.proposal?.reviews ?? [])]
          .filter((r) => r.task === t.id)
          .map((r) => [r.id, r] as const),
      ),
    ).values(),
  ];
  const related = (t: Task) => reviews.filter((r) => r.task === t.id);
  const reviewFor = (id: string) => reviews.find((r) => r.reviewer === id && active(r)) ?? reviews.find((r) => r.reviewer === id);
  // A session can own several claims. Do not animate any task if attribution is ambiguous.
  const assignments = new Map<string, Set<Task>>();
  function link(id: string, t: Task) {
    const set = assignments.get(id) ?? new Set<Task>();
    set.add(t);
    assignments.set(id, set);
  }
  for (const t of tasks) {
    if (t.claim) link(t.claim.holder, t);
    for (const r of t.proposal?.reviews ?? []) if (active(r) && current(t, r)) link(r.reviewer, t);
  }
  const currentTask = (id: string) => (assignments.get(id)?.size === 1 ? [...assignments.get(id)!][0] : undefined);
  /** Every task a session has a current claim or review on. Rows say how many; only currentTask attributes activity. */
  const currentTasks = (id: string) => [...(assignments.get(id) ?? [])];
  /** The tasks a session holds a claim on now, however many. */
  const holding = (id: string) => tasks.filter((t) => t.claim?.holder === id);
  // The projects a session has board records in: its claims, current and ended, a confirmed report, its reviews.
  // Only read where the engine places the session's folder in no project (displayProject below).
  const recorded = new Map<string, Set<string>>();
  function note(id: string, t: Task) {
    if (t.project) recorded.set(id, (recorded.get(id) ?? new Set<string>()).add(t.project));
  }
  for (const t of tasks) {
    for (const c of [...(t.claim ? [t.claim] : []), ...t.endedClaims]) note(c.holder, t);
    if (t.confirmed) note(t.confirmed.reportedBy, t);
  }
  for (const r of reviews) note(r.reviewer, taskById(r.task));
  const waiting = new Set(waitingRows(input, requests).map((w) => w.key));
  const candidates = new Set(workingRows(input, waiting).map((x) => x.key));
  const people = new Map(sessions.map((s) => [s.key, s]));
  const personFor = (id: string) => people.get(id);
  // A visible root can still be a subordinate with an unknown or absent parent.
  const canPlaceSession = (key: string) => people.has(key) && personFor(key)?.parentKey === undefined;
  const titleOf = (id: string) => personFor(id)?.title ?? id;
  const label = (id: string) => (people.has(id) ? titleOf(id) + " · " + id : id);
  function blockedHolder(id: string) {
    const task = currentTask(id);
    return task?.claim?.holder === id && task.column === "blocked";
  }
  const running = (id: string) => candidates.has(id) && (people.get(id)?.executionUntil ?? 0) > now && !blockedHolder(id);
  const liveLabel = (id: string) => {
    const s = people.get(id);
    if (waiting.has(id)) return "Needs you";
    if (blockedHolder(id)) return "Blocked";
    if (running(id)) return "Working";
    return !s || s.state === "running" ? "Unknown" : s.state === "closed" ? "Closed" : "Idle";
  };
  const workingReviewers = (rows: Review[]) =>
    new Set(
      rows
        .filter((r) => active(r) && currentTask(r.reviewer) === taskById(r.task) && current(taskById(r.task), r) && running(r.reviewer))
        .map((r) => r.reviewer),
    );
  type Listed = (typeof sessions)[number];
  const rootOf = (s: Listed) => ancestorsOf(tree, s.key).at(-1) ?? s.key;
  const only = <T>(values: T[]) => (new Set(values).size === 1 ? values[0] : undefined);
  const choices = new Map((shared?.sessions ?? []).flatMap((c) => (c.applies ? [[c.session, c.target] as const] : [])));

  const automatics = new Map((shared ? organized : []).map((p) => [p.session, p]));
  const matches = new Map((shared?.matches ?? []).flatMap((m) => (m.applies ? [[m.session, m.workstream] as const] : [])));
  /** The owner's own choice for a top session, or undefined: it is placed automatically. */
  const choiceOf = (key: string): SessionTarget | undefined => {
    if (!local) return choices.get(key);
    const placement = local.sessions[key];
    if (placement === "") return { kind: "unassigned" };
    return streams.some((x) => x.id === placement) ? { kind: "workstream", workstream: placement } : undefined;
  };
  /** The workstream the engine verified a top session's checkout for. The owner's choice comes first. */
  const matchOf = (key: string) => matches.get(key);
  /**
   * Where a top session is shown, and by what: the order of src/session-place.ts, which Team asks too. The project is
   * where the engine places the session, else the one project of its board records and live designations. An automatic
   * place holds in that project only, and in a workstream that is there. Null as the choice: as if the owner had made none.
   */
  const placementOf = (key: string, choice: SessionTarget | null | undefined = choiceOf(key)): Placement => {
    const home = people.get(key)?.project;
    const designated = designations.filter((d) => d.session === key && d.state === "live").map((d) => d.project);
    const names = [...(recorded.get(key) ?? []), ...designated];
    const now = [...(assignments.get(key) ?? [])];
    const unplaced = (t: Task) => t.stream === defaultStream(t.project ?? "");
    const automatic = automatics.get(key);
    const holds =
      automatic &&
      (home ?? only(names)) === automatic.project &&
      streams.some((s) => s.id === automatic.workstream && s.project === automatic.project && !s.archived);
    const place = placeOf({
      choice,
      match: matchOf(key),
      work: now.map((t) => (unplaced(t) ? null : t.stream)),
      unplaced: only(now.filter(unplaced).map((t) => t.stream)),
      automatic: holds ? automatic.workstream : undefined,
      home,
      recorded: names,
    });
    if (place.source === "automatic") return { ...place, source: "automatic", automatic };
    return place;
  };
  /**
   * What is known of a top session's place once the owner's choice is cleared. Only the engine can say, as it clears it,
   * whether an earlier match still holds (`retained`, its workstream) or whether the session's folder is verified in a
   * bound checkout (`unverified`). When neither is so, it shows in `otherwise`.
   */
  const automaticOf = (key: string) => {
    const chosen = !!choiceOf(key);
    const retained = chosen ? shared?.matches.find((m) => m.session === key)?.workstream : undefined;
    const unverified = chosen && !retained && !!shared?.bindings.some((b) => b.state === "active");
    return { retained, unverified, otherwise: placementOf(key, null) };
  };
  /** The workstream a session is shown in, with every session under it. "" is the owner's choice of Unassigned. */
  const displayStream = (s: Listed) => placementOf(rootOf(s)).stream;
  const shown = new Set(projects.map((p) => p.id));
  /** The project whose general group shows a session. Undefined when it has a workstream, is Unassigned, or none is known. */
  const displayProject = (s: Listed) => {
    const { project } = placementOf(rootOf(s));
    return project !== undefined && shown.has(project) ? project : undefined;
  };
  // A session that only reviews is listed with its reviews, not beside the sessions doing the work. One that holds
  // a claim, or has sessions under it, is a working session whatever it has reviewed: its reviews stay listed too.
  const works = (s: Listed) => holding(s.key).length > 0 || tree.children.has(s.key);
  const listed = (s: Listed) => !s.archived && (!reviewFor(s.key) || works(s));
  /** A workstream's working sessions: those shown in it, but for the ones that only reviewed in it. */
  const members = (stream: string) =>
    tree.roots.filter(
      (s) => !s.archived && displayStream(s) === stream && (works(s) || !reviews.some((r) => r.reviewer === s.key && taskById(r.task).stream === stream)),
    );
  /** A project's sessions that belong to no workstream. */
  const general = (project: string) =>
    tree.roots.filter((s) => !s.archived && (listed(s) || choiceOf(s.key)?.kind === "general") && displayProject(s) === project);
  /** Sessions no project is known for, and those the owner placed there. */
  const unassigned = tree.roots.filter(
    (s) => !s.archived && !displayStream(s) && displayProject(s) === undefined && (listed(s) || choiceOf(s.key)?.kind === "unassigned"),
  );
  const activeSessions = sessions.filter((s) => !archiveOwner.has(s.key) && running(s.key));
  return {
    projects,
    streams,
    tasks,
    taskById,
    scope,
    plan,
    settled,
    firstStream,
    decisions: tasks.filter((t) => t.movedFrom || needsOwner(t)),
    projectRuns,
    reviews,
    related,
    reviewFor,
    currentTask,
    currentTasks,
    holding,
    members,
    sessions,
    tree,
    personFor,
    canPlaceSession,
    titleOf,
    label,
    running,
    waiting,
    liveLabel,
    workingReviewers,
    choiceOf,
    matchOf,
    placementOf,
    automaticOf,
    displayStream,
    displayProject,
    general,
    unassigned,
    archived,
    archiveOwner,
    activeSessions,
  };
}

/** What a session's row says it is working on: its one task, or how many when no single task can be named. */
export const workSummary = (tasks: Task[]) => (tasks.length === 1 ? tasks[0].title : tasks.length ? tasks.length + " current tasks" : "No current task");

export function activityOf(tasks: Task[], reviews: Review[]) {
  type Event = {
    id: string;
    at: number;
    actor: string;
    task: string;
    text: string;
    kind: "Tasks" | "Reviews";
    proposal?: string;
    review?: Review;
    revision?: number;
  };
  const rows: Event[] = [];
  for (const t of tasks) {
    const base = { task: t.id, kind: "Tasks" as const };
    for (const c of [...t.endedClaims, ...(t.claim ? [{ ...t.claim, notes: t.notes }] : [])]) {
      rows.push({ ...base, id: c.id, actor: c.holder, at: c.acquiredAt, text: "Claimed task" });
      for (const n of readableNotes(c.notes))
        rows.push({
          ...base,
          id: c.id + "-" + n.seq,
          actor: c.holder,
          at: n.at,
          text: n.text || n.progress || "Progress report",
          revision: n.report?.revision,
        });
    }
    for (const o of [...t.offers, ...t.endedOffers])
      rows.push({
        ...base,
        id: o.id,
        actor: o.from === "owner" || o.from === "plan" ? o.from : o.from.session,
        at: o.createdAt,
        text: "Offer to " + o.to + " · " + o.state,
        revision: o.revision,
      });
    const p = t.proposal ?? t.confirmed;
    if (p) rows.push({ ...base, id: p.id, at: p.at, actor: ownerOf(t)!, text: "Proposed completion", proposal: p.id, revision: p.revision });
    if (t.confirmed)
      rows.push({
        ...base,
        id: t.confirmed.id + "-accepted",
        at: t.confirmed.confirmedAt,
        actor: t.confirmed.confirmedBy ? "engine" : "owner",
        text: t.confirmed.confirmedBy ? "Completed by the project's rule" : "Confirmed completion",
        proposal: t.confirmed.id,
        revision: t.confirmed.acceptedRevision,
      });
  }
  for (const r of reviews)
    rows.push({
      id: r.id,
      kind: "Reviews",
      actor: r.reviewer,
      task: r.task,
      at: r.verdictAt ?? r.endedAt ?? r.takenAt,
      text: reviewLabel(r),
      review: r,
      proposal: r.proposal,
      revision: r.revision,
    });
  return rows.sort((a, b) => b.at - a.at);
}

/**
 * What the Workbench shows of its tasks. Once they were read they are never taken away for a read that failed: they
 * stay, marked as not updated ("stale"), and are read again by themselves. `grouped`: the grouping was read, or has
 * had its time.
 */
export function boardShown(now: { loaded: boolean; failed: boolean; disconnected: boolean; unsupported: boolean; grouped: boolean }) {
  const unread = now.failed || now.disconnected;
  if (!now.loaded) return unread ? "unavailable" : "loading";
  if (now.unsupported) return "unsupported";
  return !now.grouped ? "loading" : unread ? "stale" : "current";
}

const retiredBoard = (view: string | null) => view === "board" || view === "board-legacy";

export function boardRedirect(href: string) {
  const url = new URL(href);
  if (!retiredBoard(url.searchParams.get("view"))) return null;
  url.searchParams.set("view", "workspace");
  return url;
}

/** Only a bare landing page chooses a view based on whether the owner has tasks or workstreams.
 * Explicit workspace and session links must survive reload, Back and an empty session list. */
export function viewAt(url: URL, emptyBoard?: boolean) {
  const view = url.searchParams.get("view");
  if (retiredBoard(view)) return "workspace";
  if (view === "workspace" || view === "messages" || view === "stats" || view === "usage") return view;
  if (!view && !url.searchParams.get("session")) return emptyBoard === undefined ? "home" : emptyBoard ? null : "workspace";
  return null;
}
export function sessionUrl(href: string, key: string | null, workspace: boolean) {
  const url = new URL(href);
  if (key) url.searchParams.set("session", key);
  else url.searchParams.delete("session");
  if (workspace) url.searchParams.set("view", "workspace");
  else if (key) url.searchParams.delete("view");
  else url.searchParams.set("view", "sessions");
  return url;
}
