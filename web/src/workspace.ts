// Display-only joins. All identifiers come from the owner's board or session registry.
// Never resolve membership by matching titles, folders, labels or Git remotes: a session's project is the id the
// engine gives it (SessionView.project), and its workstream comes from the owner's placement or the board's records.
import type { Board, BoardTask, ReviewView, TaskContext, SessionView, RequestView as PendingRequest } from "../../src/api-types.ts";
import { matchesProposal } from "./report-view.ts";
import { projectName } from "./api.ts";
import { workingRows } from "./activity.ts";
import { waitingRows } from "./waiting.ts";
import { sessionName, sessionTree, ancestorsOf } from "./sessionTree.ts";

export type Review = ReviewView;
export type Task = BoardTask & {
  stream: string;
  milestone: string;
  participants: string[];
  confirmed: TaskContext["confirmed"];
  progress: NonNullable<BoardTask["notes"][number]["report"]> | null;
};
export interface Layout {
  tasks: Record<string, { stream: string; milestone: string }>;
  sessions: Record<string, string>;
}
export const placementKey = (t: BoardTask) => JSON.stringify([t.project, t.id, t.createdAt]);
export const active = (r: Review) => r.state === "active";
export function current(t: Task, v: Review) {
  const p = t.proposal ?? t.confirmed;
  return !!p && matchesProposal(t, p, v);
}
export const reviewClass = (r: Review) => (r.counts === null ? "No verdict" : r.counts ? "Counting" : "Advisory");
export const reviewLabel = (r: Review) =>
  ({ approved: "Approved", active: "In review", "changes-requested": "Changes requested", lapsed: "Lapsed", stale: "Stale", ended: "Ended" })[r.state];
export const needsOwner = (t: Task) =>
  !!t.requests.length || t.offers.some((o) => o.state === "held") || t.reviewDisagreement || t.proposal?.confirmationNeeds === null;
export const done = (tasks: Task[]) => tasks.filter((t) => t.column === "done").length;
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
  layout: Layout,
  aliases: Record<string, { name?: string; hidden?: boolean }> = {},
  registered: { root: string; display: string }[] = [],
  now = Date.now(),
) {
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
  for (const root of [...board.projects, ...board.designations, ...board.tasks].map((p) => p.project)) if (root && !roots.has(root)) roots.set(root, root);
  // A project the engine places a listed session in is shown without a task or a registration: its sessions go there.
  // In the order of their names, not of the sessions, so the list doesn't move as sessions are used.
  const placed = new Set(tree.roots.filter((s) => s.project && !s.archived).map((s) => s.project as string));
  const byName = (a: string, b: string) => projectName(a).localeCompare(projectName(b)) || (a < b ? -1 : a > b ? 1 : 0);
  for (const id of [...placed].sort(byName)) if (!roots.has(id)) roots.set(id, id);
  if (!roots.size || board.tasks.some((t) => !t.project)) roots.set("", "");
  const projects = [...roots].map(([id, path]) => ({ id, path: id, name: id ? projectName(path || id) : "No project" }));
  const streams: { id: string; project: string; name: string }[] = [];
  const tasks = board.tasks.map((t): Task => {
    const link = layout.tasks[placementKey(t)];
    const name = link?.stream || "Task plan";
    const project = t.project ?? "";
    const stream = JSON.stringify([project, name]);
    if (!streams.some((s) => s.id === stream)) streams.push({ id: stream, project, name });
    const confirmed = t.context?.confirmed ?? null;
    const owner = t.claim?.holder ?? confirmed?.reportedBy;
    return {
      ...t,
      stream,
      milestone: link?.milestone || "Tasks",
      blocker: t.claim?.blocker ?? t.blocker,
      confirmed,
      participants: owner ? [owner] : [],
      progress: t.notes.find((n) => n.report)?.report ?? null,
    };
  });
  for (const p of projects)
    if (!streams.some((s) => s.project === p.id)) streams.push({ id: JSON.stringify([p.id, "Task plan"]), project: p.id, name: "Task plan" });
  const index = new Map(tasks.map((t) => [t.id, t]));
  const taskById = (id: string) => index.get(id)!;
  const scope = (id: string) => tasks.filter((t) => t.stream === id);
  const complete = (id: string) => scope(id).length > 0 && scope(id).every((t) => t.column === "done");
  streams.sort((a, b) => Number(complete(a.id)) - Number(complete(b.id)));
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
  /**
   * The workstream a session is shown in, with every session under it: the owner's placement of its top session
   * ("" is their choice of Unassigned), else the one workstream of its current claims and reviews. Current work in
   * several workstreams names none, and so does work that has ended.
   */
  const displayStream = (s: Listed) => {
    const root = rootOf(s);
    const placement = layout.sessions[root];
    if (placement === "" || streams.some((x) => x.id === placement)) return placement;
    return only([...(assignments.get(root) ?? [])].map((t) => t.stream));
  };
  const shown = new Set(projects.map((p) => p.id));
  /**
   * The project whose general group shows a session that has no workstream: where the engine places its top
   * session, else the one project of its board records and live designations. Undefined when that names none, or
   * when the session has a workstream or the owner's placement.
   */
  const displayProject = (s: Listed) => {
    if (displayStream(s) !== undefined) return undefined;
    const root = rootOf(s);
    const home = people.get(root)?.project;
    if (home) return shown.has(home) ? home : undefined;
    const designated = board.designations.filter((d) => d.session === root && d.state === "live").map((d) => d.project);
    return only([...(recorded.get(root) ?? []), ...designated]);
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
  const general = (project: string) => tree.roots.filter((s) => listed(s) && displayProject(s) === project);
  /** Sessions no project is known for, and those the owner placed there. */
  const unassigned = tree.roots.filter(
    (s) => !s.archived && !displayStream(s) && displayProject(s) === undefined && (listed(s) || layout.sessions[s.key] === ""),
  );
  const activeSessions = sessions.filter((s) => !archiveOwner.has(s.key) && running(s.key));
  return {
    projects,
    streams,
    tasks,
    taskById,
    scope,
    complete,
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
    titleOf,
    label,
    running,
    liveLabel,
    workingReviewers,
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
      for (const n of c.notes)
        if (n.text || n.progress || n.report)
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
        actor: o.from === "owner" ? "owner" : o.from.session,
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
        actor: "owner",
        text: "Confirmed completion",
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

/** Only a bare landing page chooses a view based on whether the owner has tasks.
 * Explicit workspace and session links must survive reload, Back and an empty session list. */
export function viewAt(url: URL, emptyBoard?: boolean) {
  const view = url.searchParams.get("view");
  if (view === "workspace" || view === "board" || view === "messages" || view === "stats") return view;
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
