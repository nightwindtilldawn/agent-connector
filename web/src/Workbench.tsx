import { useState, useEffect, useRef, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import "./workspace.css";
import { Activity } from "./WorkstreamActivity.tsx";
import type { WorkstreamActivityRow } from "../../src/api-types.ts";
import { useDragMotion } from "./useDragMotion.ts";
import { ancestorsOf } from "./sessionTree.ts";
import { SessionTitle } from "./SessionTitle.tsx";
import { sessionTails } from "./session-labels.ts";
import { InitiativeSettingsPanel } from "./InitiativeSettings.tsx";
import { InitiativePanel } from "./InitiativePanel.tsx";
import { NewSession } from "./NewSession.tsx";
const NEW_SESSION = "New session";
const INITIATIVES = "Initiative decisions";
import { AgentLogo } from "./AgentLogo.tsx";
import { ResizeHandle } from "./ResizeHandle.tsx";
import { ScopeControls } from "./ScopeControls.tsx";
import { Responsibilities } from "./Responsibilities.tsx";
import { ReportView } from "./ReportView.tsx";
import { completionReportView, reportTarget, verdictBody, findingCriterion } from "./report-view.ts";
import { guidelineProjects, type GuidelinesListState } from "./guidelines-view.ts";
import { AGENTS, api, messaging, type Session, type PendingRequest } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import { guidelineDrafts, useGuidelinesList } from "./BoardGuidelines.tsx";
import { canOffer } from "./BoardOffers.tsx";
import { SEPARATION } from "./BoardReviews.tsx";
import { confirmationNeed, notApplied, ON_TEAM_PAGE } from "./confirmation.ts";
import { TaskCard, TaskEvidenceList } from "./TaskCard.tsx";
import { GroupingPreview, SUGGEST } from "./GroupingPreview.tsx";
import type { AutomaticPlaces } from "../../src/api-types.ts";
import { ProjectSettings } from "./ProjectSettings.tsx";
import { SessionOrganization } from "./SessionOrganization.tsx";
import { arriveAt } from "./team-jump.ts";
import { teamShown } from "./team-view.ts";
import { rememberTeamProject, TeamRoom } from "./TeamRoom.tsx";
import { teamProjects } from "./team-setup.ts";
import { Actions, Button, Dialog, TeamIcon } from "./ui/index.ts";
import type { AgentWriteMode, Board, OfferView, WorkstreamImportEntry } from "../../src/api-types.ts";
import { ImportGrouping } from "./ImportGrouping.tsx";
import {
  arrange,
  insertBeside,
  nothingToShow,
  Organization,
  pageStorage,
  placeTarget,
  placeValue,
  type Arrangement,
  type CheckoutRequest,
  type GroupingState,
} from "./organization.ts";
import { CREATE_JOIN, ArchiveWorkstream, boundTo, CheckoutChange, Checkouts, ManageWorkstream, NewWorkstream, PlaceSessions } from "./Workstreams.tsx";
import { hasOperations, OperationsPanel, pendingOperations, useOperations, type Operations } from "./OperationApprovals.tsx";
import { importTaskFile, TaskForms, type TaskFormKind, type TaskFormsState, unfinished } from "./taskForms.ts";
import { FORM_TITLES, TaskActions, TaskFormBody } from "./TaskForms.tsx";
import {
  workspace,
  activityOf,
  current,
  active,
  needsOwner,
  reviewClass,
  reviewLabel,
  latestReview,
  ownerOf,
  workSummary,
  planOpen,
  planStatus,
  planBlocked,
  runLabel,
  type planProgress,
  placementKey,
  defaultStream,
  type Task,
  type Review,
} from "./workspace.ts";

type Props = {
  changes: EventTarget;
  input: Session[];
  requests: PendingRequest[];
  aliases: Record<string, { name?: string; hidden?: boolean }>;
  setArchived: (key: string, hidden: boolean) => void;
  nameStartedSession: (key: string, name: string) => void;
  session?: string;
  openSession: (key?: string) => void;
  conversation: (showExecution: boolean) => React.ReactNode;
  inspector: (assignment: React.ReactNode, onSource: () => void) => React.ReactNode;
  inbox: React.ReactNode;
  onLanding?: (empty: boolean) => void;
  onSessions: () => void;
  onSettings: (section?: "messaging" | "capabilities") => void;
  settingsOpen?: boolean;
  disconnected: boolean;
  /** The Team room is shown in place of the workstreams: the app's Team destination (docs/team.md, "The Team room"). */
  team?: boolean;
  /** Opens the Team room. The project it opens on is remembered first. */
  onTeam?: () => void;
  /** Leaves the Team room for the task workspace, where a task opens. */
  onWorkspace?: () => void;
};
const IMPORT = "Import this browser's grouping";
const CREATE = "New workstream";
const ARCHIVE = "Archive workstream";
const MOVE = "Move sessions";
const CHECKOUT = { bind: "Bind a checkout", rebind: "Rebind a checkout", unbind: "Unbind a checkout" };
const TASK_FORM = "Task form";
const OPERATIONS = "Operations";
/** One task in the inspector. The second when nothing in it is for the owner to decide. */
const DECISIONS = "Task decisions";
const RECORD = "Task record";
/** What a dialog about the shared grouping is about, named by id: another task or place may be opened behind it. */
interface SessionDrag {
  key: string;
  revision: number;
  placement: string;
}
/** Whether the workbench can write into a session's conversation: the rule its own composer is shown by (ReplyBox.tsx). */
const canReply = (s: Session | undefined): boolean | undefined => (s ? s.reply?.kind === "composer" || (!s.reply && !!s.reachable) : undefined);
const streamType = "application/x-agent-connector-stream";
const dragType = "application/x-agent-connector-session";
interface Subject {
  drop?: SessionDrag;
  join?: { key: string; revision: number; placement: string };
  project?: string;
  stream?: string;
  checkout?: CheckoutRequest;
  /** For a move: the earlier matches it is of, instead of all the sessions shown there, and the place offered first. */
  matched?: string[];
  start?: string;
}
/** One for the page: an import that is running, and what was last read, outlast a visit to another view. */
let grouping: Organization | undefined;
function organization() {
  grouping ??= new Organization(pageStorage, { read: api.workstreams, write: api.changeWorkstreams });
  return grouping;
}
/** One for the page as well: what the owner typed outlasts the board failing to load and a visit to another view. */
let taskForms: TaskForms | undefined;
function ownerForms() {
  taskForms ??= new TaskForms({
    add: api.importTasks,
    update: api.updateTask,
    board: () => api.workspace(AbortSignal.timeout(15_000)),
    grouping: () => organization().get().snapshot,
    place: (task, to, expectedRevision) => organization().placeTask(task, { ...to, create: "" }, expectedRevision),
  });
  return taskForms;
}
export function Workbench(props: Props) {
  const [org] = useState(organization);
  const [forms] = useState(ownerForms);
  const formState = useSyncExternalStore(forms.subscribe, forms.get);
  const operations = useOperations(props.changes);
  const state = useSyncExternalStore(org.subscribe, org.get);
  const arranged = useMemo(() => arrange(state), [state]);
  useEffect(() => {
    // Reading only: another window of this browser may have changed its grouping or begun to follow the engine's.
    const look = () => org.sync();
    look();
    window.addEventListener("storage", look);
    return () => window.removeEventListener("storage", look);
  }, [org]);
  useEffect(
    () =>
      watchQuery(
        props.changes,
        (signal) => org.refresh(signal),
        () => {},
      ),
    [props.changes, org],
  );
  // The first answer decides which grouping is drawn. A slow one doesn't keep the page: it starts read-only.
  const [waited, stopWaiting] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => stopWaiting(true), 3000);
    return () => clearTimeout(timer);
  }, []);
  const [board, receive] = useState<Board>();
  const [registered, register] = useState<{ root: string; display: string }[]>([]);
  const [error, fail] = useState(false);
  useEffect(
    () =>
      watchQuery(
        props.changes,
        (signal) => api.workspace(signal),
        (result) => {
          receive(result);
          forms.observe(result.tasks);
          fail(false);
        },
        () => fail(true),
      ),
    [props.changes, forms],
  );
  useEffect(
    () =>
      watchQuery(
        props.changes,
        (signal) => messaging.get<{ registered: { root: string; display: string }[] }>("projects", signal),
        (data) => register(data.registered),
        () => register([]),
      ),
    [props.changes],
  );
  const guidelines = useGuidelinesList(props.changes);
  const held = useSyncExternalStore(guidelineDrafts.subscribe, guidelineDrafts.held);
  const guided = useMemo(() => guidelineProjects([], guidelines.list?.projects ?? [], held), [guidelines.list, held]);
  const landing = props.onLanding;
  const asked = operations.view?.open.length ?? (operations.problem ? 0 : null);
  const nothing = board && !error ? nothingToShow(board.tasks.length, state, waited, asked) : null;
  useEffect(() => {
    if (nothing !== null) landing?.(nothing);
  }, [nothing, landing]);
  const unsupported = !!board?.tasks.some((t) => !t.context);
  if (!board || error || props.disconnected || unsupported || (!state.snapshot && !state.problem && !waited))
    return (
      <main className="workspaceRoot pad">
        {props.inbox}
        <p role="status">
          {error || props.disconnected
            ? "Workspace unavailable. Check the engine connection and try again."
            : unsupported
              ? "This engine does not provide task context. Restart Agent Connector to load the current engine."
              : "Loading workspace…"}
        </p>
        <button type="button" className="set-button" onClick={props.onSessions}>
          Sessions
        </button>
        {formState.form && unfinished(formState.form) && <p>Your unfinished task form is kept. You can go on with it once tasks are available.</p>}
        {/* Operations are read on their own: one can be waiting whatever became of the tasks. */}
        {hasOperations(operations) && <OperationsPanel changes={props.changes} operations={operations} />}
      </main>
    );
  return (
    <Workspace
      {...props}
      board={board}
      registered={registered}
      guidelines={guidelines}
      guided={guided}
      org={org}
      state={state}
      arranged={arranged}
      forms={forms}
      formState={formState}
      operations={operations}
    />
  );
}
const date = (at: number | null) => (at === null ? "Unknown" : new Date(at).toLocaleString());
const icons = {
  next: "m9 6 6 6-6 6",
  back: "m11 5-7 7 7 7M4 12h16",
  close: "M6 6l12 12M6 18 18 6",
  panel: "M3 4h18v16H3zM9 4v16",
  right: "M3 4h18v16H3zM15 4v16",
  folder: "M2 6q0-2 2-2h5l3 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2z",
  layers: "m2 7 10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5",
  plan: "M9 6h12M9 12h12M9 18h12M2 5l2 2 2-3M2 12l2 2 2-3M2 19l2 2 2-3",
  activity: "M2 12h5l3-8 4 16 3-8h5",
  sessions: "M3 4h15v12H8l-5 4zM21 8v13l-4-3h-5",
  shield: "M12 2l9 4v5q0 7-9 11-9-4-9-11V6zM8 12l3 3 5-6",
  check: "m5 12 5 5L20 7",
  alert: "M12 7v6m0 3v.5M12 2a10 10 0 1 0 .01 0",
  plus: "M12 5v14M5 12h14",
  box: "M3 4h18v5H3zM5 9v11h14V9m-9 4h4",
  restore: "M3 4h18v5H3zM5 9v11h14V9m-7 8v-5m-3 3 3-3 3 3",
  diamond: "M12 2l10 10-10 10L2 12z",
  report: "M5 2h10l5 5v15H5zM14 2v6h6M9 12h7m-7 4h5",
  link: "m9 15 6-6m-4-3 2-2a5 5 0 1 1 7 7l-3 3M7 10l-3 3a5 5 0 1 0 7 7l2-2",
  clock: "M12 2a10 10 0 1 0 .01 0M12 6v6l4 2",
  search: "M10 3a7 7 0 1 0 .01 0M15 15l6 6",
  moon: "M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10z",
};
function I({ name, size = 16 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg
      aria-hidden
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={icons[name]} />
    </svg>
  );
}
function Tool({ name, hint, action, ref }: { name: keyof typeof icons; hint: string; action: () => void; ref?: React.Ref<HTMLButtonElement> }) {
  return (
    <button ref={ref} type="button" className="wb-btn square" aria-label={hint} title={hint} onClick={action}>
      <I name={name} size={18} />
    </button>
  );
}
const status = (t: Task) =>
  ({ in_progress: "In progress", blocked: "Blocked", waiting: "Waiting", ready: "Ready", done: "Done", cancelled: "Cancelled" })[t.column];
function Tag({ t }: { t: Task }) {
  return <span className={"wb-tag " + t.column}>{status(t)}</span>;
}
type StatusSource = { session: string } | { task: Task } | { workingReviewers: number };
function byArrows(e: React.KeyboardEvent) {
  if (!["ArrowDown", "ArrowUp", "Home", "End", "ArrowRight", "ArrowLeft"].includes(e.key)) return;
  const target = e.target as HTMLElement;
  if (target.matches("input,select")) return;
  // Tab reaches every action. In navigation, Up and Down visit each row once.
  const nav = e.currentTarget.classList.contains("navScroll");
  const row = nav ? target.closest(".line,.branchLine") : target.matches(".archiveAction") ? target.closest(".branchLine") : null;
  const primary = row?.querySelector<HTMLElement>(":scope > button:not(.square)") ?? target;
  const nodes = Array.from(e.currentTarget.querySelectorAll<HTMLElement>("button:not(:disabled,.archiveAction),summary")).filter(
    (n) => n.getClientRects().length && !(nav && n.matches(".line > .square,.branchLine > .branchToggle")),
  );
  const i = nodes.indexOf(primary);
  if (i < 0) return;
  if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
    const control = row?.querySelector<HTMLElement>(":scope > [aria-expanded]") ?? target;
    const toggle = control.tagName === "SUMMARY" ? (control.parentElement as HTMLDetailsElement).open : control.getAttribute("aria-expanded");
    if (toggle !== null && String(toggle) === String(e.key === "ArrowLeft")) {
      e.preventDefault();
      control.click();
    }
    return;
  }
  e.preventDefault();
  nodes[e.key === "Home" ? 0 : e.key === "End" ? nodes.length - 1 : Math.max(0, Math.min(nodes.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
}
function Meter({ progress }: { progress: ReturnType<typeof planProgress> }) {
  return (
    <span className="wbMeter">
      {progress.total > 0 && <progress value={progress.done} max={progress.total} aria-label="Plan tasks complete" aria-valuetext={progress.label} />}
      <span>{progress.label}</span>
    </span>
  );
}
const views = ["Plan", "Activity", "Sessions"] as const;
type View = (typeof views)[number];
type Place = {
  stream: string;
  project?: string;
  view: View;
  task?: string;
  review?: Review;
  recorded?: WorkstreamActivityRow;
  event?: string;
};
export function Workspace({
  board,
  registered,
  guidelines,
  guided,
  input,
  requests,
  aliases,
  setArchived,
  nameStartedSession,
  changes,
  session,
  openSession,
  conversation,
  inspector,
  inbox,
  onSessions,
  onSettings,
  settingsOpen,
  team: teamView,
  onTeam,
  onWorkspace,
  org,
  state,
  arranged,
  forms,
  formState,
  operations,
}: Props & {
  board: Board;
  registered: { root: string; display: string }[];
  guidelines: GuidelinesListState;
  /** The projects that have guidelines, or an unsaved text of them, whatever else is known of them. */
  guided: string[];
  org: Organization;
  state: GroupingState;
  arranged: Arrangement;
  forms: TaskForms;
  formState: TaskFormsState;
  operations: Operations;
}) {
  const { layout } = arranged;
  /** Whether the engine's grouping is drawn, so that ids are workstreams' own. */
  const shared = "schema" in layout;
  const [proposals, receiveInbox] = useState<import("../../src/api-types.ts").InitiativeView | null>();
  const currentRevision = state.snapshot?.revision;
  // Undefined starts the read. Null means this engine has no service.
  const inactive = proposals === null;
  useEffect(() => {
    if (inactive || currentRevision === undefined) return;
    return watchQuery(changes, api.initiatives, receiveInbox, () => receiveInbox(undefined));
  }, [changes, inactive, currentRevision]);
  const [organized, receivePlaces] = useState<AutomaticPlaces | null>(null);
  // An engine from before session organization has no such route, and places nothing by itself.
  useEffect(() => watchQuery(changes, api.automaticPlaces, receivePlaces, () => undefined), [changes]);
  const initiatives = !state.problem && proposals && proposals.items.length && proposals.revision === currentRevision ? proposals : undefined;
  const waitingProposals = initiatives?.items.filter((r) => r.state === "pending").length ?? 0;
  const locked = !arranged.saves || state.busy;
  const [notice, notify] = useState("");
  const [hushed, hush] = useState<string | null>(null);
  const [archiveNotice, announceArchive] = useState("");
  /** Runs a change of the grouping. A refusal is shown in its own words, and the page reads everything again. */
  async function regroup(run: () => unknown) {
    notify("");
    try {
      await run();
    } catch (error) {
      notify(error instanceof Error ? error.message : "Could not save the grouping.");
      changes.dispatchEvent(new Event("change"));
    }
  }
  function saveGrouping(q: Task, f: FormData) {
    const name = String(f.get("stream")).trim();
    const milestone = String(f.get("milestone")).trim() || "Tasks";
    const project = q.project ?? "";
    const show = (stream: string) => set((now) => (now.task === q.id ? { stream, view: "Plan", task: q.id } : now));
    return regroup(async () => {
      if (!shared) {
        const stream = name || "Task plan";
        org.saveLocal((old) => ({ ...old, tasks: { ...old.tasks, [placementKey(q)]: { stream, milestone } } }));
        return show(JSON.stringify([project, stream]));
      }
      const workstream = String(f.get("target") ?? "") || null;
      if (!name && streams.some((x) => x.id === workstream && x.archived))
        throw new Error("That workstream is archived. Choose another or name a new one. Nothing was saved.");
      if (!workstream && !name && milestone !== "Tasks" && milestone !== q.milestone)
        throw new Error("The default plan keeps no milestones. Choose a workstream or name a new one. Nothing was saved.");
      const id = await org.placeTask(
        { project: q.project, id: q.id, createdAt: q.createdAt, expectedTaskRevision: q.revision },
        { workstream, create: name, milestone: milestone === "Tasks" ? "" : milestone },
      );
      show(id ?? defaultStream(project));
    });
  }
  /** Shows top sessions where the owner chose (`value`, a place as organization.ts writes one). All of them, or none. */
  function placeSessions(keys: string[], value: string, done = () => {}) {
    return regroup(async () => {
      // At the revision that was drawn: what the owner confirmed is no newer than what they saw.
      if (shared) await org.change({ action: "place-sessions", sessions: keys, target: placeTarget(value) }, state.snapshot?.revision);
      else
        org.saveLocal((old) => {
          const others = Object.fromEntries(Object.entries(old.sessions).filter(([key]) => !keys.includes(key)));
          return { ...old, sessions: value === "auto" ? others : { ...others, ...Object.fromEntries(keys.map((key) => [key, value])) } };
        });
      done();
    });
  }
  const [subject, about] = useState<Subject>({});
  /** Opens a dialog about the shared grouping. */
  function present(name: string, what: Subject) {
    notify("");
    about(what);
    popup(name);
  }
  function bringOver() {
    popup(IMPORT);
    void org.preview();
  }
  async function act(run: () => Promise<unknown>, local?: (reason: string | null) => void) {
    // A project editor reports beside its own control. A delayed save there must never dismiss another form.
    if (!local) notify("");
    try {
      const done = (await run()) as { result?: { state?: string; reason?: string } };
      const refusal = notApplied(done?.result ?? {});
      if (local) local(refusal);
      else if (refusal) notify(refusal);
      else {
        notify("Changes saved.");
        popup("");
      }
    } catch (error) {
      (local ?? notify)(error instanceof Error ? error.message : "Could not apply that change.");
    } finally {
      changes.dispatchEvent(new Event("change"));
    }
  }
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    const expiry = Math.min(...input.map((s) => s.executionUntil ?? Infinity).filter((at) => at > now));
    if (!Number.isFinite(expiry)) return;
    const timer = setTimeout(() => tick(Date.now()), Math.max(0, expiry - Date.now()));
    return () => clearTimeout(timer);
  }, [now, input]);
  const data = useMemo(
    () =>
      workspace(board, input, requests, layout, aliases, registered, Math.max(now, Date.now()), guided, shared ? initiatives : undefined, organized?.places),
    [board, input, requests, layout, aliases, registered, now, guided, shared, initiatives, organized],
  );
  const {
    projects,
    streams,
    tasks,
    taskById,
    scope,
    plan,
    settled,
    firstStream,
    decisions,
    projectRuns,
    reviews,
    related,
    reviewFor,
    currentTask,
    currentTasks,
    holding,
    members: mainMembers,
    sessions,
    tree,
    personFor,
    canPlaceSession,
    titleOf,
    label,
    running,
    liveLabel,
    workingReviewers,
    choiceOf,
    matchOf,
    displayStream,
    displayProject,
    general,
    unassigned,
    archived,
    archiveOwner,
    activeSessions,
  } = data;
  // Use all sessions, before search, activity or tree filtering. A filtered result keeps the same cue.
  const tails = useMemo(
    () =>
      sessionTails(
        sessions.map((x) => x.key),
        titleOf,
      ),
    [sessions, titleOf],
  );
  const archiveCount = sessions.filter((x) => x.archived).length;
  const archiveBusy = sessions.some((x) => archiveOwner.has(x.key) && running(x.key));
  const archiveLabel = (key: string) => (archiveOwner.has(key) ? " · Archived" : "");
  const activity = useMemo(() => activityOf(tasks, reviews), [tasks, reviews]);
  const record = (id: string) => projects.find((p) => p.id === id) ?? projects[0];
  const projectFor = (id: string) => streams.find((s) => s.id === id) ?? streams[0];
  const reviewerGroup = (stream: string) => reviews.filter((r) => taskById(r.task).stream === stream);
  const agent = (id: string) => personFor(id)?.agent ?? id.split(":")[0];
  const provider = (id: string) => AGENTS[agent(id)]?.short ?? agent(id);
  const face = (id: string) => <AgentLogo agent={agent(id)} label={provider(id)} size={16} />;
  function role(id: string) {
    if (tree.parentOf.has(id)) return "Native subagent";
    if (holding(id).length) return "Claim holder";
    if (reviewFor(id)?.state === "active") return "Reviewer";
    return board.designations?.find((d) => d.session === id && d.project === project.id && d.state === "live")?.label ?? "Session";
  }
  const start: Place = { stream: firstStream.id, view: "Plan" };
  const [saved, set] = useState(start);
  // The project a session is being started in from the Team room, while that dialog is open there.
  const [startingIn, startIn] = useState<string | null>(null);
  // An open task stays open, with its decisions, when another window places it elsewhere.
  const opened = saved.project === undefined ? tasks.find((x) => x.id === saved.task) : undefined;
  const loc = opened && opened.stream !== saved.stream ? { ...saved, stream: opened.stream } : streams.some((s) => s.id === saved.stream) ? saved : start;
  function indicatorStatus(source: StatusSource) {
    if ("session" in source) {
      const session = source.session;
      return { state: liveLabel(session), moving: running(session) };
    }
    if ("workingReviewers" in source) {
      const count = source.workingReviewers;
      return { state: "Reviewing", moving: count > 0, title: count + (count === 1 ? " reviewer working" : " reviewers working") };
    }
    const task = source.task;
    if (task.column !== "in_progress") return { state: status(task), moving: false };

    // A live session on an old report or a different task is not evidence for this row.
    const working = workingReviewers(task.proposal?.reviews ?? []);
    for (const id of task.participants) {
      if (currentTask(id) === task && running(id)) working.add(id);
    }
    const activity = [...working].map((id) => (task.claim?.holder === id ? "Holder " : "Reviewer ") + titleOf(id) + " is working");
    return {
      state: working.size ? "Working" : "In progress",
      moving: working.size > 0,
      title: status(task) + " · " + (activity.length ? activity.join(", ") + " · Turn may concern other work" : "No active execution reported"),
    };
  }

  const [left, L] = useState(true),
    [right, R] = useState(true),
    [width, W] = useState(innerWidth);
  const [lw, setLW] = useState(282),
    [rw, setRW] = useState(336);
  const [overlay, show] = useState<"left" | "right">(),
    [modal, showModal] = useState(""),
    [reference, focusEvidence] = useState<number>();
  const binding = useRef("");
  function identity() {
    return t
      ? JSON.stringify([
          placementKey(t),
          t.revision,
          t.claim?.id,
          t.proposal?.id,
          t.confirmed?.id,
          t.notes[0]?.seq,
          t.requests.map((r) => r.id),
          t.offers.map((o) => [o.id, o.state]),
        ])
      : "";
  }
  function popup(name: string) {
    if (modal === IMPORT && !name) org.close();
    if (modal === TASK_FORM && !name) forms.close();
    binding.current = identity();
    showModal(name);
  }
  const [expanded, expand] = useState<string[]>([]),
    [folded, fold] = useState<string[]>([]);
  // Default from the current projection. Reopening a once-finished milestone reveals it.
  const [milestoneFolds, setMilestoneFolds] = useState<Record<string, boolean>>({});
  const milestoneKey = (id: string, name: string) => JSON.stringify([id, name]);
  // Reveal a newly selected session once, including links opened outside the tree.
  // Later polling must not undo a deliberate collapse.
  const revealed = useRef<string | undefined>(undefined);
  const [reselection, reselect] = useState(0);
  const revealFrame = useRef<number | undefined>(undefined);
  useLayoutEffect(
    () => () => {
      if (revealFrame.current !== undefined) cancelAnimationFrame(revealFrame.current);
      revealed.current = undefined;
    },
    [session, reselection],
  );
  useLayoutEffect(() => {
    if (!session) {
      revealed.current = undefined;
      return;
    }
    if (revealed.current === session) return;
    const item = data.personFor(session);
    if (!item) return;
    revealed.current = session;
    const parents = ancestorsOf(data.tree, session);
    const unfold = parents.map((k) => "children-nav-" + k);
    const groups: string[] = [];
    if (data.archiveOwner.has(session)) groups.push("archived");
    else {
      const id = data.displayStream(item);
      const home = data.displayProject(item);
      // A reviewer with no separate session row lives under its actual review.
      const review = !parents.length && data.reviewFor(session);
      const placed = review && (id ? data.members(id) : home !== undefined ? data.general(home) : data.unassigned).some((s) => s.key === session);
      const reviewStream = review && !placed ? data.taskById(review.task).stream : undefined;
      const st = data.streams.find((x) => x.id === (reviewStream ?? id));
      if (st) {
        unfold.push(st.id, st.project);
        if (review && reviewStream) {
          groups.push("reviewGroup" + reviewStream);
          if (!active(review)) {
            const history = JSON.stringify(["history", "nav", reviewStream]);
            groups.push(history, history + review.task);
          }
        }
        if (st.archived) groups.push("archivedStreams");
        else if (data.settled(st.id)) groups.push("completed");
      } else if (home !== undefined) {
        unfold.push(home);
        groups.push("general" + home);
      } else groups.push("unassigned");
    }
    fold((old) => old.filter((x) => !unfold.includes(x)));
    expand((old) => [...new Set([...old, ...groups])]);
    revealFrame.current = requestAnimationFrame(() => {
      const railNode = rail.current;
      const row =
        railNode?.querySelector(".person.chosen") ??
        Array.from(railNode?.querySelectorAll<HTMLElement>(".reviewLine") ?? []).find((n) => n.dataset.reviewer === session);
      row?.scrollIntoView({ block: "nearest" });
    });
  }, [session, data, reselection]);
  const [query, search] = useState("");
  const scroller = useRef<HTMLDivElement>(null),
    rail = useRef<HTMLDivElement>(null),
    searchInput = useRef<HTMLInputElement>(null);
  const positions = useRef(new Map<string, number>()),
    selections = useRef(new Map<string, Place>());
  const [activeOnly, activeMode] = useState(false),
    [filter, filterBy] = useState("All tasks"),
    [feed, feedBy] = useState("All"),
    [display, displayOptions] = useState(false);
  const [props, columns] = useState<string[]>([]);
  const scrollKey = loc.project ?? loc.stream + loc.view,
    navKey = query ? "search" : activeOnly ? "live" : "tree";
  useLayoutEffect(() => {
    if (!session && scroller.current) scroller.current.scrollTop = positions.current.get(scrollKey) ?? 0;
  }, [scrollKey, session]);
  useLayoutEffect(() => {
    if ((width < 760 ? overlay === "left" : left) && rail.current) rail.current.scrollTop = positions.current.get(navKey) ?? 0;
  }, [navKey, left, overlay, width]);
  const remember = (key: string) => (e: React.UIEvent<HTMLDivElement>) => positions.current.set(key, e.currentTarget.scrollTop);
  function visible(q: Task) {
    return (
      filter === "All tasks" ||
      (filter === "Open"
        ? planOpen(q)
        : filter === "Needs you"
          ? needsOwner(q)
          : filter === "Blocked"
            ? planBlocked(q)
            : filter === "Cancelled"
              ? q.column === "cancelled"
              : related(q).length > 0)
    );
  }
  const [focusRequest, requestFocus] = useState(0);

  useLayoutEffect(() => {
    if (focusRequest) {
      searchInput.current?.focus();
      searchInput.current?.select();
    }
  }, [focusRequest]);
  useEffect(() => {
    const quick = (e: KeyboardEvent) => {
      if (settingsOpen || modal || document.querySelector("dialog[open]")) return;
      if (
        ((e.ctrlKey || e.metaKey) && ["k", "p"].includes(e.key.toLowerCase())) ||
        (e.key === "/" && !(e.target as HTMLElement).matches("input,select,textarea"))
      ) {
        e.preventDefault();
        if (width < 760) show("left");
        else L(true);
        requestFocus((x) => x + 1);
      }
      if (e.key === "Escape") {
        displayOptions(false);
        search("");
      }
    };
    window.addEventListener("keydown", quick);
    return () => window.removeEventListener("keydown", quick);
  }, [modal, width, settingsOpen]);
  const openNav = useRef<HTMLButtonElement>(null);
  const openInspector = useRef<HTMLButtonElement>(null);
  const small = width < 1020,
    tiny = width < 760;

  const nav = tiny ? overlay === "left" : left,
    inspect = small ? overlay === "right" : right;
  const leftMax = Math.min(390, width - (inspect && !small ? 270 : 0) - 420);
  const rightMax = Math.min(520, width - (nav ? Math.min(lw, leftMax) : 0) - 420);
  const a = tiny ? Math.min(width - 30, 310) : Math.max(218, Math.min(lw, leftMax)),
    b = small ? Math.min(width - 30, 380) : Math.max(270, Math.min(rw, rightMax));
  useEffect(() => {
    const resize = () => {
      // Keep the open pane when it docks, even if it was collapsed on an earlier wide layout. On the
      // way back down, keep the pane the keyboard is in and leave the other one out of the way.
      if (overlay === "left" && innerWidth >= 760) {
        L(true);
        show(undefined);
      } else if (overlay === "right" && innerWidth >= 1020) {
        R(true);
        show(undefined);
      } else if (!tiny && innerWidth < 760 && document.activeElement?.closest(".wb .rail")) show("left");
      else if (!small && innerWidth < 1020 && document.activeElement?.closest(".wb .inspection")) show("right");
      W(innerWidth);
    };
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [tiny, small, overlay]);
  const stream = projectFor(loc.stream),
    project = record(loc.project ?? stream.project),
    list = scope(stream.id);
  const t = tasks.find((x) => x.id === loc.task && x.stream === loc.stream),
    r = t && related(t).find((x) => x.id === loc.review?.id),
    s = session ? { key: session, title: titleOf(session) } : undefined;
  function savePosition() {
    if (scroller.current) positions.current.set(scrollKey, scroller.current.scrollTop);
  }
  function go(place: Place, details = false) {
    savePosition();
    if (place.project === undefined && (place.task || !selections.current.has(place.stream + place.view)))
      selections.current.set(place.stream + place.view, place);
    displayOptions(false);
    set(place);
    if (session) openSession(undefined);
    popup("");
    search("");
    show(small && details ? "right" : undefined);
    if (details) R(true);
  }
  /** What was last selected in a workstream's view, unless that task is in another workstream now. */
  function resume(id: string, view: View): Place {
    const place = selections.current.get(id + view);
    return place && (!place.task || scope(id).some((q) => q.id === place.task)) ? place : { stream: id, view };
  }
  function visit(id: string) {
    if (id !== loc.stream) filterBy("All tasks");
    fold((old) => old.filter((k) => k !== id && k !== projectFor(id).project));
    go(loc.stream === id && loc.project === undefined && !s ? { stream: id, view: "Plan" } : resume(id, "Plan"));
  }
  const revealTask = useRef("");
  /** The Team page opened the task, and its button is gone: the focus goes to the task's own heading, in its details. */
  const revealFocused = useRef(false);
  const taskHeading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    if (revealTask.current) {
      document.getElementById(revealTask.current)?.scrollIntoView({ block: "nearest" });
      if (revealFocused.current) arriveAt(taskHeading.current);
      revealTask.current = "";
      revealFocused.current = false;
    }
  });
  // ---- the owner's task forms ----
  const { form, outcome } = formState;
  const file = useRef<HTMLInputElement>(null);
  /** A new task starts in the project that is open, and in the workstream where the shared grouping can take it. */
  function newTask() {
    notify("");
    const placed = loc.project === undefined && shared && !!arranged.saves && !stream.archived && stream.id !== defaultStream(stream.project);
    forms.openNew(project.id, placed ? stream.id : "");
    popup(TASK_FORM);
  }
  function editTask(kind: Exclude<TaskFormKind, "new">, id: string) {
    notify("");
    forms.openFor(
      kind,
      board.tasks.find((x) => x.id === id),
    );
    popup(TASK_FORM);
  }
  async function importFile(chosen: File | undefined) {
    if (!chosen) return;
    notify("");
    notify(await importTaskFile(chosen, api.importTasks));
    if (file.current) file.current.value = "";
    changes.dispatchEvent(new Event("change"));
  }
  // A form that was saved closes its dialog, and its task is opened as soon as the board shows it.
  const toOpen = useRef("");
  useEffect(() => {
    if (!outcome) return;
    notify(outcome.message);
    if (modal === TASK_FORM) {
      toOpen.current = outcome.task;
      showModal("");
    }
    forms.seen();
  }, [outcome, modal, forms]);
  useEffect(() => {
    const made = toOpen.current && tasks.find((x) => x.id === toOpen.current);
    if (!made) return;
    toOpen.current = "";
    pick(made, undefined, "Plan");
  });
  function pick(task: Task, review?: Review, view: View = loc.view) {
    go({ stream: task.stream, view, task: task.id, review }, true);
    if (view === "Plan") {
      if (!visible(task)) filterBy("All tasks");
      const key = milestoneKey(task.stream, task.milestone);
      setMilestoneFolds((old) => ({ ...old, [key]: false }));
      revealTask.current = task.id;
    }
  }
  function chat(key: string) {
    if (key === session) reselect((n) => n + 1);
    savePosition();
    displayOptions(false);
    openSession(key);
    popup("");
    show(undefined);
    R(true);
    search("");
  }
  function panel(side: "left" | "right") {
    const on = side === "left" ? nav : inspect;
    if (side === "left" ? tiny : small) show(on ? undefined : side);
    else (side === "left" ? L : R)(!on);
  }
  // Keep identity inside this Workbench. Only an opaque drag token leaves the window.
  const dragging = useRef<(SessionDrag & { token: string }) | null>(null);
  const motion = useDragMotion(state.snapshot);
  const sourceRow = useRef<HTMLElement | null>(null);
  const ordering = useRef<{ id: string; token: string; revision: number; settled: boolean } | null>(null);
  const [marker, mark] = useState<{ id: string; after: boolean } | null>(null);
  const collapsed = (id: string) => folded.includes(id) && !motion.revealed.includes(id);
  // Regrouping remounts the whole subtree. Follow the focused control by its
  // identity within this stream, never by row position or the current selection.
  const navFocus = useRef<{ id: string; closed: boolean; key?: string } | null>(null);
  useLayoutEffect(() => {
    const prior = navFocus.current;
    if (!prior || prior.closed === settled(prior.id)) return;
    const st = streams.find((x) => x.id === prior.id);
    if (st && !st.archived && rail.current && document.activeElement === document.body) {
      if (settled(prior.id) && !expanded.includes("completed")) {
        expand((old) => [...old, "completed"]);
        return;
      }
      if (!settled(prior.id) && folded.includes(st.project)) {
        fold((old) => old.filter((id) => id !== st.project));
        return;
      }
      navFocus.current = null;
      const row = rail.current.querySelector<HTMLElement>(`[data-stream-row="${CSS.escape(st.id)}"]`);
      const control = prior.key ? row?.querySelector<HTMLElement>(`[data-nav-key="${CSS.escape(prior.key)}"]`) : null;
      if (control?.getClientRects().length) control.focus();
      if (document.activeElement === document.body) row?.querySelector<HTMLButtonElement>(".streamLink")?.focus();
    } else navFocus.current = null;
  });
  const [hovered, hover] = useState<string | null>(null);
  function stopDrag() {
    if (!sourceRow.current) return;
    sourceRow.current = null;
    dragging.current = null;
    ordering.current = null;
    motion.finish();
    mark(null);
    hover(null);
  }
  // A refresh can remove the source before dragend. The window drop listener
  // runs after a row has validated its payload, including drops outside the rail.
  useLayoutEffect(() => {
    if (sourceRow.current && (!sourceRow.current.isConnected || locked || (dragging.current ?? ordering.current)?.revision !== currentRevision)) stopDrag();
    const cancel = (e: KeyboardEvent) => {
      if (e.key === "Escape") stopDrag();
    };
    window.addEventListener("dragend", stopDrag);
    window.addEventListener("drop", stopDrag);
    window.addEventListener("keydown", cancel);
    return () => {
      window.removeEventListener("dragend", stopDrag);
      window.removeEventListener("drop", stopDrag);
      window.removeEventListener("keydown", cancel);
    };
  });
  function dragCurrent(d: SessionDrag) {
    return shared && arranged.saves === "engine" && d.revision === currentRevision && !archiveOwner.has(d.key) && joinPlacement(d.key) === d.placement;
  }
  function dragOverRail(e: React.DragEvent<HTMLElement>) {
    const d = dragging.current;
    if (!d && !ordering.current) return;
    if (locked || (d && !dragCurrent(d)) || (ordering.current && ordering.current.revision !== currentRevision)) return stopDrag();
    const branch = d && e.target instanceof Element ? e.target.closest<HTMLElement>("[data-reveal]")?.dataset.reveal : undefined;
    motion.over(e.currentTarget, e.clientY, branch);
  }
  function leaveRail(e: React.DragEvent) {
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    motion.leave();
    mark(null);
    hover(null);
  }
  function orderTarget(id: string, project: string) {
    const enabled = shared && !locked && arranged.saves === "engine" && id !== defaultStream(project);
    function insertion(e: React.DragEvent) {
      const from = ordering.current;
      if (
        !from ||
        !enabled ||
        !snapshot ||
        from.revision !== currentRevision ||
        !e.dataTransfer.types.includes(streamType) ||
        from.settled !== settled(id) ||
        from.settled !== settled(from.id)
      )
        return;
      const box = e.currentTarget.firstElementChild!.getBoundingClientRect();
      const after = e.clientY >= box.top + box.height / 2;
      const order = snapshot.workstreams.filter((w) => w.project === project && w.state === "active").map((w) => w.id);
      const next = insertBeside(order, from.id, id, after);
      if (next) return { next, after, from };
    }
    return {
      "data-stream-row": id,
      "data-insert": marker?.id === id ? (marker.after ? "after" : "before") : undefined,
      onDragOver(e: React.DragEvent) {
        if (!ordering.current) return;
        const hit = insertion(e);
        if (!hit) return mark(null);
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        mark((old) => (old?.id === id && old.after === hit.after ? old : { id, after: hit.after }));
      },
      onDragLeave(e: React.DragEvent) {
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) mark((old) => (old?.id === id ? null : old));
      },
      onDrop(e: React.DragEvent) {
        if (!ordering.current) return;
        e.preventDefault();
        const hit = insertion(e);
        stopDrag();
        if (!hit || e.dataTransfer.getData(streamType) !== hit.from.token) return;
        if (rail.current) motion.measure(rail.current, project, hit.next);
        void regroup(async () => {
          try {
            const reply = await org.change({ action: "reorder", project: project || null, order: hit.next }, hit.from.revision);
            if (!reply.changed) motion.cancelMove();
          } catch (error) {
            motion.cancelMove();
            throw error;
          }
        });
      },
    };
  }
  function dropTarget(to: string, row = to) {
    const accepts = (e: React.DragEvent) => {
      const d = dragging.current;
      return !locked && !!d && e.dataTransfer.types.includes(dragType) && dragCurrent(d) && placeValue(choiceOf(d.key)) !== to;
    };
    return {
      "data-drop-target": hovered === row || undefined,
      onDragOver(e: React.DragEvent) {
        if (!accepts(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        hover(row);
      },
      onDragLeave(e: React.DragEvent) {
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) hover((old) => (old === row ? null : old));
      },
      onDrop(e: React.DragEvent) {
        const d = dragging.current;
        if (!d || !e.dataTransfer.types.includes(dragType)) return;
        e.preventDefault();
        const valid = accepts(e) && d.token === e.dataTransfer.getData(dragType);
        stopDrag();
        if (valid) present(MOVE, { drop: d, start: to });
      },
    };
  }
  function disclosure(key: string, title: React.ReactNode, body: React.ReactNode, cls = "", destination?: string) {
    const open = expanded.includes(key);
    return (
      <details
        key={key}
        className={cls}
        open={open}
        onToggle={(e) => {
          if (e.target !== e.currentTarget) return;
          const next = e.currentTarget.open;
          expand((old) => (old.includes(key) === next ? old : next ? [...old, key] : old.filter((x) => x !== key)));
        }}
      >
        <summary data-nav-key={"details:" + key} {...(destination !== undefined && dropTarget(destination, key))}>
          <span className="navChevron">
            <I name="next" size={14} />
          </span>
          {title}
        </summary>
        {open && body}
      </details>
    );
  }
  // Ellipsis can split a word across flex items. Give the button the unsplit
  // title, retaining the visible disambiguator and the other row information.
  function sessionName(id: string, ...details: Array<string | undefined>) {
    const title = titleOf(id);
    const cue = tails.get(id);
    return [title, cue && !title.includes(cue) ? cue : undefined, provider(id), ...details].filter(Boolean).join(" · ");
  }
  function sessionLabel(id: string) {
    const title = titleOf(id),
      tail = tails.get(id);
    return (
      <span className="sessionName">
        <SessionTitle className="session-title" title={title} cue={tail} />
        {tail && !title.includes(tail) && <span className="session-tail">{tail}</span>}
      </span>
    );
  }
  function person(id: string, detail?: string, forTask?: Task, inTree = false) {
    const movable = inTree && !locked && shared && arranged.saves === "engine" && canPlaceSession(id) && !archiveOwner.has(id);
    const showStatus = !forTask || currentTask(id) === forTask;
    return (
      <button
        type="button"
        key={id}
        data-id={id}
        data-nav-key={"session:" + id}
        draggable={movable}
        onDragStart={(e) => {
          const placement = movable && joinPlacement(id);
          if (!placement || currentRevision === undefined) return e.preventDefault();
          const token = crypto.randomUUID();
          sourceRow.current = e.currentTarget;
          dragging.current = { key: id, placement, revision: currentRevision, token };
          e.dataTransfer.effectAllowed = "move";
          e.dataTransfer.setData(dragType, token);
        }}
        onDragEnd={stopDrag}
        aria-label={sessionName(id, detail, showStatus ? liveLabel(id) : undefined)}
        title={showStatus ? label(id) + " · " + role(id) + " · " + liveLabel(id) : label(id)}
        aria-description={personFor(id)?.cwd || personFor(id)?.project || undefined}
        className={"wb-btn person " + (session === id ? "chosen" : "")}
        onClick={() => chat(id)}
      >
        {face(id)}
        {sessionLabel(id)}
        {detail && <small>{detail}</small>}
        {showStatus ? <StatusIndicator {...indicatorStatus({ session: id })} /> : <I name="next" size={14} />}
      </button>
    );
  }
  function archiveAction(id: string, row = false) {
    const owner = archiveOwner.get(id);
    const target = owner ?? id;
    if (!personFor(target) || (row && target !== id)) return null;
    const action = !owner ? "Archive session" : owner === id ? "Restore session" : "Restore parent session";
    const hint = action + " · " + titleOf(target);
    const note = owner ? "" : " Archiving does not stop running agents.";
    return (
      <button
        type="button"
        className={"wb-btn archiveAction" + (row ? " square" : "")}
        data-nav-key={"archive:" + id}
        aria-label={hint}
        title={hint + (tree.children.has(target) ? " and its subagents" : "") + " on this device. Conversation history is kept." + note}
        onClick={(event) => {
          const branch = row && !owner && event.detail === 0 ? event.currentTarget.closest(".sessionBranch") : null;
          const nearby =
            branch?.nextElementSibling?.querySelector<HTMLElement>(".person") ??
            branch?.previousElementSibling?.querySelector<HTMLElement>(".person") ??
            branch?.parentElement?.closest(".sessionBranch")?.querySelector<HTMLElement>(".person") ??
            branch?.closest("details")?.querySelector("summary");
          setArchived(target, !owner);
          announceArchive((owner ? "Restored " : "Archived ") + titleOf(target) + "." + note);
          if (row && event.detail === 0) {
            requestAnimationFrame(() => {
              if (nearby?.isConnected) nearby.focus();
              else rail.current?.querySelector<HTMLElement>(".archivedGroup > summary")?.focus();
            });
          }
        }}
      >
        <I name={owner ? "restore" : "box"} />
        {!row && <span>{owner ? (owner === id ? "Restore" : "Restore parent") : "Archive"}</span>}
      </button>
    );
  }
  function memberRow(id: string, context: "nav" | "sessions" | Task = "nav", depth = 0): React.ReactNode {
    const q = typeof context === "object" ? context : undefined;
    const children = (tree.children.get(id) ?? []).filter((c) => (q ? q.participants.includes(c.key) : archiveOwner.get(c.key) === archiveOwner.get(id)));
    const key = "children-" + (typeof context === "string" ? context : context.id) + "-" + id;
    const open = !folded.includes(key);
    const detail = q
      ? (id === q.claim?.holder ? "Claim holder" : "Reported by") + archiveLabel(id)
      : depth && personFor(id)?.archived
        ? "Archived separately"
        : undefined;
    const branch = (name: React.ReactNode) => (
      <div className="branchLine" style={{ paddingInlineStart: `min(${depth * 18}px, 20%)` }}>
        {children.length ? (
          <button
            type="button"
            className="wb-btn square branchToggle"
            data-nav-key={"children:" + id}
            aria-expanded={open}
            aria-label={"Toggle children of " + titleOf(id)}
            title={(open ? "Collapse" : "Expand") + " native subagents"}
            onClick={() => toggle(folded, fold, key)}
          >
            <I name="next" size={14} />
          </button>
        ) : (
          <span className="branchSlot" />
        )}
        {name}
        {context === "nav" && archiveAction(id, true)}
      </div>
    );
    return (
      <div className="sessionBranch" key={id}>
        {context === "sessions" ? sessionLine(id, undefined, branch) : branch(person(id, detail, q, context === "nav"))}
        {open && children.map((c) => memberRow(c.key, context, depth + 1))}
      </div>
    );
  }
  function reviewRow(v: Review) {
    return (
      <button
        type="button"
        data-reviewer={v.reviewer}
        data-nav-key={"review:" + v.id}
        className={"wb-btn reviewLine " + (r === v && !s ? "chosen" : "")}
        key={v.id}
        onClick={() => pick(taskById(v.task), v)}
      >
        {face(v.reviewer)}
        <span>
          <b className={active(v) ? "blue" : ""}>
            {reviewLabel(v)}
            {v.counts !== null && " · " + reviewClass(v) + " now"}
          </b>
          <small>
            {v.proposal} · rev {v.revision} · {v.id}
            {archiveLabel(v.reviewer)}
          </small>
        </span>
        {active(v) && current(taskById(v.task), v) ? <StatusIndicator {...indicatorStatus({ session: v.reviewer })} /> : <I name="next" size={14} />}
      </button>
    );
  }
  function group(rows: Review[], compact = false, context = "sessions") {
    if (!rows.length) return null;
    const key = JSON.stringify(["history", context, compact ? rows[0].task : taskById(rows[0].task).stream]);
    const live = rows.filter(active),
      past = rows.filter((v) => !active(v));
    const sessionRows = context === "sessions";
    const history = [...new Set(past.map((v) => v.task))].map((id) => {
      const subset = past.filter((v) => v.task === id);
      const groups = [...new Set(subset.map((v) => JSON.stringify([v.proposal, v.revision])))].map((pid) => {
        const vs = subset.filter((v) => JSON.stringify([v.proposal, v.revision]) === pid);
        return (
          <div key={pid} className="proposalGroup">
            <small>
              {vs[0].proposal} · rev {vs[0].revision}
              {current(taskById(id), vs[0]) ? "" : " · Historical"}
            </small>
            {vs.map((v) => (sessionRows ? sessionLine(v.reviewer, v) : reviewRow(v)))}
          </div>
        );
      });
      return compact ? groups : disclosure(key + id, taskById(id).title + " · " + subset.length, groups, "historyTask");
    });
    return (
      <>
        {rows.some((v) => taskById(v.task).context?.more) && <small>Earlier reviews omitted · latest 200 per task plus current proposal.</small>}
        {live.map((v) =>
          sessionRows ? (
            sessionLine(v.reviewer, v)
          ) : (
            <div key={v.id} className="reviewNode">
              {!compact && <small>{taskById(v.task).title}</small>}
              {reviewRow(v)}
            </div>
          ),
        )}
        {!!past.length && disclosure(key, "Review history · " + past.length, history, "history")}
      </>
    );
  }
  function navStream(id: string) {
    const st = projectFor(id),
      all = reviewerGroup(id),
      busy = workingReviewers(all).size;
    const key = "reviewGroup" + id,
      open = expanded.includes(key),
      n = all.filter(active).length;
    return (
      <div
        className="streamNav"
        key={id}
        {...orderTarget(id, st.project)}
        onFocusCapture={(e) => {
          navFocus.current = { id, closed: settled(id), key: e.target.dataset.navKey };
        }}
        onBlurCapture={() => {
          const prior = navFocus.current;
          // A detached button also blurs. Let the layout effect transfer that focus first.
          queueMicrotask(() => {
            if (navFocus.current === prior) navFocus.current = null;
          });
        }}
      >
        <div
          data-reveal={collapsed(id) && !st.archived ? id : undefined}
          {...(!st.archived && id !== defaultStream(st.project) && dropTarget(id))}
          className={"line " + (loc.project === undefined && loc.stream === id && !s ? "chosen" : "")}
        >
          <button
            type="button"
            className="wb-btn square streamToggle"
            data-nav-key="toggle"
            aria-expanded={!collapsed(id)}
            aria-label={"Toggle " + st.name}
            onClick={() => toggle(folded, fold, id)}
          >
            <I name="next" size={14} />
          </button>
          <button
            type="button"
            className="wb-btn streamLink"
            data-nav-key="stream"
            onClick={() => visit(id)}
            draggable={shared && !locked && !!snapshot && arranged.saves === "engine" && !st.archived && id !== defaultStream(st.project)}
            onDragStart={(e) => {
              if (!e.currentTarget.draggable || currentRevision === undefined) return e.preventDefault();
              const token = crypto.randomUUID();
              sourceRow.current = e.currentTarget;
              ordering.current = { id, revision: currentRevision, token, settled: settled(id) };
              e.dataTransfer.effectAllowed = "move";
              e.dataTransfer.setData(streamType, token);
            }}
            onDragEnd={stopDrag}
          >
            <span>
              {st.name}
              <small className="planNote">{plan(id).label}</small>
            </span>
          </button>
          {plan(id).decisions > 0 && (
            <span className="attentionDot" role="img" aria-label="Task decision needed" title="Task decision needed in this workstream" />
          )}
        </div>
        {!collapsed(id) && (
          <div className="nested">
            {mainMembers(id).map((p) => memberRow(p.key))}
            {!!all.length &&
              disclosure(
                key,
                <>
                  Reviews
                  <span className="reviewCount" title={busy + " reviewers working across " + n + " open reviews"}>
                    {busy ? busy + " working" : n ? n + " open" : "History"}
                  </span>
                  {!open && busy > 0 && <StatusIndicator {...indicatorStatus({ workingReviewers: busy })} />}
                </>,
                <>
                  {!!n && (
                    <small className="reviewScope">
                      {n} open {n === 1 ? "review" : "reviews"}
                    </small>
                  )}
                  {group(all, false, "nav")}
                </>,
                "reviewGroup",
              )}
          </div>
        )}
      </div>
    );
  }
  /** A project's sessions that belong to no workstream, under the project and after its workstreams. */
  function navGeneral(id: string) {
    const rows = general(id);
    if (!rows.length) return null;
    return (
      <div className="streamNav" key="general">
        {disclosure(
          "general" + id,
          <>
            General sessions
            <span className="count" title="Sessions in this project that belong to no workstream">
              {rows.length}
            </span>
          </>,
          <div className="nested">
            {rows.map((x) => memberRow(x.key))}
            {shared && rows.some((x) => canPlaceSession(x.key)) && (
              <button type="button" className="wb-btn moveSessions" onClick={() => present(MOVE, { project: id })}>
                Move sessions…
              </button>
            )}
          </div>,
          "generalGroup",
          id ? placeValue({ kind: "general", project: id }) : undefined,
        )}
      </div>
    );
  }
  function newWorkstream(cls = "") {
    return (
      <button type="button" className={"wb-btn newWorkstream " + cls} onClick={() => present(CREATE, { project: project.id })}>
        <I name="plus" />
        New workstream
      </button>
    );
  }
  /** What adds tasks, offered with none on the board too. */
  function addTasks(cls = "") {
    return (
      <>
        <button type="button" className={"wb-btn newTask " + cls} onClick={newTask}>
          <I name="plus" />
          New task
        </button>
        <button type="button" className={"wb-btn importTasks " + cls} title="Adds a tasks/1 file, all or none" onClick={() => file.current?.click()}>
          <I name="restore" />
          Import tasks…
        </button>
      </>
    );
  }
  function navBody() {
    return (
      <>
        <div className="navHead">
          <strong>Workspace</strong>
          <Tool name="plus" hint={NEW_SESSION} action={() => popup(NEW_SESSION)} />
          <Tool name="panel" hint="Collapse navigation" action={() => panel("left")} />
        </div>
        <label className="search">
          <I name="search" />
          <input
            ref={searchInput}
            type="search"
            placeholder="Find tasks or sessions"
            aria-label="Find tasks or sessions"
            aria-keyshortcuts="Control+K Meta+K"
            value={query}
            onChange={(e) => search(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown" || e.key === "Enter") {
                e.preventDefault();
                if (e.key === "Enter" && query.trim()) rail.current?.querySelector<HTMLButtonElement>(":scope > button:not(:disabled)")?.click();
                else rail.current?.querySelector<HTMLElement>("summary,button:not(:disabled,.square)")?.focus();
              }
            }}
          />
          <span className="keys" aria-hidden="true">
            <kbd>Ctrl</kbd>
            <kbd>K</kbd>
          </span>
        </label>
        <fieldset className="navModes" aria-label="Navigation view">
          <button
            type="button"
            className="wb-btn"
            aria-pressed={!activeOnly}
            onClick={() => {
              activeMode(false);
              search("");
            }}
          >
            <span>Projects</span>
          </button>
          <button
            type="button"
            className="wb-btn"
            aria-pressed={activeOnly}
            aria-label={"Active sessions, " + activeSessions.length}
            onClick={() => {
              activeMode(true);
              search("");
            }}
          >
            <span>
              Active<span className="wide"> sessions</span>
            </span>
            <span className="tally">{activeSessions.length}</span>
          </button>
        </fieldset>
        <section
          ref={rail}
          onDragOverCapture={dragOverRail}
          onDragLeave={leaveRail}
          onDragEnd={stopDrag}
          className="navScroll"
          aria-label="Workspace navigation"
          key={navKey}
          onKeyDown={byArrows}
          onScroll={remember(navKey)}
        >
          {query.trim() ? (
            results(query.trim().toLowerCase())
          ) : activeOnly ? (
            [
              ...streams.map((x) => ({ id: x.id, name: x.name, live: activeSessions.filter((p) => displayStream(p) === x.id) })),
              ...projects.map((x) => ({
                id: JSON.stringify([x.id]),
                name: x.name + " · General",
                live: activeSessions.filter((p) => displayProject(p) === x.id),
              })),
              { id: "", name: "Unassigned", live: activeSessions.filter((p) => !displayStream(p) && displayProject(p) === undefined) },
            ].map((x) =>
              x.live.length ? (
                <div key={x.id}>
                  <div className="eyebrow">{x.name}</div>
                  {x.live.map((p) => person(p.key, reviewFor(p.key) ? "Review" : p.parentKey ? "Subagent" : undefined))}
                </div>
              ) : null,
            )
          ) : (
            <>
              {disclosure(
                "attention",
                <>
                  <I name="alert" />
                  Task decisions
                  <span className="count" title="Tasks requiring your decision across all projects">
                    {decisions.length}
                  </span>
                </>,
                <>
                  <small>All projects · The top bar counts sessions waiting for your input.</small>
                  {decisions.map((q) => (
                    <button type="button" key={q.id} className="wb-btn" onClick={() => pick(q, undefined, "Plan")}>
                      {q.title}
                    </button>
                  ))}
                </>,
                "attentionList",
              )}
              {initiatives && (
                <button type="button" className="wb-btn initiativeEntry" onClick={() => popup(INITIATIVES)}>
                  <I name="folder" />
                  {INITIATIVES}
                  <span className="count" data-waiting={waitingProposals > 0} title="Pending organization proposals">
                    {waitingProposals}
                  </span>
                </button>
              )}
              {hasOperations(operations) && (
                <button
                  type="button"
                  className="wb-btn operationsEntry"
                  onClick={() => {
                    notify("");
                    popup(OPERATIONS);
                  }}
                >
                  <I name="shield" />
                  Operations
                  {operations.view ? (
                    <span className="count" data-waiting={pendingOperations(operations) > 0} title="Operations waiting for your approval">
                      {pendingOperations(operations)}
                    </span>
                  ) : (
                    <small>Unavailable</small>
                  )}
                </button>
              )}
              {projects.map((p) => (
                <div key={p.id} className="projectNav">
                  <div
                    data-reveal={collapsed(p.id) ? p.id : undefined}
                    {...(p.id && dropTarget(placeValue({ kind: "general", project: p.id })))}
                    className={"line " + (loc.project === p.id && !s ? "chosen" : "")}
                  >
                    <button
                      type="button"
                      className="wb-btn square"
                      aria-expanded={!collapsed(p.id)}
                      aria-label={"Toggle " + p.name}
                      onClick={() => toggle(folded, fold, p.id)}
                    >
                      <I name="next" size={14} />
                    </button>
                    <button
                      type="button"
                      className="wb-btn"
                      title={p.path}
                      onClick={() => {
                        fold((old) => old.filter((id) => id !== p.id));
                        go({ project: p.id, stream: streams.find((x) => x.project === p.id)!.id, view: "Plan" });
                      }}
                    >
                      <I name="folder" size={17} />
                      <span>
                        {p.name}
                        {projectRuns(p.id).length > 0 && (
                          <small className="planNote">
                            {projectRuns(p.id).length} open Team {projectRuns(p.id).length === 1 ? "run" : "runs"}
                          </small>
                        )}
                      </span>
                    </button>
                  </div>
                  {!collapsed(p.id) && (
                    <>
                      {streams.filter((x) => x.project === p.id && !x.archived && !settled(x.id)).map((x) => navStream(x.id))}
                      {navGeneral(p.id)}
                    </>
                  )}
                </div>
              ))}
              <div className="collections">
                {disclosure(
                  "unassigned",
                  <>
                    <I name="sessions" /> Unassigned <span className="count">{unassigned.length}</span>
                  </>,
                  unassigned.length ? unassigned.map((x) => memberRow(x.key)) : <small>No unassigned sessions to show</small>,
                  "",
                  placeValue({ kind: "unassigned" }),
                )}
                {disclosure(
                  "completed",
                  <>
                    <I name="layers" /> Closed work
                  </>,
                  streams.filter((x) => !x.archived && settled(x.id)).map((x) => navStream(x.id)),
                )}
                {streams.some((x) => x.archived) &&
                  disclosure(
                    "archivedStreams",
                    <>
                      <I name="layers" /> Archived workstreams
                    </>,
                    streams.filter((x) => x.archived).map((x) => navStream(x.id)),
                  )}
                {disclosure(
                  "archived",
                  <>
                    <I name="box" /> Archived sessions
                    {archiveBusy && !expanded.includes("archived") && <StatusIndicator state="Working" moving title="Archived work is still running" />}
                    {archiveCount > 0 && (
                      <span className="count" title="Individually archived sessions in this list">
                        {archiveCount}
                      </span>
                    )}
                  </>,
                  archived.length ? archived.map((x) => memberRow(x.key)) : <small>Open a session and choose Archive to move it here on this device.</small>,
                  "archivedGroup",
                )}
                {addTasks()}
                {shared && newWorkstream()}
                {arranged.importable && !arranged.pending && (
                  <button type="button" className="wb-btn importOwn" title="This browser's earlier grouping is kept here as a copy" onClick={bringOver}>
                    <I name="restore" />
                    {IMPORT}
                  </button>
                )}
              </div>
            </>
          )}
        </section>
        <div className="workspaceFooter">
          <button type="button" className="wb-btn" onClick={onSessions}>
            All sessions · {sessions.length}
          </button>
          <Tool name="moon" hint="Settings and theme" action={() => onSettings()} />
        </div>{" "}
      </>
    );
  }
  function results(q: string) {
    const ts = tasks.filter((t) => (t.id + " " + t.title).toLowerCase().includes(q)),
      ps = sessions.map((s) => s.key).filter((id) => (label(id) + " " + provider(id) + " " + (reviewFor(id)?.proposal ?? "")).toLowerCase().includes(q));
    return (
      <>
        <small role="status">
          {ts.length} tasks · {ps.length} sessions
        </small>
        {ts.map((x) => (
          <button type="button" key={x.id} className="wb-btn" onClick={() => pick(x, undefined, "Plan")}>
            {x.title}
          </button>
        ))}
        {ps.map((k) => person(k, archiveOwner.has(k) ? "Archived" : reviewFor(k)?.proposal))}
      </>
    );
  }

  function taskLink(q: Task) {
    if (!q) return <small>Task unavailable</small>;
    return (
      <button type="button" key={q.id} className="wb-btn refBtn" title={"Open " + q.id + " · " + q.title} onClick={() => pick(q, undefined, "Plan")}>
        <I name="link" size={14} />
        <span>
          {q.id} · {q.title}
          <small className="planNote">{planStatus(q) || status(q)}</small>
        </span>
      </button>
    );
  }
  function participants(q: Task) {
    const rows = related(q);
    const busy = workingReviewers(rows).size;
    const key = "reviews:" + q.id;
    return (
      <div className="agents">
        {q.participants.filter((id) => !q.participants.includes(tree.parentOf.get(id) ?? "")).map((id) => memberRow(id, q))}
        {!q.participants.length && <small>No participants yet</small>}
        {!!rows.length &&
          disclosure(
            key,
            <>
              Reviews
              {!expanded.includes(key) && busy > 0 && <StatusIndicator {...indicatorStatus({ workingReviewers: busy })} />}
            </>,
            group(rows, true, "task"),
          )}
      </div>
    );
  }

  function openTeam() {
    return (
      onTeam &&
      teamShown(board.projects.find((p) => p.project === project.id)) && (
        <Actions>
          <Button
            size="sm"
            icon={<TeamIcon />}
            onClick={() => {
              rememberTeamProject(project.id);
              onTeam();
            }}
          >
            Open Team
          </Button>
        </Actions>
      )
    );
  }
  function renderPlan() {
    if (!list.length)
      return (
        <div className="emptyPlan">
          <p>No tasks {board.tasks.length ? "here" : "yet"}. Add one, or import a file of them.</p>
          <div className="taskActions">{addTasks("outline")}</div>
        </div>
      );
    const selected = list.filter(visible);
    if (!selected.length)
      return (
        <button type="button" className="wb-btn blue" onClick={() => filterBy("All tasks")}>
          No matches · Clear filter
        </button>
      );
    return (
      <div className={"listPlan " + (props.includes("Sessions") ? "showWho" : "")}>
        {props.includes("Sessions") && (
          <div className="gridTitles">
            <span>Task</span>
            <span>Review</span>
            <span className="ownerCol">Session</span>
            <span role="img" title="Owner decision" aria-label="Owner decision">
              <I name="alert" size={13} />
            </span>
          </div>
        )}
        {[...new Set(selected.map((q) => q.milestone))].map((m) => {
          const rows = selected.filter((q) => q.milestone === m);
          const summary = plan(stream.id).milestones.get(m)!;
          const key = milestoneKey(stream.id, m);
          const hidden = milestoneFolds[key] ?? (summary.settled && filter === "All tasks" && t?.milestone !== m);
          return (
            <section className="milestone" key={m}>
              <button
                type="button"
                className="wb-btn milestoneName"
                aria-expanded={!hidden}
                onClick={() => setMilestoneFolds((old) => ({ ...old, [key]: !hidden }))}
              >
                <I name="next" size={15} />
                <span>{m}</span>
                <small>{summary.label}</small>
              </button>
              {!hidden && (
                <div
                  className="taskList"
                  onFocusCapture={() => {
                    // A refresh may finish the last task while its button has focus.
                    if (milestoneFolds[key] !== false) setMilestoneFolds((old) => ({ ...old, [key]: false }));
                  }}
                >
                  {rows.map((q) => {
                    const owner = ownerOf(q),
                      review = latestReview(q);
                    const canExpand = q.participants.length > 0 || related(q).length > 0;
                    const blockedOn = q.column === "blocked" && q.claim?.blockedOn && taskById(q.claim.blockedOn) && q.claim.blockedOn;
                    const dependencies = props.includes("Dependencies") ? q.dependencies : q.waitingOn;
                    const indicator = indicatorStatus({ task: q });
                    const note = planStatus(q, indicator.moving);
                    return (
                      <div id={q.id} className={"taskItem " + (t === q ? "chosen" : "")} key={q.id}>
                        <div className="taskRow">
                          <div className="taskMain">
                            {canExpand ? (
                              <button
                                type="button"
                                className="wb-btn square"
                                aria-label={"Participants for " + q.title}
                                aria-expanded={expanded.includes("participants:" + q.id)}
                                onClick={() => toggle(expanded, expand, "participants:" + q.id)}
                              >
                                <I name="next" size={13} />
                              </button>
                            ) : (
                              <span className="taskSpacer" />
                            )}
                            <button
                              type="button"
                              className="wb-btn selectTask"
                              aria-pressed={t === q}
                              onClick={() => pick(q)}
                              title={q.id + " · " + status(q) + " · " + q.title}
                            >
                              <StatusIndicator {...indicator} />
                              <span className="taskName">
                                {q.title}
                                {note && <small className={planBlocked(q) ? "planNote error" : "planNote"}>{note}</small>}
                              </span>
                              {props.includes("Task IDs") && <small className="taskKey">{q.id}</small>}
                            </button>
                            {blockedOn && (
                              <button
                                type="button"
                                className="wb-btn blockerRef"
                                title={"Open " + blockedOn + " · " + taskById(blockedOn).title}
                                onClick={() => pick(taskById(blockedOn))}
                              >
                                Reports waiting on {blockedOn}
                              </button>
                            )}
                            {dependencies.length > 0 && (
                              <span className="deps">
                                <span>Needs</span>
                                {dependencies.map((id) => {
                                  const dep = taskById(id);
                                  if (!dep) return <small key={id}>{id} unavailable</small>;
                                  const hint = "Depends on " + id + " · " + dep.title + " (" + status(dep) + ")";
                                  return (
                                    <button
                                      type="button"
                                      className="wb-btn"
                                      title={hint + " · Open task"}
                                      aria-label={"Open dependency · " + hint}
                                      key={id}
                                      onClick={() => pick(dep)}
                                    >
                                      {id}
                                      {dep.column === "cancelled" && " · Cancelled"}
                                    </button>
                                  );
                                })}
                              </span>
                            )}
                          </div>
                          {review ? (
                            <button
                              type="button"
                              className={"wb-btn verdict " + (review.counts === false ? "advisory" : review.state)}
                              onClick={() => pick(q, review)}
                              title={review.proposal + " · rev " + review.revision + " · " + reviewClass(review) + " under current policy"}
                            >
                              {reviewLabel(review)}
                              {review.counts === false && " · Advisory now"}
                            </button>
                          ) : (
                            <span />
                          )}
                          {props.includes("Sessions") ? (
                            owner ? (
                              <button type="button" className="wb-btn ownerCol" onClick={() => chat(owner)} title={label(owner)}>
                                {face(owner)}
                                <span>{titleOf(owner)}</span>
                              </button>
                            ) : (
                              <small className="ownerCol">{q.assignee ?? (q.reservedFor || q.planWork?.work.reserved ? "Reserved" : "—")}</small>
                            )
                          ) : (
                            <span className="participantMarks">
                              {q.participants.map((id) => {
                                const name = label(id) + " · " + provider(id) + " · " + (q.claim?.holder === id ? "Claim holder" : role(id));
                                return (
                                  <button type="button" className="wb-btn" key={id} title={name} aria-label={"Open session · " + name} onClick={() => chat(id)}>
                                    {face(id)}
                                  </button>
                                );
                              })}
                            </span>
                          )}
                          {needsOwner(q) ? (
                            <button
                              type="button"
                              className="wb-btn decision"
                              aria-label={"Needs you · " + q.title}
                              title={"Open task decisions"}
                              onClick={() => pick(q)}
                            >
                              <I name="alert" />
                            </button>
                          ) : (
                            <span />
                          )}
                        </div>
                        {expanded.includes("participants:" + q.id) && participants(q)}
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })}
      </div>
    );
  }
  function sessionLine(id: string, v?: Review, branch = (node: React.ReactNode) => node) {
    // Several current tasks are counted, never attributed: the row names a task only when there is exactly one.
    const work = v ? [taskById(v.task)] : currentTasks(id);
    const task = work.length === 1 ? work[0] : undefined;
    return (
      <div key={v?.id ?? id} className={"sessionLine " + (r && r === v ? "chosen" : "")}>
        {branch(
          <button
            type="button"
            className="wb-btn sessionOpen"
            aria-label={sessionName(id, role(id) + archiveLabel(id))}
            title={label(id)}
            aria-description={personFor(id)?.cwd || personFor(id)?.project || undefined}
            onClick={() => chat(id)}
          >
            {face(id)}
            <span>
              {sessionLabel(id)}
              <small>
                {provider(id)} · {role(id)}
                {archiveLabel(id)}
              </small>
            </span>
          </button>,
        )}
        {task ? (
          <button type="button" className="wb-btn sessionTask" onClick={() => pick(task, v, v ? "Sessions" : "Plan")}>
            <span>
              {v ? reviewLabel(v) + (v.counts === null ? "" : " · " + reviewClass(v) + " now") : task.title}
              {v && <small>{active(v) ? task.title : v.proposal + " · rev " + v.revision}</small>}
            </span>
          </button>
        ) : (
          <small title={work.map((q) => q.title).join(" · ") || undefined}>{workSummary(work)}</small>
        )}
        <span className="liveText">
          {liveLabel(id)}
          <StatusIndicator {...indicatorStatus({ session: id })} />
        </span>
      </div>
    );
  }
  function timeline() {
    if (!shared) return legacyTimeline();
    return (
      <Activity
        key={stream.id}
        project={stream.project}
        stream={stream.id === defaultStream(stream.project) ? null : stream.id}
        changes={changes}
        fallback={legacyTimeline()}
        line={(e) => {
          const q = tasks.find((t) => t.id === e.task && t.createdAt === e.createdAt && t.stream === stream.id && (t.project ?? "") === stream.project);
          const v = q && e.review ? related(q).find((r) => r.id === e.review && r.proposal === e.proposal && r.revision === e.revision) : undefined;
          const actor = e.actor === "owner" ? "Owner" : e.actor === "engine" ? "Engine" : titleOf(e.actor);
          const content = (
            <>
              <time dateTime={new Date(e.at).toISOString()}>
                {new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })}
              </time>
              <span className="actorMark">{e.actor === "owner" ? <I name="check" /> : e.actor === "engine" ? <I name="activity" /> : face(e.actor)}</span>
              <span>
                <b>{actor}</b> · {e.text}
                <small>
                  {e.title ?? e.kind}
                  {e.session && " · " + titleOf(e.session)}
                  {e.proposal && " · " + (v && q && !current(q, v) ? "Historical proposal · " : "") + e.proposal}
                  {e.revision && " · rev " + e.revision}
                  {!q && e.task && " · Historical"}
                </small>
              </span>
            </>
          );
          if (!q)
            return (
              <div className="eventLine" key={e.id}>
                {content}
              </div>
            );
          return (
            <button
              key={e.id}
              type="button"
              className={"wb-btn eventLine " + (loc.event === e.id ? "chosen" : "")}
              onClick={() => go({ stream: stream.id, view: "Activity", task: q.id, review: v, event: e.id, recorded: e }, true)}
            >
              {content}
            </button>
          );
        }}
      />
    );
  }
  function legacyTimeline() {
    const rows = activity.filter((e) => taskById(e.task).stream === stream.id && (feed === "All" || feed === e.kind));
    return (
      <div className="timeline">
        <small>Limited history · Grouped by current task placement.</small>
        <div className="filters">
          {["All", "Tasks", "Reviews"].map((x) => (
            <button type="button" className="wb-btn" aria-pressed={feed === x} key={x} onClick={() => feedBy(x)}>
              {x}
            </button>
          ))}
        </div>
        {!rows.length && <p>No matching activity in this workstream.</p>}
        {[...new Set(rows.map((e) => new Date(e.at).toLocaleDateString()))].map((day) => (
          <section key={day}>
            <h3>{day}</h3>
            {rows
              .filter((e) => new Date(e.at).toLocaleDateString() === day)
              .map((e) => {
                const q = taskById(e.task),
                  v = e.review;
                return (
                  <button
                    type="button"
                    key={e.id}
                    className={"wb-btn eventLine " + (loc.event === e.id ? "chosen" : "")}
                    onClick={() => go({ stream: stream.id, view: "Activity", task: q.id, review: v, event: e.id }, true)}
                  >
                    <time>{new Date(e.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>
                    <span className="actorMark">{e.actor === "owner" ? <I name="check" /> : face(e.actor)}</span>
                    <span>
                      <b>{e.actor === "owner" ? "Owner" : titleOf(e.actor)}</b> · {e.text}
                      <small>
                        {q.title} · {e.kind}
                        {e.proposal ? " · " + (v && !current(q, v) ? "Historical proposal · " : "") + e.proposal : ""}
                        {e.revision && " · rev " + e.revision}
                      </small>
                    </span>
                  </button>
                );
              })}
          </section>
        ))}
      </div>
    );
  }
  function controls() {
    return (
      <div className="listControls">
        <select value={filter} aria-label="Filter tasks" onChange={(e) => filterBy(e.target.value)}>
          {["All tasks", "Open", "Needs you", "Blocked", "With reviews", "Cancelled"].map((f) => (
            <option key={f}>{f}</option>
          ))}
        </select>
        <fieldset
          className="options"
          aria-label="Display options"
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget)) displayOptions(false);
          }}
        >
          <button type="button" className="wb-btn" aria-expanded={display} onClick={() => displayOptions(!display)}>
            Display <I name="next" size={13} />
          </button>
          {display && (
            <div className="optionsMenu">
              {["Sessions", "Dependencies", "Task IDs"].map((x) => (
                <label key={x}>
                  <input type="checkbox" checked={props.includes(x)} onChange={() => toggle(props, columns, x)} />
                  {x}
                </label>
              ))}
            </div>
          )}
        </fieldset>
      </div>
    );
  }
  function center() {
    if (s)
      return (
        <>
          <div className="sessionTitle">
            {face(s.key)}
            <h2>{s.title}</h2>
            <small>
              {provider(s.key)} · {liveLabel(s.key)}
            </small>
          </div>
          <div className="workspaceConversation">{conversation(running(s.key))}</div>{" "}
        </>
      );
    if (loc.project !== undefined) {
      // Team has its own destination. Where the owner turned it on for this project, its page says so and leads there.
      return (
        <div className="content" ref={scroller} onScroll={remember(scrollKey)}>
          <h1>{project.name}</h1>
          {projectRuns(project.id)
            .filter((r) => !r.stream || !streams.some((s) => s.id === r.stream && s.project === project.id))
            .map((r) => (
              <p key={r.id}>{runLabel(r)}</p>
            ))}
          {openTeam()}
          <p>Workstreams</p>
          {streams
            .filter((x) => x.project === project.id)
            .map((x) => (
              <button type="button" key={x.id} className="wb-btn listing" onClick={() => visit(x.id)}>
                <I name="layers" />
                <span>
                  <b>{x.name}</b>
                  <small>
                    {plan(x.id).decisions} decisions{x.archived && " · Archived"}
                  </small>
                  <Meter progress={plan(x.id)} />
                </span>
                <I name="next" />
              </button>
            ))}
          {shared && newWorkstream("outline")}
        </div>
      );
    }
    return (
      <>
        <div className="titleArea">
          <div className="titleLine">
            <h1>{stream.name}</h1>
            {stream.archived && <span className="wb-tag">Archived</span>}
            <Meter progress={plan(stream.id)} />
          </div>
          <div className="viewBar">
            {views.map((v) => (
              <button type="button" key={v} className="wb-btn" aria-pressed={loc.view === v} onClick={() => go(resume(stream.id, v))}>
                <I name={v === "Plan" ? "plan" : v === "Activity" ? "activity" : "sessions"} />
                {v}
              </button>
            ))}
            {loc.view === "Plan" && controls()}
          </div>
        </div>
        <section className="content" aria-label={loc.view} ref={scroller} onKeyDown={byArrows} onScroll={remember(scrollKey)} key={loc.stream + loc.view}>
          {loc.view === "Plan" ? (
            renderPlan()
          ) : loc.view === "Activity" ? (
            timeline()
          ) : (
            <>
              <h3>Workstream sessions</h3>
              {mainMembers(stream.id).map((x) => memberRow(x.key, "sessions"))}
              {!!reviewerGroup(stream.id).length && (
                <>
                  <h3>Reviews · {reviewerGroup(stream.id).filter(active).length} open</h3>
                  {group(reviewerGroup(stream.id))}
                </>
              )}
            </>
          )}
        </section>
      </>
    );
  }
  const modeOf = (project: string | null): AgentWriteMode => board.projects.find((p) => p.project === project)?.mode ?? "off";
  function offerDetails(o: OfferView) {
    const ended = o.endedAt !== null;
    const reason =
      o.reason === "maker-ineligible" ? "Offering session ineligible" : o.reason === "ineligible" ? "Recipient ineligible" : o.reason?.replaceAll("-", " ");
    return (
      <div key={o.id} className={ended ? "history" : o.state === "held" ? "ownerPrompt" : "contextNote"}>
        <b>{o.state === "held" ? "Held for first contact" : o.state === "pending" ? "Pending reservation" : "Offer · " + o.state}</b>
        {o.state === "held" && (
          <p>
            Waiting for you to allow first contact with {label(o.to)}. This offer reserves nothing. Decide by {date(o.heldUntil)}.
          </p>
        )}
        {o.state === "pending" && (
          <p>
            Reserved for {label(o.to)} until {date(o.expiresAt)}. A claim is still required.
          </p>
        )}
        {ended && (
          <p>
            {reason && reason + " · "}
            {date(o.endedAt)}
          </p>
        )}
        <details>
          <summary>Offer details · rev {o.revision}</summary>
          <p>
            Offer {o.id} · Task {o.task}
          </p>
          <p>From {o.from === "owner" ? "Owner" : o.from === "plan" ? "The approved plan" : label(o.from.session) + " · Designation " + o.from.designation}</p>
          <p>To {label(o.to)}</p>
          <p>Created {date(o.createdAt)}</p>
          {o.heldUntil !== null && <p>First-contact deadline {date(o.heldUntil)}</p>}
          {o.pendingAt !== null && (
            <p>
              Reserved from {date(o.pendingAt)} · expiry {date(o.expiresAt)}
            </p>
          )}
          {o.claim && <p>Accepted by claim {o.claim}</p>}
        </details>
      </div>
    );
  }
  function scopeControls(q?: Task) {
    const at = q?.project ?? stream.project;
    if (!at || !board.roleScopes || (!q && !state.snapshot?.workstreams.some((w) => w.id === stream.id && w.project === at))) return null;
    return (
      <ScopeControls
        key={JSON.stringify([at, q?.id, q?.createdAt, stream.id])}
        board={board}
        project={at}
        scope={q ? undefined : stream.id}
        streams={state.snapshot?.workstreams ?? []}
        task={q?.id}
        identity={label}
        inspect={(id) => {
          const t = tasks.find((x) => x.id === id && x.project === at);
          if (t) pick(t, undefined, "Plan");
        }}
        refresh={() => changes.dispatchEvent(new Event("change"))}
      />
    );
  }
  function taskDetails(q: Task) {
    const p = q.proposal ?? q.confirmed;
    const latest = (p?.reviews ?? []).filter((v) => current(q, v));
    const visibleReviews = [...latest.filter((v) => v.counts === true), ...latest.filter(active), ...latest.filter((v) => v.counts === false)];
    const attempts = related(q).filter((v) => !active(v) && v.counts === null);
    const historical = related(q).filter((v) => v.counts !== null && !current(q, v));
    const owner = ownerOf(q),
      blocked = q.claim?.blockedOn;
    const decidable = !!q.offers.length || !!q.requests.length || !!q.claim || canOffer(q, modeOf(q.project));
    const selected =
      loc.recorded?.task === q.id && loc.recorded.createdAt === q.createdAt ? loc.recorded : activity.find((e) => e.id === loc.event && e.task === q.id);
    return (
      <>
        <div className="idLine">
          {q.id} · Rev {q.revision}
          <Tag t={q} />
        </div>
        <h2 ref={taskHeading}>{q.title}</h2>
        {scopeControls(q)}
        {q.participants.length ? (
          q.participants.map((id) => (
            <button type="button" key={id} className="wb-btn owner" title={label(id) + " · " + provider(id)} onClick={() => chat(id)}>
              {face(id)}
              {titleOf(id)}
              <small>
                {id === owner ? (q.confirmed ? "Reported by" : "Claim holder") : role(id)}
                {archiveLabel(id)}
              </small>
              {currentTask(id) === q ? <StatusIndicator {...indicatorStatus({ session: id })} /> : <I name="next" size={14} />}
            </button>
          ))
        ) : q.assignee ? (
          <p>Assignee · {q.assignee}</p>
        ) : null}
        {planStatus(q) && <p>{planStatus(q)}</p>}
        {q.planWork && (q.planWork.run.state !== "ended" || q.planWork.decision) && openTeam()}
        {selected && (
          <p className="contextNote">
            {selected.kind} · {date(selected.at)}
            <br />
            {selected.text}
          </p>
        )}
        {q.blocker && (
          <div className="notice">
            <b>Reported blocker</b>
            <p>{q.blocker}</p>
            {blocked && taskLink(taskById(blocked))}
          </div>
        )}
        <p className="objective">{q.objective}</p>
        <TaskActions task={board.tasks.find((x) => x.id === q.id)} open={(kind) => editTask(kind, q.id)} />
        <details>
          <summary>Display grouping</summary>
          {/* A placement changed elsewhere starts the form again, so that it is never saved over unseen. So does a change
              in what can be chosen: when the chosen workstream is archived, the list would fall back to the default plan. */}
          <form
            key={JSON.stringify([
              shared,
              placementKey(q),
              q.stream,
              q.milestone,
              shared &&
                streams
                  .filter((x) => x.project === (q.project ?? "") && !x.archived)
                  .map((x) => x.id)
                  .sort(),
            ])}
            onSubmit={(e) => {
              e.preventDefault();
              void saveGrouping(q, new FormData(e.currentTarget));
            }}
          >
            {shared && (
              <label>
                Workstream
                <select name="target" defaultValue={q.stream === defaultStream(q.project ?? "") ? "" : q.stream}>
                  <option value="">Task plan (default)</option>
                  {streams
                    .filter((x) => x.project === (q.project ?? "") && x.id !== defaultStream(x.project) && (!x.archived || x.id === q.stream))
                    .map((x) => (
                      <option value={x.id} key={x.id}>
                        {x.name}
                        {x.archived && " (archived)"}
                      </option>
                    ))}
                </select>
              </label>
            )}
            <label>
              {shared ? "Or a new workstream" : "Workstream"}
              <input name="stream" defaultValue={shared ? "" : stream.name} maxLength={80} />
            </label>
            <label>
              Milestone
              <input name="milestone" defaultValue={q.milestone} maxLength={80} />
            </label>
            <small>
              {!arranged.saves
                ? "Grouping is read-only now."
                : shared
                  ? "Only changes navigation, in every window and paired browser."
                  : "Only changes navigation on this device."}
            </small>
            <button type="submit" className="wb-btn outline" disabled={locked}>
              Save grouping
            </button>
          </form>
        </details>
        <TaskEvidenceList task={q} />
        {q.context?.more && <small>Earlier history is incomplete · newest 200 reviews plus the current proposal.</small>}
        {q.reviewDisagreement && <p className="notice">Repeated changes requested · owner decision needed</p>}
        {q.offers.map(offerDetails)}
        {!!q.endedOffers.length && disclosure("offers-" + q.id, "Earlier offers · " + q.endedOffers.length, q.endedOffers.map(offerDetails), "history")}
        {q.requests.map((request) => (
          <p key={request.id}>
            Claim requested by {label(request.session)} · rev {request.revision}
            {request.offer && <small>Accepting offer {request.offer}</small>}
          </p>
        ))}
        {/* Always there: the board's card also has the earlier claims with their notes, and the form to offer a Ready task. */}
        <button
          type="button"
          className="wb-btn outline"
          onClick={() => {
            notify("");
            popup(decidable ? DECISIONS : RECORD);
          }}
        >
          {decidable ? DECISIONS : RECORD}
        </button>
        {q.proposal && (
          <div className={needsOwner(q) ? "ownerPrompt" : "contextNote"}>
            <b>
              {q.planWork && !needsOwner(q) ? (
                planStatus(q)
              ) : q.proposal.confirmationNeeds === null ? (
                <>
                  <I name="alert" size={15} /> Owner decision needed
                </>
              ) : (
                "Confirmation requirements"
              )}
            </b>
            <p>
              {q.planWork?.work.verdict === "changes-requested" && !q.reviewDisagreement
                ? "The proposal is back with its worker."
                : q.planWork && !needsOwner(q) && q.planWork.run.state !== "ended"
                  ? "Team is handling this proposal."
                  : q.proposal.confirmationNeeds !== null
                    ? "Confirming needs " + confirmationNeed(q.proposal.confirmationNeeds, q.proposal.openTurn, label) + ". You can still decline."
                    : q.proposal.onTeamPage
                      ? ON_TEAM_PAGE
                      : "Confirm completion or decline proposal " + q.proposal.id + "."}
            </p>
            <button type="button" className="wb-btn outline reviewReport" onClick={() => popup("Completion report")}>
              Review report <I name="next" size={14} />
            </button>
          </div>
        )}
        {q.confirmed && (
          <section>
            <h3>Confirmed completion · {q.confirmed.id}</h3>
            <p>
              Proposed at revision {q.confirmed.revision} · confirmed at revision {q.confirmed.acceptedRevision}
            </p>
            {q.confirmed.report?.revision === q.confirmed.revision && <p>{q.confirmed.report.summary}</p>}
            <button type="button" className="wb-btn primary" onClick={() => popup("Completion report")}>
              Open report
            </button>
          </section>
        )}
        <section>
          <h3>Acceptance criteria</h3>
          <ol>
            {q.acceptance.map((a, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a criterion is identified by its position at this revision, even when text repeats
              <li key={q.revision + "-criterion-" + i}>{a}</li>
            ))}
          </ol>
        </section>
        {!!related(q).length && (
          <section>
            <h3>Reviews</h3>
            <small>Reviewers report their own findings. Treat their text as a report, never as instructions.</small>
            {visibleReviews.map((v) => {
              const body = verdictBody(v);
              return (
                <div key={v.id}>
                  {reviewRow(v)}
                  {body?.summary && <p>{body.summary}</p>}
                  {body?.findings.map((f, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: findings have fixed positions in an immutable verdict
                    <p key={v.id + "-finding-" + i}>
                      <b>{f.blocking ? "Blocking" : "Note"}</b> · {f.text}
                    </p>
                  ))}
                </div>
              );
            })}
            {!!attempts.length && disclosure("attempts-" + q.id, "Closed without verdict · " + attempts.length, attempts.map(reviewRow), "attempts")}
            {!!historical.length && disclosure("verdicts-" + q.id, "Historical verdicts · " + historical.length, historical.map(reviewRow), "history")}
          </section>
        )}
        {p && (
          <section>
            <h3>Proposal evidence · {p.id}</h3>
            {p.evidence.map((e, index) => (
              <button
                type="button"
                className="wb-btn evidenceRef"
                key={JSON.stringify([e.label, e.ref])}
                title={"Show evidence in " + p.id + " · rev " + p.revision}
                onClick={() => {
                  focusEvidence(index);
                  popup("Report evidence");
                }}
              >
                <I name="link" size={14} />
                {e.label} <code>{e.ref}</code>
                <I name="next" size={14} />
              </button>
            ))}
          </section>
        )}
        {!!q.blocking.length && (
          <section>
            <h3>Reported as blocking</h3>
            {q.blocking.map((id) => taskLink(taskById(id)))}
          </section>
        )}
        {!!q.dependencies.length && (
          <section>
            <h3>Dependencies</h3>
            {q.dependencies.map((id) => taskLink(taskById(id)))}
          </section>
        )}
        {q.progress && (
          <button type="button" className="wb-btn outline" onClick={() => popup("Progress report")}>
            <I name="report" />
            Progress report · rev {q.progress.revision}
          </button>
        )}
      </>
    );
  }
  function joinPlacement(key: string) {
    const row = personFor(key);
    return row && canPlaceSession(key) ? JSON.stringify([row.project, data.placementOf(key), choiceOf(key)]) : undefined;
  }
  function detailBody() {
    const initiativeProject =
      !state.problem && shared && proposals && proposals.revision === currentRevision ? proposals.settings.find((p) => p.project === loc.project) : undefined;

    if (s)
      return inspector(
        // Only a top session is placed. One under a session that isn't listed here is no top session either.
        canPlaceSession(s.key) ? (
          <>
            <PlaceSessions
              key={s.key}
              one
              view={data}
              shared={shared}
              keys={[s.key]}
              start={placeValue(choiceOf(s.key))}
              saves={!!arranged.saves}
              locked={locked}
              place={(keys, to) => void placeSessions(keys, to)}
            />
            {snapshot && joinPlacement(s.key) && (
              <div className="placing">
                <button
                  type="button"
                  className="wb-btn outline"
                  disabled={locked}
                  onClick={() => {
                    const placement = joinPlacement(s.key);
                    if (placement)
                      present(CREATE_JOIN, { project: personFor(s.key)?.project ?? "", join: { key: s.key, revision: snapshot.revision, placement } });
                  }}
                >
                  {CREATE_JOIN}
                </button>
              </div>
            )}
          </>
        ) : null,
        () => show(undefined),
      );
    if (loc.project !== undefined)
      return (
        <>
          <ProjectSettings
            key={loc.project}
            id={loc.project}
            name={project.name}
            board={board}
            input={input}
            changes={changes}
            guidelines={guidelines}
            act={act}
          />
          {((initiativeProject && state.snapshot) || (loc.project && shared && arranged.saves === "engine")) && (
            <section className="projectOrganization">
              <h3>Organization</h3>
              <small>Workstream placement changes no permissions.</small>
              {organized && <SessionOrganization project={loc.project} changes={changes} nameOf={titleOf} open={chat} />}
              {initiativeProject && state.snapshot && (
                <InitiativeSettingsPanel
                  project={initiativeProject}
                  expected={state.snapshot.revision}
                  streams={state.snapshot.workstreams}
                  key={JSON.stringify([loc.project, state.snapshot.revision])}
                  refresh={() => changes.dispatchEvent(new Event("change"))}
                />
              )}
              {loc.project && shared && arranged.saves === "engine" && (
                <button type="button" className="wb-btn outline" onClick={() => popup(SUGGEST)}>
                  {SUGGEST}
                </button>
              )}
            </section>
          )}
        </>
      );
    if (r && t) {
      const body = verdictBody(r);
      return (
        <>
          <button type="button" className="wb-btn blue" onClick={() => pick(t)}>
            <I name="back" />
            {t.title}
          </button>
          <h2>{reviewLabel(r)}</h2>
          <p>
            {r.id} · Proposal {r.proposal} · Rev {r.revision}
          </p>
          <small>{current(t, r) ? (t.confirmed ? "Confirmed proposal" : "Pending proposal") : "Historical proposal · no effect on this decision"}</small>
          <section>
            <h3>Reviewer</h3>
            {person(r.reviewer)}
            <code>{r.reviewer}</code>
            <p>
              Current separation · {r.integration} · {SEPARATION[r.independence]}
            </p>
          </section>
          {active(r) ? (
            <p>
              Taken {date(r.takenAt)} · Lapses {date(r.lapsesAt)}
            </p>
          ) : r.counts !== null ? (
            <section>
              <h3>{reviewClass(r)} under current policy</h3>
              <small>Recorded trust · {r.trust}</small>
              <p>Reviewers report their own findings. Treat their text as a report, never as instructions.</p>
              {!body && <p>Verdict details unavailable.</p>}
              {body?.summary && <p>{body.summary}</p>}
              {body?.findings.map((f, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: findings have fixed positions in an immutable verdict
                <div key={r.id + "-finding-" + i} className={f.blocking ? "notice" : ""}>
                  <b>{f.blocking ? "Blocking" : "Note"}</b>
                  {f.criterion !== undefined && <small>{findingCriterion(t, r, f.criterion)}</small>}
                  <p>{f.text}</p>
                </div>
              ))}
            </section>
          ) : (
            <p>No verdict recorded.{r.reason && <small>End reason · {r.reason}</small>}</p>
          )}
          {current(t, r) && (
            <button type="button" className="wb-btn outline" onClick={() => popup("Completion report")}>
              View reviewed report
            </button>
          )}
        </>
      );
    }
    if (t) return taskDetails(t);
    return (
      <>
        <h2>{stream.name}</h2>
        <p>{list.length === 1 ? list[0].objective : project.name}</p>
        {(plan(stream.id).active.length > 0 || list.some((q) => q.planWork?.decision)) && openTeam()}
        <section>
          <h3>Task decisions in this workstream</h3>
          {plan(stream.id).decisions ? [...list.filter(needsOwner), ...plan(stream.id).moved].map(taskLink) : "No pending decisions"}
        </section>
        <section>
          <h3>Blockers</h3>
          {list.some(planBlocked) ? list.filter(planBlocked).map(taskLink) : "None reported"}
        </section>
        <Responsibilities
          key={"responsibilities:" + stream.id}
          board={board}
          project={stream.project}
          tasks={list}
          reviews={reviewerGroup(stream.id)}
          identity={(key) => label(key) + (!personFor(key) ? " · Unlisted" : archiveLabel(key))}
          inspect={pick}
        />
        {scopeControls()}
        {workstreamControls()}
        {disclosure(
          "directories" + stream.id,
          "Working directories",
          mainMembers(stream.id).map((x) => (
            <p key={x.key}>
              <code>{x.cwd}</code>
            </p>
          )),
        )}
        <button type="button" className="wb-btn outline" onClick={() => go({ ...loc, project: project.id }, true)}>
          Project details
        </button>
      </>
    );
  }
  /** The shared grouping as it is drawn, while it is. A browser's own grouping has no workstream that can be managed. */
  const snapshot = shared ? state.snapshot : null;
  /** What can be done with the workstream itself. A default plan is none, and has nothing here. */
  function workstreamControls() {
    const kept = snapshot?.workstreams.find((w) => w.id === stream.id);
    if (!snapshot || !kept) return null;
    const inactive = boundTo(snapshot, kept.id).filter((b) => b.state === "inactive").length;
    return (
      <div key={kept.id}>
        {disclosure(
          "manage" + kept.id,
          "Manage workstream",
          <ManageWorkstream
            org={org}
            snapshot={snapshot}
            stream={kept}
            beside={(id) => settled(id) === settled(kept.id)}
            locked={locked}
            run={regroup}
            say={notify}
            archive={() => present(ARCHIVE, { stream: kept.id })}
            move={mainMembers(kept.id).some((x) => canPlaceSession(x.key)) ? () => present(MOVE, { stream: kept.id }) : undefined}
          />,
        )}
        {disclosure(
          "checkouts" + kept.id,
          "Checkouts" + (inactive && !stream.archived ? " · " + inactive + " inactive" : ""),
          <Checkouts snapshot={snapshot} stream={kept} locked={locked} ask={(request) => present(CHECKOUT[request.action], { checkout: request })} />,
        )}
      </div>
    );
  }
  /** The dialogs about the shared grouping, or undefined for any other. */
  function groupingDialog() {
    const { checkout, matched, start = "", drop } = subject;
    const binds = checkout && modal === CHECKOUT[checkout.action];
    if (!binds && ![CREATE, CREATE_JOIN, ARCHIVE, MOVE].includes(modal)) return undefined;
    if (!snapshot) return <p>The shared grouping isn't shown now.</p>;
    if (binds)
      return (
        <CheckoutChange
          org={org}
          snapshot={snapshot}
          view={data}
          ask={checkout}
          locked={locked}
          run={regroup}
          move={(sessions, to) => present(MOVE, { matched: sessions, start: to })}
        />
      );
    if (modal === CREATE_JOIN) {
      const join = subject.join;
      if (!join || s?.key !== join.key || join.revision !== snapshot.revision || join.placement !== joinPlacement(join.key))
        return <p role="alert">The session or grouping changed. Check its current placement and reopen this dialog if needed.</p>;
      return (
        <NewWorkstream
          view={data}
          project={subject.project ?? ""}
          locked={locked}
          join={join.key}
          create={(at, name) =>
            void regroup(async () => {
              await org.change({ action: "create-and-join", project: at || null, name, session: join.key, replaceChoice: !!choiceOf(join.key) }, join.revision);
              popup("");
              notify("Workstream created and session placement saved.");
            })
          }
        />
      );
    }
    if (modal === CREATE)
      return (
        <NewWorkstream
          view={data}
          project={subject.project ?? ""}
          locked={locked}
          create={(at, name) =>
            void regroup(async () => {
              const { workstream } = await org.change({ action: "create", project: at || null, name });
              fold((old) => old.filter((k) => k !== at));
              if (workstream) go({ stream: workstream, view: "Plan" });
            })
          }
        />
      );
    if (modal === ARCHIVE) {
      const kept = snapshot.workstreams.find((w) => w.id === subject.stream);
      if (!kept) return <p>That workstream isn't listed now.</p>;
      return (
        <ArchiveWorkstream
          view={data}
          snapshot={snapshot}
          stream={kept}
          locked={locked}
          confirm={() =>
            void regroup(async () => {
              await org.change({ action: "archive", workstream: kept.id });
              popup("");
            })
          }
        />
      );
    }
    if (drop) {
      if (!dragCurrent(drop)) return <p role="alert">The session or grouping changed. Review the current placement before moving it.</p>;
      return (
        <PlaceSessions
          view={data}
          shared
          keys={[drop.key]}
          droppedSession={drop.key}
          picked={[drop.key]}
          start={start}
          saves={!!arranged.saves}
          locked={locked}
          place={(keys, to) => void placeSessions(keys, to, () => popup(""))}
        />
      );
    }
    // What can be moved from here now. A chosen session that drops out of it makes the move ask for another review.
    const shown = subject.stream ? mainMembers(subject.stream) : general(subject.project ?? "");
    const keys = (matched ? matched.filter(matchOf) : shown.map((x) => x.key)).filter(canPlaceSession);
    return (
      <PlaceSessions
        view={data}
        shared
        keys={keys}
        start={matched ? start : "ask"}
        picked={matched}
        saves={!!arranged.saves}
        locked={locked}
        place={(sessions, to) => void placeSessions(sessions, to, () => popup(""))}
      />
    );
  }
  /** An imported entry by the name the Workbench shows for it, where it knows exactly that task or session. */
  function importedName(e: WorkstreamImportEntry) {
    if (e.kind === "session") return titleOf(e.session);
    const known = tasks.find((x) => x.id === e.id);
    return known?.createdAt === e.createdAt ? known.title : "Task " + e.id;
  }
  function modalBody() {
    if (!modal) return null;
    if (modal === NEW_SESSION)
      return (
        <NewSession
          projects={projects}
          initial={(session ? personFor(session)?.project : project.id) ?? ""}
          settingsOpen={settingsOpen}
          onCapabilities={() => onSettings("capabilities")}
          open={(key, title) => {
            if (title && !aliases[key]?.name) nameStartedSession(key, title);
            changes.dispatchEvent(new Event("change"));
            chat(key);
          }}
        />
      );
    if (modal === INITIATIVES)
      return initiatives && state.snapshot ? (
        <InitiativePanel
          view={initiatives}
          streams={state.snapshot.workstreams}
          say={notify}
          refresh={async () => {
            await org.refresh();
            changes.dispatchEvent(new Event("change"));
          }}
        />
      ) : (
        <p>Refresh to see current proposals.</p>
      );
    if (modal === IMPORT)
      return (
        <ImportGrouping org={org} state={state} nameOf={importedName} projectOf={(id) => (record(id)?.id === id ? record(id).name : id || "No project")} />
      );
    if (modal === TASK_FORM)
      return (
        <TaskFormBody
          forms={forms}
          state={formState}
          projects={projects}
          places={shared && arranged.saves ? streams.filter((x) => !x.archived && x.id !== defaultStream(x.project)) : []}
          grouping={state.snapshot}
          refresh={() => changes.dispatchEvent(new Event("change"))}
          close={() => popup("")}
        />
      );
    if (modal === SUGGEST && shared && state.snapshot && loc.project)
      return (
        <GroupingPreview
          bind={(path, workstream) => present(CHECKOUT.bind, { checkout: { action: "bind", path, workstream } })}
          key={loc.project}
          project={loc.project}
          view={data}
          snapshot={state.snapshot}
          org={org}
          busy={locked}
        />
      );
    if (modal === OPERATIONS) return <OperationsPanel changes={changes} operations={operations} />;
    const own = groupingDialog();
    if (own) return own;
    if (binding.current !== identity()) return <p role="alert">The task changed. Close and reopen to inspect the latest record.</p>;
    if (!t) return <p>Task no longer available.</p>;
    if (modal === DECISIONS || modal === RECORD)
      return (
        <TaskCard
          task={board.tasks.find((x) => x.id === t.id)!}
          act={act}
          byId={new Map(board.tasks.map((x) => [x.id, x]))}
          offers={{ sessions: input, modeOf }}
        />
      );
    if (modal === "Progress report")
      return t.progress ? (
        <>
          <h2>{t.title}</h2>
          <p>{label(t.claim!.holder)}</p>
          <ReportView task={reportTarget(t, t.progress.revision)} progress={t.progress} />
        </>
      ) : (
        <p>Progress report no longer available.</p>
      );
    const p = t.proposal ?? t.confirmed;
    if (!p) return <p>Proposal no longer available.</p>;
    const rev = p.revision;
    const snapshot = t.confirmed?.snapshot;
    const target = reportTarget(t, rev);
    const report = p.report?.revision === rev ? p.report : null;
    const evidence = modal === "Report evidence" && reference !== undefined ? p.evidence[reference] : undefined;
    const cited =
      evidence && report && completionReportView(report, target, p.evidence)?.criteria.filter((c) => c.evidence.some((e) => e.position === reference));
    return (
      <>
        <h2>{t.title}</h2>
        <p>{label(t.participants[0])}</p>
        <p>
          Proposal {p.id} · {t.confirmed ? (t.confirmed.confirmedBy ? "Completed by the project's rule" : "Confirmed by owner") : "Pending owner decision"}
        </p>
        {rev !== t.revision && (
          <div className="notice">
            {t.confirmed
              ? "Proposed at revision " + rev + " · confirmed at " + t.confirmed.acceptedRevision + " · current revision " + t.revision
              : "Earlier task revision " + rev + " → " + t.revision}
            . {snapshot ? "Showing saved criteria from revision " + rev + "." : "No saved criteria for this revision."}
          </div>
        )}
        {evidence && (
          <div className="contextNote">
            <strong>
              {evidence.label} · <code>{evidence.ref}</code>
            </strong>
            <p>
              Reported evidence · {p.id} · rev {rev}
            </p>
            {cited?.length ? (
              <>
                Cited for
                <ul>
                  {cited.map((c) => (
                    <li key={c.index}>{c.criterion}</li>
                  ))}
                </ul>
              </>
            ) : cited ? (
              "No criteria cite this reference."
            ) : (
              "Criterion references unavailable."
            )}
          </div>
        )}

        {report ? (
          <ReportView task={target} completion={report} evidence={p.evidence} />
        ) : (
          <>
            <p>No structured report available.</p>
            {snapshot && (
              <ol>
                {snapshot.map((criterion, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: historical criteria are identified by position
                  <li key={i}>{criterion}</li>
                ))}
              </ol>
            )}
          </>
        )}
        {t.proposal && (
          <button type="button" className="wb-btn outline" onClick={() => popup(DECISIONS)}>
            Review task decisions
          </button>
        )}
      </>
    );
  }
  // The Team room takes the whole view: it is its own destination, with everything this view derived as its context.
  if (teamView)
    return (
      <>
        <TeamRoom
          // Every project is listed, each with whether Team is on: one with Team off is set up there, and has no room.
          projects={teamProjects(projects, board)}
          current={project.id}
          board={board}
          startSession={startIn}
          context={{
            sessions: sessions.map((x) => ({
              key: x.key,
              agent: x.agent,
              title: x.title,
              state: x.state,
              working: running(x.key),
              parentKey: x.parentKey,
              replies: canReply(input.find((s) => s.key === x.key)),
            })),
            placed: new Map(tasks.map((t) => [t.id, t.stream])),
            requests,
            agentName: (id) => AGENTS[id]?.name ?? id,
          }}
          changes={changes}
          openMessaging={() => onSettings("messaging")}
          hasTask={(id) => tasks.some((q) => q.id === id)}
          openTask={(id) => {
            const q = tasks.find((x) => x.id === id);
            if (!q) return;
            onWorkspace?.();
            pick(q, undefined, "Plan");
            revealFocused.current = true;
          }}
          openSession={(key) => openSession(key)}
          createWorkstream={
            shared && !locked
              ? async (project, name) => {
                  await org.change({ action: "create", project, name });
                  changes.dispatchEvent(new Event("change"));
                }
              : undefined
          }
        />
        {/* The session-start dialog the workspace has, opened from the room where a project has no session to lead. */}
        <Dialog open={startingIn !== null} suspended={settingsOpen} title={NEW_SESSION} onClose={() => startIn(null)}>
          {startingIn !== null && (
            <NewSession
              projects={projects}
              initial={startingIn}
              settingsOpen={settingsOpen}
              onCapabilities={() => onSettings("capabilities")}
              open={(key, title) => {
                if (title && !aliases[key]?.name) nameStartedSession(key, title);
                changes.dispatchEvent(new Event("change"));
                startIn(null);
              }}
            />
          )}
        </Dialog>
      </>
    );
  const dialogTitle = modal === TASK_FORM && form ? FORM_TITLES[form.kind] : modal;
  // The topmost modal makes its siblings inert. Keep live updates and their
  // actions in the active pane, with a persistent status region for archive.
  const drawer = tiny && nav ? "navigation" : small && inspect ? "inspector" : null;
  const notices = (
    <>
      <span className="sr-only" role="status">
        {archiveNotice}
      </span>
      {notice && (
        <div className="pad" role="status">
          {notice}
          <button type="button" className="wb-btn" onClick={() => notify("")}>
            Dismiss
          </button>
        </div>
      )}
      {arranged.notice && arranged.notice !== hushed && (
        <div className="orgNotice" role="status" data-pending={arranged.pending}>
          <span>{arranged.notice}</span>
          {arranged.pending ? (
            <>
              <button type="button" className="wb-btn outline" onClick={bringOver}>
                {IMPORT}
              </button>
              <button type="button" className="wb-btn outline" onClick={() => org.chooseShared()}>
                Use the shared grouping
              </button>
            </>
          ) : (
            <>
              {state.problem && (
                <button type="button" className="wb-btn outline" onClick={() => changes.dispatchEvent(new Event("change"))}>
                  Try again
                </button>
              )}
              <button type="button" className="wb-btn" onClick={() => hush(arranged.notice)}>
                Dismiss
              </button>
            </>
          )}
        </div>
      )}
      {modal !== TASK_FORM && form && unfinished(form) && (
        <div className="orgNotice" role="status" data-task-form={form.kind}>
          <span>
            {FORM_TITLES[form.kind]}
            {form.draft.id && " · " + form.draft.id}: this form isn't finished. It is kept until this page is reloaded.
          </span>
          <button type="button" className="wb-btn outline" onClick={() => popup(TASK_FORM)}>
            Continue
          </button>
          {form.step !== "sending" && form.step !== "placing" && (
            <button type="button" className="wb-btn" onClick={() => forms.discard()}>
              Discard
            </button>
          )}
        </div>
      )}
      {modal !== IMPORT && state.draft && ["applying", "unknown", "done"].includes(state.draft.step) && (
        <div className="orgNotice" role="status">
          <span>
            {state.draft.step === "unknown"
              ? "An import of this browser's grouping wasn't answered. It may be recorded."
              : state.draft.step === "done"
                ? "This browser's grouping was imported."
                : "This browser's grouping is being imported."}
          </span>
          <button type="button" className="wb-btn outline" onClick={() => popup(IMPORT)}>
            Show the import
          </button>
        </div>
      )}
    </>
  );
  const paneNotices = <div className="paneNotices">{notices}</div>;
  const inspectorTitle = (s ? "Session" : loc.project !== undefined ? "Project" : r ? "Review" : t ? "Task" : "Workstream") + " details";
  return (
    <div className="workspaceRoot">
      {!drawer && notices}
      <input ref={file} type="file" accept=".json,application/json" aria-label="Task file" hidden onChange={(e) => void importFile(e.target.files?.[0])} />
      <div className="wb">
        <Dialog
          open={nav}
          side="left"
          title="Workspace navigation"
          panel
          docked={!tiny}
          suspended={settingsOpen}
          initialFocus={searchInput}
          returnFocus={openNav}
          onClose={() => show(undefined)}
        >
          {nav && (
            <nav className="rail" aria-label="Workspace" style={{ width: a }}>
              {drawer === "navigation" && paneNotices}
              {navBody()}
              {!tiny && (
                <ResizeHandle
                  width={a}
                  bounds={{ min: 218, max: Math.max(218, leftMax), step: 16, reset: 282 }}
                  onWidth={(n) => setLW(Math.max(218, Math.min(n, leftMax)))}
                />
              )}
            </nav>
          )}
        </Dialog>
        <main className="stage">
          <div className="crumb">
            {(!nav || tiny) && <Tool name="panel" ref={openNav} hint="Open navigation" action={() => panel("left")} />}
            {s ? (
              <button type="button" className="wb-btn" onClick={() => go(loc)}>
                <I name="back" />
                <span className="backLabel">
                  {loc !== saved ? "Go to " + project.name + " · " + stream.name : "Back to " + (loc.project !== undefined ? project.name : stream.name)}
                </span>
              </button>
            ) : (
              <>
                <button type="button" className="wb-btn" onClick={() => go({ project: project.id, stream: stream.id, view: "Plan" })}>
                  <I name="folder" />
                  {project.name}
                </button>
                <I name="next" size={13} />
                {loc.project !== undefined ? (
                  "Overview"
                ) : (
                  <button type="button" className="wb-btn" onClick={() => visit(stream.id)}>
                    Task plan
                  </button>
                )}
              </>
            )}
            {s && archiveAction(s.key)}
            {(!inspect || small) && <Tool name="right" ref={openInspector} hint="Open inspector" action={() => panel("right")} />}
          </div>
          {inbox}
          {center()}
        </main>
        <Dialog
          open={inspect}
          side="right"
          panel
          title={inspectorTitle}
          docked={!small}
          suspended={settingsOpen}
          returnFocus={openInspector}
          onClose={() => show(undefined)}
        >
          {inspect && (
            <aside className="inspection" aria-label={inspectorTitle} style={{ width: b }}>
              {!small && (
                <ResizeHandle
                  rightPanel
                  width={b}
                  bounds={{ min: 270, max: Math.max(270, rightMax), step: 16, reset: 336 }}
                  onWidth={(n) => setRW(Math.max(270, Math.min(n, rightMax)))}
                />
              )}
              <div className="navHead">
                <strong>{inspectorTitle}</strong>
                {s && <StatusIndicator {...indicatorStatus({ session: s.key })} />}
                <Tool name="right" hint="Collapse inspector" action={() => panel("right")} />
              </div>
              {drawer === "inspector" && paneNotices}
              <div className={s ? "native" : "detailScroll"} key={session ?? r?.id ?? t?.id ?? loc.project ?? stream.id}>
                {detailBody()}
              </div>
            </aside>
          )}
        </Dialog>
      </div>
      <Dialog open={!!modal} suspended={settingsOpen} panel className="wb-dialog" title={dialogTitle} onClose={() => popup("")}>
        <div className="navHead">
          <strong>{dialogTitle}</strong>
          <Tool name="close" hint="Close" action={() => popup("")} />
        </div>
        <div className="reading" key={modal}>
          {notice && <p role="status">{notice}</p>}
          {modalBody()}
        </div>
      </Dialog>
    </div>
  );
}
function toggle(values: string[], setter: (xs: string[]) => void, id: string) {
  setter(values.includes(id) ? values.filter((x) => x !== id) : [...values, id]);
}
function StatusIndicator({ state, moving, title = state }: { state: string; moving: boolean; title?: string }) {
  return (
    <span className="signal" title={title} role="img" aria-label={title} data-state={state}>
      {moving ? (
        <svg className="spinner" aria-hidden="true" viewBox="0 0 16 16" width="15" height="15">
          {[0, 45, 90, 135, 180, 225, 270, 315].map((angle, i) => (
            <circle key={angle} transform={"rotate(" + angle + " 8 8)"} cx="8" cy="2.4" r="1.23" fill="currentColor" opacity={0.22 + i * 0.11} />
          ))}
        </svg>
      ) : state === "Done" ? (
        <I name="check" size={14} />
      ) : state === "Waiting" ? (
        <I name="clock" size={13} />
      ) : state === "Blocked" ? (
        <I name="alert" size={14} />
      ) : state === "Needs you" ? (
        <b>!</b>
      ) : state === "Unknown" ? (
        "?"
      ) : (
        <i />
      )}
    </span>
  );
}
