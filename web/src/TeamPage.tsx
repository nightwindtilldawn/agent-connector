// The Team page: one project's leader, its workstream conversations, its plan, its workstreams, tasks with their rubrics, what
// waits for the owner, and the run's status (docs/team.md, "The Team page"). It appears only where the owner turned
// Team on for the project, and it is not the default view.
//
// It reads the engine's owner routes through web/src/team-source.ts, joins them with what the workbench holds in
// web/src/team-compose.ts, and computes every sentence and count in web/src/team-view.ts. Controls are the shared
// components of web/src/ui/. An agent's words are drawn by web/src/markdown.tsx beside who wrote them, and
// nothing is decided from them.
import { Fragment, type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { type Board, type OrganizationRequest, TEAM_DEFAULTS, TEAM_LIMITS, TEAM_UPDATES_SHOWN } from "../../src/api-types.ts";
import { CHECKED_WHEN_NAMED, SESSION_KEY } from "./roles-view.ts";
import { FoldedMarkdown, Markdown, MarkdownLine } from "./markdown.tsx";
import { ResizeHandle } from "./ResizeHandle.tsx";
import { onFolded, onGrew } from "./rich/grew.ts";
import { address, type KeptAddress, keptAfterChoice, keptAfterTyping, keptFor, viewKey } from "./team-address.ts";
import { composeTeam, standingVerdict, type TeamContext, withOwn } from "./team-compose.ts";
import type { TeamAction, TeamPageData, TeamPermission, TeamTask, TeamWorkstream } from "./team-contract.ts";
import { alreadyAsked, type GoalFrom, goalFrom, keptAfter, keptBeside } from "./team-activity.ts";
import { Development } from "./Development.tsx";
import { arriveAt, onceOnSummary } from "./team-jump.ts";
import { organizes } from "./team-organized.ts";
import { heardIn, holdsWords, looking, placeFor, putBack } from "./team-place.ts";
import {
  againAs,
  changeRoom,
  feed,
  feedEnd,
  type FeedItem,
  type Fresh,
  freshOf,
  leaderOptions,
  NO_FILTER,
  partIn,
  partNow,
  placeOf,
  readRoom,
  readTo,
  ROOM_KEY,
  type RoomPlace,
  type RoomPrefs,
  roster,
  seenElsewhere,
  seenIn,
  type SentMessage,
  sendAgain,
  unsentIn,
  SIDE_WIDTH,
  unreadCount,
  updateStatus,
  withPlace,
} from "./team-room.ts";
import { loadTeam, OWN_TALKS_READ, SAMPLE_ONLY, sampleState, type TeamAsks, type TeamLoad } from "./team-source.ts";
import { room } from "./team-window.ts";
import {
  aboutTask,
  absentParts,
  adriftAs,
  advised,
  agentOf,
  arbitrationAs,
  asideAs,
  blockedAs,
  blockedForOwner,
  canReassign,
  changedAfterApproval,
  changedText,
  clock,
  confirmWaits,
  criterionClaims,
  criterionSaid,
  describeChange,
  DID,
  earlierVerdicts,
  type Filter,
  type FoundLine,
  foundOn,
  fromRun,
  heldAdrift,
  heldFirst,
  reviewerRounds,
  heldFor,
  inEarlier,
  lastTurn,
  leaderChange,
  leaderChoices,
  leaderOthers,
  leaderKey,
  leaderLabel,
  leaderMode,
  leaderState,
  heldByOthers,
  loopLines,
  markSaid,
  marksOf,
  messagingOff,
  type Need,
  needs,
  needsOwner,
  overwrites,
  notices,
  type PagePart,
  isShort,
  pageParts,
  partName,
  planBy,
  planTarget,
  pressOn,
  reviewSilent,
  runOpen,
  sessionChoices,
  sessionName,
  sessionOf,
  SETTLING,
  startBilling,
  startLeaders,
  STOP_QUESTION,
  leaderUntold,
  stoppedAs,
  type StreamDraft,
  streamName,
  type StreamRow,
  streamRows,
  runProgress,
  type TaskAct,
  taskActs,
  taskState,
  taskNeeds,
  tasksIn,
  troubledTurns,
  turnEnding,
  turnsCounted,
  updateText,
  wakeFor,
  waitsAs,
  wakeRows,
  whyYours,
  workOf,
} from "./team-view.ts";
import { standing } from "./team-standing.ts";
import { messageKey, recipientKey, unsaved, usedDraft } from "./team-unsaved.ts";
import { ReportedChecks, ReportView } from "./ReportView.tsx";
import { verificationLines } from "./report-view.ts";
import { TeamComposer, useSent } from "./TeamComposer.tsx";
import { TeamNow } from "./TeamNow.tsx";
import {
  confirmSends,
  NameOf,
  PickSelect,
  PressButton,
  PressIcon,
  pressSends,
  quoted,
  RefusedHere,
  Said,
  type Shared,
  usePick,
  useUnsaved,
  Who,
} from "./TeamParts.tsx";
import { type PlanEdit, PlanView } from "./TeamPlan.tsx";
import { TeamRail } from "./TeamRail.tsx";
import { AgentTurns } from "./TeamTurns.tsx";
import { BackgroundRow } from "./TeamBackground.tsx";
import { type MessageActions, OwnerMessage } from "./TeamOwnerMessage.tsx";
import { LIMIT_MAX } from "./turn-limit.ts";
import { AllWorkstreams, ExecutionSetting, LeaderPreview, type LeaderRequest, RunHistory, UnresolvedDeliveries } from "./TeamStreams.tsx";
import type { ReviewerRule } from "../../src/api-types.ts";
import {
  type AllowedFor,
  allowedForGoal,
  allowedForStands,
  allowedKept,
  AUTONOMY_FORM,
  firstPolicy,
  NOTHING_ALLOWED,
  REVIEWER_RULE,
  writeOf,
} from "./team-autonomy-view.ts";
import { CanLead, TeamAutonomy } from "./TeamAutonomy.tsx";
import { CoordinatorNote, CoordinatorRequests, CoordinatorWho, coordinatorAsks, namesOf, ProjectTurns } from "./TeamCoordinator.tsx";
import { TeamActivity } from "./TeamActivity.tsx";
import { TeamOvernight } from "./TeamOvernight.tsx";
import { overnightTold } from "./team-overnight-view.ts";
import { TeamReport } from "./TeamReport.tsx";
import { TeamWorkers } from "./TeamWorkers.tsx";
import {
  Actions,
  Avatar,
  Badge,
  Card,
  CardHelp,
  Checkbox,
  ChevronDownIcon,
  ChevronLeftIcon,
  CloseIcon,
  Confirm,
  Dialog,
  Disclosure,
  EmptyState,
  FieldMessage,
  Identity,
  LeaderIcon,
  ListIcon,
  Menu,
  Notice,
  NumberField,
  PanelIcon,
  ProgressBar,
  SearchIcon,
  Segmented,
  Select,
  StatusItem,
  StatusList,
  TextArea,
  TextField,
} from "./ui/index.ts";
import { OrganizationPanel, OrganizeSetting } from "./SessionOrganization.tsx";
import { ClaimsChange } from "./TeamSetting.tsx";
import { CLAIMS_OFF_IN_ROOM } from "./team-setup.ts";
import { ORGANIZE_SETTING, waitingGroups } from "./session-places.ts";
import { askAgain, watchQuery } from "./watchQuery.ts";
import "./team.css";

type Props = {
  project: { id: string; name: string };
  /** What the workbench knows already: the board, the sessions, the owner's placements and the open requests. */
  context: Omit<TeamContext, "project">;
  /** The Workbench's waiting list. Only sessions already in this project's roster get an indicator. */
  waitingSessions?: ReadonlySet<string>;
  /** Engine change events: the page reads its data again on each. */
  changes: EventTarget;
  /** Whether the board has this task, in this project or moved out of it, so the page can offer to open it there. */
  hasTask: (task: string) => boolean;
  openTask: (task: string) => void;
  openSession: (session: string) => void;
  /** Opens Settings at Messaging. The page never changes that setting itself. */
  openMessaging: () => void;
  /**
   * The projects of the selector: this one alone where nothing else is given. One with Team off is listed too, and
   * choosing it leaves this page for that project's setup.
   */
  projects?: ReadonlyArray<{ id: string; name: string; on?: boolean }>;
  /** Opens the app's own way to start a session, in a project. Left out where there is none here. */
  startSession?: (project: string) => void;
  onProject?: (id: string) => void;
  /** Creates a workstream in this project. It rejects with why it couldn't. Left out where one can't be created now. */
  createWorkstream?: (name: string) => Promise<void>;
};

type Tab = "talk" | "plan" | "tasks" | "activity";
/** What each view can show. All workstreams has no plan or tasks of its own: its workstreams have them. */
const TABS: ReadonlyArray<readonly [Tab, string]> = [
  ["talk", "Conversation"],
  ["plan", "Plan"],
  ["tasks", "Tasks and rubrics"],
  ["activity", "Activity"],
];
const OVERVIEW_TABS = TABS.filter(([tab]) => tab === "talk" || tab === "activity");
/** In a short room the header is one line, so the four take the room the three had: the tasks' tab by its first word. */
/** Sessions whose own conversation couldn't be read are named one by one up to this many. More are one line that opens. */
const OWN_NOTES_SHOWN = 2;
const SHORT_TABS = TABS.map(([tab, label]): readonly [Tab, string] => [tab, tab === "tasks" ? "Tasks" : label]);
type Sheet = "start" | "who-leads" | "read" | "new-stream" | "organize" | null;

const browser = (): Storage | undefined => {
  try {
    return globalThis.localStorage;
  } catch {
    return undefined;
  }
};

/** How long one read of the team is waited for. One that takes longer counts as not answered, and the page says so. */
const READ_PATIENCE = 30_000;

/**
 * The room's columns that stand side by side at its width now, measured before anything is painted. The others open
 * over the conversation (pageParts in team-view.ts; team.css changes its columns at the same widths).
 */
function useParts(): [HTMLElement | null, (room: HTMLElement | null) => void, readonly PagePart[]] {
  const [room, ref] = useState<HTMLElement | null>(null);
  const [parts, order] = useState(() => pageParts(Number.POSITIVE_INFINITY));
  useLayoutEffect(() => {
    if (!room) return;
    const measure = () => order(pageParts(room.getBoundingClientRect().width));
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(room);
    return () => watch.disconnect();
  }, [room]);
  return [room, ref, parts];
}

/** How much of itself an element shows. */
const sizeOf = (el: Element) => `${el.clientWidth}x${el.clientHeight}`;

/**
 * Whether the room is short now, measured like its columns. At any height, where the parts of the middle column don't
 * fit with the least of the conversation that is always kept, the column scrolls as a whole (team.css), and the
 * conversation holds still in the window: when a notice, the strip or a draft changes its height, the column scrolls
 * by what that moved the conversation. An owner who reads back keeps the line they are at. Else, when it opens, when the
 * window changes and when something comes to stand over the conversation, all of the conversation is in view, with a
 * notice over it if there is one, or with as much of the strip and the composer under it as there is room for.
 *
 * An owner who writes needs the end of the column, where the field and the way to send are, and the conversation there
 * as well. So what stands under the conversation takes no more than the least of it leaves: the draft scrolls in its
 * field from there on (--team-field), and an opened strip that doesn't fit folds once the owner is in the composer.
 */
function useShort(room: HTMLElement | null, foldStrip: () => void): boolean {
  const [short, set] = useState(false);
  useLayoutEffect(() => {
    if (!room) return;
    const measure = () => set(isShort(room.getBoundingClientRect().height));
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(room);
    return () => watch.disconnect();
  }, [room]);
  useLayoutEffect(() => {
    const main = room?.querySelector<HTMLElement>(".team-main");
    if (!main) return;
    /** Where the conversation begins in what is shown of the column, or null before there is one. */
    let held: number | null = null;
    let was = { size: "", top: 0, foot: 0, strip: 0, all: "" };
    // Nothing moves under a pointer that is down: what it was pressed on stays there until it is let go.
    let pressed = false;
    const now = () => {
      const feed = main.querySelector<HTMLElement>(":scope > .team-scroll-wrap");
      const strip = main.querySelector<HTMLElement>(":scope > .team-now");
      const foot = main.querySelector<HTMLElement>(":scope > .team-compose");
      const top = feed?.offsetTop ?? 0;
      return { feed, strip, foot, top, size: sizeOf(main), all: `${sizeOf(main)} ${main.scrollHeight} ${top}` };
    };
    const least = (el: HTMLElement) => Number.parseFloat(getComputedStyle(el).minHeight) || 0;
    /** What the draft's field can take with the least of the conversation still in view over the strip and the composer. */
    const share = () => {
      const { feed, strip, foot, top } = now();
      const field = foot?.querySelector("textarea");
      // A strip that is open in a short room folds before the draft gives way.
      if (!feed || !field || strip?.querySelector(".team-now-opens[aria-expanded=true]")) return;
      // In a room that isn't short the strip gives way first, down to its own least.
      const gives = strip && least(strip) ? Math.max(0, strip.offsetHeight - least(strip)) : 0;
      const others = main.scrollHeight - top - feed.offsetHeight - field.offsetHeight - gives;
      // One less: at a zoom of 150% a pixel of the page isn't a whole one of the window.
      const left = `${Math.max(0, Math.floor(main.clientHeight - least(feed) - others - 1))}px`;
      if (main.style.getPropertyValue("--team-field") !== left) main.style.setProperty("--team-field", left);
    };
    /** The owner is in the composer, and what is under the conversation doesn't fit with it. */
    const makeRoom = () => {
      const { foot } = now();
      if (!pressed && foot?.contains(document.activeElement) && main.scrollHeight > main.clientHeight) foldStrip();
    };
    const settle = () => {
      const { feed, strip, foot, top, size, all } = now();
      if (!feed) return;
      const scroll = feed.querySelector(".team-scroll");
      const readsBack = !!scroll && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight >= 48;
      const [stripNow, footNow] = [strip?.offsetHeight ?? 0, foot?.offsetHeight ?? 0];
      // The strip folded for the owner who writes, or the draft or what is said under it changed.
      const writes = !!foot?.contains(document.activeElement) && held !== null && (footNow !== was.foot || stripNow < was.strip);
      if (writes) main.scrollTop = main.scrollHeight;
      else if (held === null || (!readsBack && (size !== was.size || top !== was.top)))
        main.scrollTop = main.querySelector(":scope > .team-top .ui-notice") ? top + feed.offsetHeight - main.clientHeight : top;
      else main.scrollTop = top - held;
      held = top - main.scrollTop;
      was = { size, top, foot: footNow, strip: stripNow, all };
      makeRoom();
    };
    // A scroll that comes with other heights than those it was settled at isn't the owner's, and is settled next.
    const moved = () => {
      const { feed, top, all } = now();
      if (feed && all === was.all) held = top - main.scrollTop;
      // The browser scrolls to what the keyboard comes to.
      makeRoom();
    };
    // The field's share is set in the next frame: within this one it would change what is being observed.
    let frame = 0;
    const sizes = new ResizeObserver(() => {
      settle();
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(share);
    });
    const watch = () => {
      sizes.disconnect();
      for (const part of [main, ...main.children]) sizes.observe(part);
    };
    share();
    settle();
    watch();
    const parts = new MutationObserver(watch);
    parts.observe(main, { childList: true });
    const down = () => {
      pressed = true;
    };
    // After the click that this belongs to.
    const up = () => {
      if (pressed) setTimeout(makeRoom);
      pressed = false;
    };
    main.addEventListener("scroll", moved);
    main.addEventListener("focusin", makeRoom);
    main.addEventListener("pointerdown", down, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", up, true);
    return () => {
      cancelAnimationFrame(frame);
      sizes.disconnect();
      parts.disconnect();
      main.removeEventListener("scroll", moved);
      main.removeEventListener("focusin", makeRoom);
      main.removeEventListener("pointerdown", down, true);
      window.removeEventListener("pointerup", up, true);
      window.removeEventListener("pointercancel", up, true);
    };
  }, [room, foldStrip]);
  return short;
}

/**
 * The conversation's own scroll. It stays at its end while the owner is there, and where they are while they read
 * back: a line that arrives then moves nothing, and a button says that there is more and goes to it. It opens at
 * the mark of what is new, or at the end.
 */
function Scroller({
  stamp,
  unread,
  short,
  onEnd,
  children,
}: {
  stamp: string;
  unread: number;
  /** In a short room the button has a place of its own beside the conversation, and is its icon. */
  short: boolean;
  onEnd: () => void;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const opened = useRef(false);
  const [away, setAway] = useState(false);
  // The size the last scroll was measured at. The browser tells of a scroll before it tells of a new size, so a scroll
  // at another size isn't the owner's: at the end, the room stays there.
  const size = useRef("");
  const measure = () => {
    const el = box.current;
    if (!el) return;
    if (size.current !== sizeOf(el)) {
      if (size.current && atEnd.current) el.scrollTop = el.scrollHeight;
      size.current = sizeOf(el);
    }
    const end = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    atEnd.current = end;
    setAway(!end);
    if (end) onEnd();
  };
  const looked = useRef(measure);
  looked.current = measure;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `stamp` is what changed in the feed; measuring reads the element
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (!opened.current) {
      opened.current = true;
      const mark = el.querySelector(".team-divider--unread");
      // The mark in the middle of what is shown: the feed's own scroll, and nothing else moves.
      if (mark) el.scrollTop += mark.getBoundingClientRect().top - el.getBoundingClientRect().top - el.clientHeight / 2;
      else el.scrollTop = el.scrollHeight;
    } else if (atEnd.current) el.scrollTop = el.scrollHeight;
    measure();
  }, [stamp]);
  // A diagram is drawn a moment after its words, and the window, the strip and the draft change how much of the feed is
  // shown: at the end of the feed the room stays at the end. Elsewhere the line at the top stays where it is.
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const follow = () => {
      if (atEnd.current) el.scrollTop = el.scrollHeight;
      size.current = sizeOf(el);
    };
    const watch = new ResizeObserver(follow);
    watch.observe(el);
    const off = onGrew(el, follow);
    // The owner opened or folded something: nothing is followed, and whether this is still the end is looked at again.
    const offFolded = onFolded(el, () => {
      size.current = sizeOf(el);
      looked.current();
    });
    return () => {
      off();
      offFolded();
      watch.disconnect();
    };
  }, []);
  const latest = unread > 0 ? `${unread} new · Jump to latest` : "Jump to latest";
  const toLatest = () => box.current?.scrollTo({ top: box.current.scrollHeight, behavior: "smooth" });
  return (
    <div className="team-scroll-wrap">
      <div className="team-scroll" ref={box} onScroll={measure}>
        {children}
      </div>
      {away && (
        <div className="team-latest">
          {short ? (
            <PressIcon size="sm" label={latest} icon={<ChevronDownIcon />} subject="latest" onPress={toLatest} />
          ) : (
            <PressButton size="sm" icon={<ChevronDownIcon />} subject="latest" onPress={toLatest}>
              {latest}
            </PressButton>
          )}
        </div>
      )}
    </div>
  );
}

export function TeamPage({
  project,
  context,
  waitingSessions,
  changes,
  hasTask,
  openTask,
  openSession,
  openMessaging,
  projects = [project],
  onProject = () => {},
  startSession,
  createWorkstream,
}: Props) {
  const [load, show] = useState<TeamLoad>();
  // What this browser keeps of the room: the filter, what was read, and the overview's width. The project chosen is
  // the host's. What is shown is this window's own. The browser's copy is every window's: a change is made here, and
  // the same change alone is put into what the browser holds at that moment (`changeRoom`), never this window's whole
  // copy from when it opened. `change` says one thing, and says it the same over either.
  const [prefs, setPrefs] = useState(() => readRoom(browser()));
  const keep = useCallback((change: (now: RoomPrefs) => RoomPrefs) => {
    setPrefs(change);
    changeRoom(browser(), change);
  }, []);
  // How far the owner read in another window is read here too. Its filter and its columns stay its own.
  useEffect(() => {
    const kept = (e: StorageEvent) => {
      if (e.key === null || e.key === ROOM_KEY) setPrefs((mine) => seenElsewhere(mine, readRoom(browser())));
    };
    window.addEventListener("storage", kept);
    return () => window.removeEventListener("storage", kept);
  }, []);
  const place = placeOf(prefs, project.id);
  // The plan's edit is the project's own, or the sample's. The page opens on one that isn't saved: it was taken away with it open.
  const independent = load?.state === "ready" && load.answers.runs.execution?.mode === "workstreams";
  const workspace = independent ? JSON.stringify([project.id, place.stream]) : project.id;
  const [edit, keepEdit, savedEdit] = useUnsaved<PlanEdit>(`plan:${sampleState() === null ? workspace : "sample"}`);
  // The goal in the form that starts a run, and where it came from when it was taken from the owner's own words.
  // Kept as the form keeps them (StartRun), by the project that is shown.
  const goalOf = load?.state === "sample" ? load.data.project : workspace;
  const [, setGoal] = useUnsaved<string>(goalKey(goalOf));
  const [, setFrom] = useUnsaved<GoalFrom>(goalFromKey(goalOf));
  const [, setKeptGoals] = useUnsaved<string[]>(goalKeptKey(goalOf));
  const [tab, setTab] = useState<Tab>(edit ? "plan" : "talk");
  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  // What outlasts this drawing of the room is the window's, and only read here (web/src/team-window.ts): how current
  // what is shown is, the change that is under way and those that weren't made, and a workstream that is being
  // created. The room is drawn anew for another project and when the owner comes back from another view, and a change
  // sent before that is still on its way after it. A press asks the window itself, at that moment.
  const here = sampleState() === null ? project.id : "sample";
  const currency = useSyncExternalStore(room.subscribe, room.currency, room.currency);
  const sending = useSyncExternalStore(
    room.subscribe,
    () => room.sending(here),
    () => room.sending(here),
  );
  const making = useSyncExternalStore(
    room.subscribe,
    () => room.making(here),
    () => room.making(here),
  );
  // A page that shows an earlier answer because the last read failed is stale, whoever says so.
  const fresh = freshOf({ ...currency, failed: currency.failed || (load?.state === "ready" && load.stale === true) });
  // The form that makes a workstream. What is typed is kept while the page is away, and a save outlasts the dialog
  // and this drawing of the room: whether it worked is said also when either was closed meanwhile.
  const [streamDraft = "", setStreamDraft, streamSaved] = useUnsaved<string>(`new-stream:${here}`);
  // Where the reasons of changes that weren't made are shown now. One whose control is gone is said at the top instead.
  const [placed, setPlaced] = useState<readonly string[]>([]);
  const [refresh] = useState(() => new EventTarget());
  const [sheet, setSheet] = useState<Sheet>(null);
  const [leaderRequest, preview] = useState<LeaderRequest>();
  // A column that doesn't fit beside the conversation opens over it.
  const [drawer, setDrawer] = useState<"rail" | "side" | null>(null);
  const [search, setSearch] = useState<string | null>(null);
  const leading = useRef<HTMLElement>(null);
  const side = useRef<HTMLElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  // Where a control that jumps takes the owner: the shown part's heading, the task's own, or what waits for them. A new object is a new jump.
  const heading = useRef<HTMLHeadingElement>(null);
  const jumpedTo = useRef<HTMLSpanElement>(null);
  const [jump, setJump] = useState<{ to: "plan" | "task" | "who-leads" } | { to: "need"; task: string } | null>(null);
  useLayoutEffect(() => {
    if (!jump) return;
    // A task's card, or the card of something that waits and is no task's.
    const card = (id: string) => side.current?.querySelector<HTMLElement>(`:is([data-task="${CSS.escape(id)}"], [data-need="${CSS.escape(id)}"])`);
    if (jump.to === "need") arriveAt(card(jump.task) ?? side.current);
    else if (jump.to === "who-leads") arriveAt(leading.current?.querySelector("select") ?? leading.current);
    else arriveAt((jump.to === "task" && jumpedTo.current?.closest("summary")) || heading.current);
  }, [jump]);
  const [roomBox, roomRef, parts] = useParts();
  // Whether all of the strip is shown in a short room, where it is one line until the owner opens it.
  const [stripOpen, setStripOpen] = useState(false);
  const foldStrip = useCallback(() => setStripOpen(false), []);
  const short = useShort(roomBox, foldStrip);
  const sideWidth = prefs.sideWidth;
  // The overview's width is the owner's while it stands beside the conversation. Over it, the stylesheet's.
  const beside = parts.includes("side");
  useLayoutEffect(() => {
    side.current?.style.setProperty("width", beside ? `${sideWidth}px` : "");
  });
  // A panel is over the conversation only while the window is too narrow to have it beside. One that was open when
  // the window grew stands beside the conversation, and nothing is left over the page.
  const drawn = drawer === "rail" && !parts.includes("streams") ? "rail" : drawer === "side" && !beside ? "side" : null;
  useEffect(() => {
    if (drawer && !drawn) setDrawer(null);
  }, [drawer, drawn]);
  useEffect(() => {
    if (!drawn) return;
    const close = (e: KeyboardEvent) => {
      // Escape closes what is on top. A dialog or a menu opened from the panel closes by it, and the panel stays.
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open], [role=menu]")) return;
      setDrawer(null);
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [drawn]);
  // The focus goes into a panel that opens over the conversation, which is out of reach behind it meanwhile, and
  // back to the button that opened it when it closes. A choice made in the panel has already put the focus where it leads.
  const wasDrawn = useRef<typeof drawn>(null);
  useEffect(() => {
    const room = side.current?.closest(".team");
    const was = wasDrawn.current;
    wasDrawn.current = drawn;
    if (drawn) return arriveAt(room?.querySelector<HTMLElement>(`.team-${drawn} [aria-label="Close"]`));
    if (!was) return;
    const left = document.activeElement;
    if (left && left !== document.body && !left.closest(".team-rail, .team-side")) return;
    arriveAt(
      room?.querySelector<HTMLElement>(
        was === "rail" ? '.team-main-head [aria-label="Show workstreams and agents"]' : '.team-main-head [aria-label^="Show the overview"]',
      ),
    );
  }, [drawn]);

  const sample = load?.state === "sample";
  const data = !load
    ? null
    : load.state === "sample"
      ? load.data
      : load.state === "ready"
        ? composeTeam(load.answers, { ...context, project: project.id })
        : null;
  const rows = data ? streamRows(data) : [];
  const mail = useSent(project.id, sampleState() !== null, () => refresh.dispatchEvent(new Event("change")));
  // An archived workstream with unsent words in it is listed, and stays open until the owner leaves it: when its draft
  // was cleared or went out, what is typed next isn't another conversation's.
  const unsent = data ? unsentIn(data, (stream) => unsaved.get(messageKey(here, stream)), mail.sent) : null;
  const [stays, setStays] = useState<string | null>(null);
  const holds = place.stream !== null && (place.stream === stays || unsent?.has(place.stream)) ? place.stream : null;
  if (holds !== stays) setStays(holds);
  const team = data ? roster(data, new Set([...(unsent ?? []), ...(holds === null ? [] : [holds])])) : null;
  const canOpen = (stream: string | null) => stream === null || !!team?.workstreams.some((w) => w.id === stream) || rows.some((r) => r.id === stream);
  const shown = canOpen(place.stream) ? place.stream : null;
  const overview = independent && shown === null;
  const activeScope = data ? shown : place.stream;
  const loadedScope = independent ? load.answers.scope : shown;
  const changing = independent && loadedScope !== shown;
  // What the owner looks at: all of it, a workstream, one agent's sessions in a group, or one session
  // (web/src/team-place.ts). Each has a draft of its own and a recipient of its own (web/src/team-address.ts), kept
  // while the owner is somewhere else. A session or an agent's row that is no longer listed keeps its view while it
  // holds words of the owner's: they are never shown under another recipient.
  const { view, only, provider, among } = looking(team, place, shown, (of) => holdsWords(here, of, unsaved.get));
  // All workstreams together, where nothing is picked in it: a session or an agent's row in no workstream has its own
  // conversation.
  const summary = overview && view.kind === "all";
  const seen = seenIn(place, shown);
  const [opened, setOpened] = useState({ stream: shown, seen });
  if (opened.stream !== shown) setOpened({ stream: shown, seen });
  const seenAtOpen = opened.stream === shown ? opened.seen : seen;
  const [draft = "", writeDraft] = useUnsaved<string>(viewKey(here, view));
  const [keptTo, remember] = useUnsaved<KeptAddress>(recipientKey(viewKey(here, view)));
  // The sessions whose own conversation is read for what is shown: the one picked, the agent's in the group picked,
  // or, where all workstreams are shown, the project's coordinator.
  const coordinating = overview ? (data?.coordinator?.session ?? null) : null;
  const picked = only !== null ? [only] : provider !== null ? (among ?? []).slice(0, OWN_TALKS_READ) : coordinating !== null ? [coordinating] : [];
  const pickedKey = picked.join("\n");
  // What each read asks for, as things stand when it is made. The workbench lists only the newest sessions, so those of
  // the run and of the project's roles that it doesn't have are looked up. Whose they are, and whose conversation is
  // read, the read works out itself from the board it is answered (team-source.ts): nothing an earlier read showed
  // decides it.
  const [updates, read] = useState(TEAM_UPDATES_SHOWN);
  const asks = useRef<TeamAsks>({});
  const organized = organizes(data?.organization);
  useEffect(() => {
    asks.current = { updates, listed: context.sessions.map((s) => s.key), organized, scope: activeScope, own: picked };
  });
  // Another session, or another agent's, is picked: its conversation is read with the next read, which is asked for now.
  useEffect(() => {
    if (pickedKey) refresh.dispatchEvent(new Event("change"));
  }, [pickedKey, refresh]);
  useEffect(() => {
    if (updates !== TEAM_UPDATES_SHOWN) refresh.dispatchEvent(new Event("change"));
  }, [updates, refresh]);
  useEffect(() => {
    // A second switch can arrive while the first read is still pending. Queue the newest selection too.
    if (loadedScope !== shown) refresh.dispatchEvent(new Event("change"));
  }, [loadedScope, shown, refresh]);

  useEffect(() => {
    const again = () => refresh.dispatchEvent(new Event("change"));
    changes.addEventListener("change", again);
    // This drawing shows nothing that was read yet, whatever one before it had read. And whenever a change of this
    // window's is answered, by whichever drawing sent it, the team is read again.
    const reads = room.open();
    const heard = room.onOutdated(again);
    const stop = watchQuery(
      refresh,
      async (signal) => {
        // What the window had changed when the read began: only a read begun after a change is known to show it.
        const told = reads.begin();
        try {
          return { next: await loadTeam(project.id, AbortSignal.any([signal, AbortSignal.timeout(READ_PATIENCE)]), undefined, asks.current), told };
        } catch (error) {
          told(false);
          throw error;
        }
      },
      // A read that fails keeps what the page last showed, the owner's unsaved text included, and says so.
      ({ next, told }) => {
        told(next.state !== "failed");
        show((last) => (next.state === "failed" && last?.state === "ready" ? { ...last, stale: true } : next));
      },
      () => show((last) => (last?.state === "ready" ? { ...last, stale: true } : { state: "failed" })),
    );
    return () => {
      changes.removeEventListener("change", again);
      heard();
      reads.close();
      stop();
    };
  }, [changes, project.id, refresh]);
  // While the last read wasn't answered nothing is sent or changed from here, so the page asks again by itself. So it
  // does while only what the coordinator asks the owner couldn't be read.
  const unanswered = fresh === "stale" || data?.coordinationUnread === true;
  useEffect(() => (unanswered ? askAgain(() => refresh.dispatchEvent(new Event("change"))) : undefined), [unanswered, refresh]);

  /** Whatever the answer, the page reads its data again: it shows what is true now. */
  const send = useCallback(
    async (id: string, action: TeamAction) => {
      if (action.to === "preview-leader") {
        setSheet(null);
        preview(action.request);
        return false;
      }
      const done = await room.press(here, id, action);
      refresh.dispatchEvent(new Event("change"));
      return done;
    },
    [refresh, here],
  );
  const place_ = useCallback((id: string) => {
    setPlaced((ids) => [...ids, id]);
    return () => setPlaced((ids) => ids.toSpliced(ids.indexOf(id), 1));
  }, []);
  const again = (
    <PressButton subject="again" onPress={() => refresh.dispatchEvent(new Event("change"))}>
      Try again
    </PressButton>
  );

  if (!load)
    return (
      <div className="team team--plain">
        <Notice tone="neutral">Reading the team…</Notice>
      </div>
    );
  if (!data || !team)
    return (
      <div className="team team--plain">
        <h1>{project.name}</h1>
        {load.state === "unbuilt" ? (
          <Notice tone="info" title="Team isn't in this engine yet" live={false}>
            Team is turned on for this project, but the running engine has no Team records to show. Nothing is sent to any agent.
          </Notice>
        ) : (
          <Notice tone="danger" title="Team not updated" actions={again}>
            Agent Connector didn't answer. Nothing changed.
          </Notice>
        )}
      </div>
    );

  const selectPlace = (to: Pick<RoomPlace, "stream" | "session" | "agent" | "group">) => {
    // A place names its agent and that agent's group, or neither: one picked earlier never stays under another selection.
    const next = { ...to, agent: to.agent ?? null, group: to.agent ? (to.group ?? null) : null };
    keep((now) => withPlace(now, project.id, next));
    setSearch(null);
    setDrawer(null);
  };
  if (changing)
    return (
      <div className="team team--plain">
        {load.stale ? (
          <Notice tone="danger" actions={again}>
            Couldn't load this workstream. Nothing was sent.
          </Notice>
        ) : (
          <Notice tone="neutral">Reading the workstream…</Notice>
        )}
        {shown && (
          <PressButton subject="all" onPress={() => selectPlace({ stream: null, session: null })}>
            All workstreams
          </PressButton>
        )}
      </div>
    );
  const stands = standing(data);
  const waiting = needs(data, shown);
  // What session organization asks: every question, or those about the workstream or the session that is shown.
  const organization = data.organization ?? null;
  const asked = organization && {
    ...organization,
    waiting: organization.waiting.filter((p) => (shown === null || p.workstream === shown) && (only === null || p.session === only)),
  };
  const outside = (data.outside ?? []).filter((t) => (shown === null || t.workstream === shown) && (only === null || t.sessions.includes(only)));
  const attention = overview ? (data.streams ?? []).filter((s) => s.attention.length > 0) : [];
  // What the coordinator asks is the whole project's, so it is listed where all of it is shown.
  const escalated = overview ? coordinatorAsks(data).length : 0;
  const owed = attention.length + waiting.length + outside.length + escalated + (asked ? waitingGroups(asked).length : 0);
  const settings = load.state === "ready" ? load.answers.board.projects.find((p) => p.project === project.id) : undefined;
  const nameOf = (s: string) => sessionName(data, s);
  const shared: Shared = {
    data,
    send,
    // One change at a time, and none by data that isn't current: after a change of the page's own, and after a read
    // that wasn't answered, every control waits until the team has been read again.
    control: (id) => ({
      busy: sending.busy === id,
      disabled: fresh !== "current" || (independent && !!shown && !data.target && id !== "pause-all") || (sending.busy !== null && sending.busy !== id),
    }),
    outcome: (id) =>
      sending.refused
        .filter((r) => r.id === id)
        .map((r) => (
          <RefusedHere key={r.id} id={id} info={r.message === SAMPLE_ONLY || r.done === true} place={place_}>
            {r.message}
          </RefusedHere>
        )),
  };
  // Session organization goes the way of every change of the room's. The Workbench shows places too, so it reads them
  // again. What a press on one of these is a press on is made where they are drawn (SessionOrganization.tsx).
  const organize = async (id: string, action: TeamAction) => {
    await room.press(here, id, action);
    changes.dispatchEvent(new Event("change"));
  };
  // Agent claims from Off to Ask goes the same way, on the owner's confirmation. The keyboard goes to the room's
  // heading once it is made: the note that held it is gone.
  const claimsToAsk: TeamAction = { to: "claims", project: project.id, mode: "ask" };
  const setClaims = async () => {
    const made = await room.press(here, "claims", claimsToAsk);
    changes.dispatchEvent(new Event("change"));
    if (made) arriveAt(heading.current);
  };
  const deciding = (id: string) => ({
    ...shared.control(id),
    said: sending.refused.some((r) => r.id === id) ? shared.outcome(id) : null,
    decide: (request: OrganizationRequest) => void organize(id, { to: "organization", request }),
  });
  const asking = deciding("organization");
  const placing = deciding("organize");
  const unplaced = sending.refused.filter((r) => !placed.includes(r.id));
  const setPlace = (picked: Pick<RoomPlace, "stream" | "session" | "agent" | "group">) => {
    // A session is shown in its own workstream, and one in none as itself, whatever workstream was open.
    const next = placeFor(team, independent, picked);
    if (independent && next.stream !== shown) {
      setTab("talk");
      setOpenTaskId(null);
      setSheet(null);
      preview(undefined);
      setStripOpen(false);
      read(TEAM_UPDATES_SHOWN);
    }
    selectPlace(next);
  };
  const railInline = parts.includes("streams");
  const sideInline = parts.includes("side");
  const sideShown = sideInline ? prefs.side : drawer === "side";
  const showSide = () => (sideInline ? keep((now) => ({ ...now, side: true })) : setDrawer("side"));
  const seeTask = (task: string) => {
    const t = [data, ...data.earlier].flatMap((of) => of.tasks).find((x) => x.id === task);
    // An independent session's task is no run's: it is on the board.
    if (!t && hasTask(task)) return openTask(task);
    if (t && (only !== null || (shown !== null && t.workstream !== shown))) setPlace({ stream: independent ? shown : null, session: null });
    setDrawer(null);
    setOpenTaskId(task);
    setTab("tasks");
    setJump({ to: "task" });
  };
  const seePlan = () => {
    setDrawer(null);
    setTab("plan");
    setJump({ to: "plan" });
  };
  const seeNeed = (task: string) => {
    // One outside a run is decided in the Workbench: it is opened there where the filter leaves it out of the card.
    if (data.outside?.some((t) => t.id === task) && !outside.some((t) => t.id === task)) return openTask(task);
    showSide();
    setJump({ to: "need", task });
  };
  /** The card of one thing that waits, whatever it is about. Where the filter leaves it out, the filter is lifted. */
  const seeCard = (need: Need) => {
    if (!waiting.some((n) => n.id === need.id)) setPlace({ stream: independent ? shown : null, session: null });
    showSide();
    setJump({ to: "need", task: need.id });
  };
  const seeLeader = () => {
    setSheet("who-leads");
    setJump({ to: "who-leads" });
  };
  /** Opens the form that starts a run with the owner's own words as its goal. Nothing is sent: the form's own button starts it. */
  const startFrom = (kind: GoalFrom["kind"], text: string) => {
    // What is in the form is the form's to change, so it is read when this is pressed and not as this page last drew it.
    const [goal, from] = [(unsaved.get(goalKey(goalOf)) as string | undefined) ?? "", unsaved.get(goalFromKey(goalOf)) as GoalFrom | undefined];
    const next = goalFrom(kind, text, goal, from, keptGoals(goalOf));
    setKeptGoals(next.kept.length ? next.kept : undefined);
    setGoal(text);
    setFrom(kind === "draft" ? { ...next.from, draftStream: shown } : next.from);
    setSheet("start");
  };
  // Nothing inside a dialog opens another surface behind it (docs/ui-components.md, "Dialogs"): a dialog is modal, and
  // what opens behind it can't be reached. Whatever leaves the room from inside one, or opens something that isn't
  // drawn over it, closes the dialog first. What was typed in it is the window's (web/src/team-unsaved.ts), and is
  // there when it is opened again.
  const leaving =
    <A extends unknown[]>(go: (...to: A) => void) =>
    (...to: A) => {
      setSheet(null);
      go(...to);
    };
  const pauseAll: TeamAction = { to: "runs", change: { action: data.pausedAll ? "resume-all" : "pause-all" } };
  const inPlan = (task: string) => !sample && hasTask(task);
  const createStream = async () => {
    const [create, typed] = [createWorkstream, streamDraft];
    if (!create || making.busy || !typed.trim()) return;
    // What was typed stays where it is until the workstream exists: a save that fails loses nothing, and says why.
    if (!(await room.make(here, typed, create))) return;
    streamSaved(typed);
    setSheet((now) => (now === "new-stream" ? null : now));
  };
  const sent = independent ? mail.sent.filter((m) => m.stream === (shown ?? undefined)) : mail.sent;
  const options = leaderOptions(data);
  const agentName = (agent: string) => data.sessions.find((s) => s.agent === agent)?.agentName ?? agent;
  // What is shown of a picked session is its own conversation too, each line under the session it is from.
  const own = load.state === "ready" ? load.answers.own : undefined;
  const talk = picked.length && load.state === "ready" ? withOwn(data, own, picked, load.answers.threads) : data;
  const unreadOwn = load.state === "ready" ? picked.filter((s) => own?.[s] === null) : [];
  const readingOwn = load.state === "ready" && picked.some((s) => own?.[s] === undefined);
  // All workstreams: the coordinator's conversation, and what the owner wrote from here to whoever they chose.
  const coordinator = data.coordinator?.session ?? null;
  // A session or an agent's row picked there has its own conversation, as in a workstream.
  const items = summary
    ? feed(talk, { stream: null, session: coordinator ?? "", also: sent.map((m) => m.session), text: "" }, sent, seenAtOpen)
    : feed(talk, { stream: shown, session: only, agent: provider, among, text: search ?? "" }, sent, seenAtOpen);
  // When each session was last heard of in what is shown: the page's one suggestion among an agent's sessions goes by it.
  const heard = heardIn(items);
  // Who the draft is held to: who it was begun for, or nobody where nothing says. With nothing typed, only a session
  // the owner chose for the view (`keptFor`).
  const addressedAt = (state: Fresh) => address(data, team, view, keptFor(draft, keptTo), state, agentName, heard);
  const addressed = addressedAt(fresh);
  const { to } = addressed;
  const setDraft = (text: string | undefined) => {
    // A draft is for whoever it was begun for, or for nobody where nobody could be written to then. With nothing
    // typed, the view's own recipient stands again, unless the owner chose one.
    const next = keptAfterTyping(keptTo, draft, text, addressed.auto);
    if (next !== keptTo) remember(next);
    writeDraft(text);
  };
  const end = feedEnd(items);
  const providerName = provider === null ? null : (data.sessions.find((s) => s.agent === provider)?.agentName ?? provider);
  const filteredBy =
    only !== null
      ? sessionName(data, only)
      : providerName !== null
        ? `${providerName} sessions${shown !== null ? ` in ${streamName(data, shown)}` : ""}`
        : shown !== null
          ? streamName(data, shown)
          : null;
  const title = overview
    ? // A session or an agent's row in no workstream is named, as it is in a workstream.
      summary
      ? "All Workstreams"
      : (filteredBy ?? "All Workstreams")
    : tab === "talk" && (only !== null || provider !== null) && filteredBy !== null
      ? filteredBy
      : independent
        ? streamName(data, shown)
        : tab === "plan"
          ? "The run's plan"
          : tab === "tasks"
            ? "Tasks and rubrics"
            : (filteredBy ?? "Team chat");
  const working = team.sessions.filter((s) => s.state === "running").length;
  const lead = leaderState(data);
  // How many work in the project is no word on the run, nor on what was asked of the leader: it is said apart, as the project's.
  const about = [
    sample ? "Sample project" : project.name,
    overview ? "Independent runs" : stands.label,
    // Somebody works, and something waits for the owner all the same: one word can't say both.
    !overview && stands.state === "working" && owed ? `${owed} ${owed === 1 ? "waits" : "wait"} for you` : "",
    // A leader that can't lead as things stand is said where the leader is chosen.
    overview || lead.state === "ready" ? "" : lead.label,
    `Across the project: ${team.sessions.length === 1 ? "1 agent" : `${team.sessions.length} agents`}${working ? `, ${working} working` : ""}`,
  ]
    .filter(Boolean)
    .join(" · ");
  const startTitle = independent ? `Start a run in ${streamName(data, shown)}` : data.run ? "Start another run" : "Start a run";
  const leaderTitle = independent ? `Leader for ${streamName(data, shown)}` : "Leader";
  if (overview && (sheet === "start" || sheet === "who-leads")) setSheet(null);
  const live = runOpen(data);
  const note = to.direct
    ? // To a session as itself: said once, in the fewest words, what a message is not.
      "Only this session gets it. It starts no run and approves nothing."
    : to.session === null && !to.blocked
      ? ""
      : !live
        ? "A message is ordinary chat and gives nobody a task. A team run gives the leader a goal, and assigns work once you approve its plan."
        : data.card
          ? // The strip over the field has the way to it.
            "A plan waits for your approval. Writing here doesn't approve it."
          : "It goes into the leader's own conversation. It doesn't change the run's goal or approve anything.";
  // A picked session's own conversation is read with the next read, and may not be readable: both are said, so lines
  // that are missing are never taken for a session that said nothing.
  const unreadLine = (s: string) => (
    <p key={s} className="team-meta">
      What {sessionName(data, s)} said in its own conversation couldn't be read just now.
      {!sample && (
        <PressButton size="sm" variant="quiet" subject={s} onPress={() => openSession(s)}>
          Open its conversation
        </PressButton>
      )}
    </p>
  );
  const ownNotes =
    readingOwn || unreadOwn.length > 0 ? (
      <div className="team-own-notes" role="status">
        {readingOwn && unreadOwn.length === 0 && (
          <p className="team-meta">Reading {picked.length === 1 ? "this session's" : "these sessions'"} own conversation…</p>
        )}
        {unreadOwn.length > OWN_NOTES_SHOWN ? (
          // Many at once are one line, and which they are is a press away: the conversation keeps its room.
          <Disclosure summary={`What ${unreadOwn.length} of these sessions said in their own conversations couldn't be read just now.`}>
            {unreadOwn.map(unreadLine)}
          </Disclosure>
        ) : (
          unreadOwn.map(unreadLine)
        )}
      </div>
    ) : null;
  // All workstreams shows its conversation or its activity: a plan or tasks left open in a workstream aren't its own.
  const overTab: Tab = tab === "activity" ? "activity" : "talk";
  // The conversation of what is shown is drawn: a workstream's or the team's, or that of a session or an agent's row,
  // also of one in no workstream that was picked from all workstreams. Not the summary of all of them.
  const ownTalk = overview ? !summary && overTab === "talk" : tab === "talk";
  const activity = <TeamActivity data={data} view={view} sent={sent} names={namesOf(data)} openSession={sample ? undefined : openSession} />;
  const conversation = (
    <Conversation
      data={talk}
      filter={shown}
      items={items}
      narrowed={filteredBy !== null || !!search?.trim()}
      searching={!!search?.trim()}
      seeTask={seeTask}
      seeEarlier={sample ? undefined : () => read((n) => n + TEAM_UPDATES_SHOWN)}
      seeNeed={seeNeed}
      seePlan={seePlan}
      openSession={sample ? undefined : openSession}
      asGoal={live || overview ? undefined : (text) => startFrom("message", text)}
      fresh={fresh}
      again={(m, drawn) => {
        // What the button named when it was pressed, and nothing made anew now: the session it was written
        // to, as leader of this project in the run that was shown, or as itself by the engine's stamp for it. What
        // stands now, by data that is current, only refuses: a leader chosen since is never sent an earlier leader's
        // message from here, and a message isn't sent in another run than the one the owner pressed it in.
        const go = againAs(drawn, sendAgain(data, m, room.fresh()), m);
        if (!go) return;
        mail.dismiss(m.id);
        mail.send(go);
      }}
      dismiss={(m) => mail.dismiss(m.id)}
      editWhy={(m) => {
        const back = putBack(here, m, unsaved.get, canOpen);
        return "why" in back ? back.why : null;
      }}
      takeBack={(m) => {
        // Its words go back to who they were written for, and nowhere else (`putBack`): into that session's own view,
        // or the view of what its leader leads, held to the recipient as the message named it. What is typed in the
        // view the owner looks at, and who that is for, is left as it is. Where the words can't go, the record stays:
        // it has the only copy of them.
        const back = putBack(here, m, unsaved.get, canOpen);
        if ("why" in back) return;
        if (back.key === viewKey(here, view)) {
          remember(back.to);
          writeDraft(back.text);
        } else {
          unsaved.set(recipientKey(back.key), back.to);
          unsaved.set(back.key, back.text);
          setPlace(back.place);
        }
        // Only now that its words are in a draft is the message itself taken out of the record.
        mail.dismiss(m.id);
        arriveAt(field.current);
      }}
    />
  );

  return (
    <div
      className="team"
      key={workspace}
      ref={roomRef}
      data-state={stands.state}
      data-sample={sample || undefined}
      data-short={short || undefined}
      data-rail={railInline ? "inline" : drawer === "rail" ? "open" : "closed"}
      data-side={sideInline ? (prefs.side ? "inline" : "hidden") : drawer === "side" ? "open" : "closed"}
    >
      {drawn && (
        <PressButton className="team-scrim" variant="quiet" aria-label="Close the panel" tabIndex={-1} subject="scrim" onPress={() => setDrawer(null)}>
          {""}
        </PressButton>
      )}
      <TeamRail
        roster={team}
        waiting={sample || !waitingSessions ? new Set(data.permissions.map((p) => p.session)) : waitingSessions}
        headed={organized}
        place={{ ...place, stream: shown, session: only, agent: provider, group: provider === null ? null : (place.group ?? null) }}
        onPlace={setPlace}
        agentName={(agent) => data.sessions.find((s) => s.agent === agent)?.agentName ?? agent}
        project={sample ? { id: project.id, name: "Sample project" } : project}
        projects={sample ? [] : projects}
        onProject={onProject}
        openSession={sample ? undefined : openSession}
        onNewStream={createWorkstream && !sample ? () => setSheet("new-stream") : undefined}
        onRead={() => setSheet("read")}
        onClose={drawn === "rail" ? () => setDrawer(null) : undefined}
        coordinator={data.coordinator?.session ?? null}
        organize={
          !sample &&
          typeof settings?.organize === "string" && (
            <PressButton size="sm" variant="quiet" subject="organize" onPress={() => setSheet("organize")}>
              Session organization: {ORGANIZE_SETTING[settings.organize].label}
            </PressButton>
          )
        }
      />
      <main className="team-main" inert={drawn !== null}>
        <header className="team-main-head">
          {!railInline && (
            <PressIcon
              label="Show workstreams and agents"
              icon={<ListIcon />}
              aria-expanded={drawer === "rail"}
              subject="rail"
              onPress={() => setDrawer("rail")}
            />
          )}
          <div className="team-main-title">
            <h1 ref={heading} title={short ? `${title} · ${about}` : undefined}>
              {title}
            </h1>
            <p className={short ? "sr-only" : "team-meta"} title={about}>
              {about}
            </p>
          </div>
          {sample && (
            <Badge tone="warning" icon>
              Made-up data
            </Badge>
          )}
          <div className="team-main-tools">
            <Segmented
              label="What to show"
              size="sm"
              value={overview ? overTab : tab}
              onChange={setTab}
              options={overview ? OVERVIEW_TABS : short ? SHORT_TABS : TABS}
            />
            {!overview && (
              <>
                <Menu
                  label="Leader"
                  align="end"
                  // The one thing to do where nobody leads. Not in one session's or one agent's view: who leads isn't what is looked at there.
                  variant={data.leader || only !== null || provider !== null ? "secondary" : "primary"}
                  icon={<LeaderIcon />}
                  className="team-leader-menu"
                  disabled={shared.control("choose-leader").disabled}
                  items={options.map((o, i) => ({
                    id: o.session,
                    label: o.label,
                    tail: o.mark === null ? undefined : `· ${o.mark}`,
                    title: o.name,
                    subject: o.subject,
                    help: o.help,
                    mark: <Avatar size="sm" agent={agentOf(o.session)} />,
                    checked: o.current,
                    disabled: !o.current && o.action === null,
                    group: o.other && !options[i - 1]?.other ? "Other sessions" : i === 0 ? "Sessions in this project" : undefined,
                  }))}
                  onChoose={(session) => {
                    const chosen = options.find((o) => o.session === session);
                    if (chosen?.action && !chosen.current) send("choose-leader", chosen.action);
                  }}
                  footer={(close) => (
                    <PressButton
                      variant="quiet"
                      role="menuitem"
                      tabIndex={-1}
                      subject="who-leads"
                      onPress={() => {
                        close();
                        seeLeader();
                      }}
                    >
                      Leader details…
                    </PressButton>
                  )}
                >
                  <span className="team-leader-name">
                    {data.leader ? <NameOf data={data} session={data.leader.session} before="Leader · " /> : "Choose a leader"}
                  </span>
                </Menu>
              </>
            )}
            <span className="team-main-icons">
              {!overview && (
                <PressIcon
                  label={search === null ? "Search the conversation" : "Close the search"}
                  icon={<SearchIcon />}
                  aria-pressed={search !== null}
                  subject={search === null ? "search" : "search-close"}
                  onPress={() => {
                    setSearch(search === null ? "" : null);
                    setTab("talk");
                  }}
                />
              )}
              <PressIcon
                label={sideShown ? "Hide the overview" : owed ? `Show the overview: ${owed} need you` : "Show the overview"}
                icon={<PanelIcon />}
                aria-expanded={sideShown}
                subject={sideShown ? "side-hide" : "side-show"}
                onPress={() => {
                  // As this window shows it: the browser's copy may say otherwise by another window.
                  const side = !prefs.side;
                  if (sideInline) keep((now) => ({ ...now, side }));
                  else setDrawer(drawer === "side" ? null : "side");
                }}
              />
              {!sideShown && owed > 0 && <Badge tone="warning">{owed}</Badge>}
            </span>
          </div>
        </header>
        <div className="team-top">
          {sheet !== "who-leads" && shared.outcome("choose-leader")}
          {independent && !!shown && !data.target && (
            <Notice tone="warning" actions={again}>
              Workstream unavailable or changing. Check again before acting.
            </Notice>
          )}
          {/* Team on, agent claims Off: the step the project's setup has is here too, so nothing sends the owner elsewhere. */}
          {load.state === "ready" && data.mode === "off" && (
            <ClaimsOff
              project={project.id}
              board={load.answers.board}
              on={pressOn(data, claimsToAsk)}
              control={shared.control("claims")}
              outcome={shared.outcome("claims")}
              change={() => void setClaims()}
            />
          )}
          {unplaced.map((r) => {
            const task = aboutTask(data, r.action);
            return (
              <Notice
                key={r.id}
                tone={r.message === SAMPLE_ONLY || r.done ? "info" : "danger"}
                title={
                  r.unknown
                    ? "Change outcome unknown"
                    : r.done
                      ? "Your last change was made"
                      : task
                        ? `Not done, for “${task}”`
                        : "Your last change wasn't made"
                }
                actions={
                  <PressButton size="sm" subject={r.id} onPress={() => room.dismiss(here, r.id)}>
                    OK
                  </PressButton>
                }
              >
                {r.message}
              </Notice>
            );
          })}
          {load.state === "sample" && (
            <Notice tone="warning" title="Nothing on this page is real" live={false}>
              It shows made-up data ({load.sample}), because its address asks for a sample. Your project isn't read, and nothing you press is sent.
            </Notice>
          )}
          {load.state === "ready" && load.stale && (
            <Notice tone="danger" title="Team not updated" actions={again}>
              Agent Connector didn't answer, so this may be out of date. Nothing is sent or changed from here until the team has been read again.
            </Notice>
          )}
          {making.why !== null && sheet !== "new-stream" && (
            <Notice
              tone="danger"
              title={`The workstream “${making.name}” wasn't created`}
              actions={
                <>
                  <PressButton size="sm" variant="primary" subject="new-stream" onPress={() => setSheet("new-stream")}>
                    Open the form
                  </PressButton>
                  <PressButton size="sm" subject="new-stream-ok" onPress={() => room.madeKnown(here)}>
                    OK
                  </PressButton>
                </>
              }
            >
              {making.why} What you typed is still in the form.
            </Notice>
          )}
          {ownTalk && (search !== null || filteredBy !== null) && (
            <div className="team-filter">
              {search !== null && (
                <TextField
                  label="Search the conversation"
                  type="search"
                  autoFocus
                  placeholder="Words, a session, a workstream"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              )}
              {filteredBy !== null && (
                <p className="team-meta">
                  {/* Back to what it is part of, its workstream or everything: first in the line, where the way back is looked for. */}
                  {independent && shown !== null && (only !== null || provider !== null) ? (
                    <PressButton size="sm" variant="quiet" icon={<ChevronLeftIcon />} subject="back" onPress={() => setPlace({ stream: shown, session: null })}>
                      {streamName(data, shown)}
                    </PressButton>
                  ) : (
                    <PressButton size="sm" variant="quiet" icon={<ChevronLeftIcon />} subject="all" onPress={() => setPlace({ stream: null, session: null })}>
                      {independent ? "All workstreams" : "Show everything"}
                    </PressButton>
                  )}
                  <span>
                    {only !== null
                      ? `${filteredBy}'s own conversation, with what it sent the team.`
                      : provider !== null
                        ? `${among?.length === 1 ? "1 session" : `${among?.length ?? 0} separate sessions`}, in the order things happened. Each line is under the session it is from.${short ? "" : " One session receives your message."}`
                        : `Messages and updates for ${filteredBy}.${short ? "" : " The leader receives a thread code with your message."}`}
                  </span>
                </p>
              )}
            </div>
          )}
          {ownTalk && ownNotes}
        </div>
        {overview && overTab === "activity" ? (
          <div className="team-scroll-wrap">
            <div className="team-scroll team-scroll--page">{activity}</div>
          </div>
        ) : summary ? (
          <AllWorkstreams
            {...shared}
            openSession={openSession}
            open={(stream) => setPlace({ stream, session: null })}
            after={
              (items.length > 0 || ownNotes) && (
                <>
                  {ownNotes}
                  {items.length > 0 && conversation}
                </>
              )
            }
          />
        ) : ownTalk ? (
          <Scroller
            short={short}
            key={JSON.stringify([shown, only, provider])}
            stamp={`${items.length}:${items.at(-1)?.id}`}
            unread={unreadCount(items, Math.max(seen, seenAtOpen))}
            onEnd={() => {
              // Reading one session's lines, or one agent's, isn't reading the thread.
              if (end > seen && !only && !provider && !search?.trim()) keep((now) => readTo(now, project.id, end, shown));
            }}
          >
            {conversation}
          </Scroller>
        ) : (
          <div className="team-scroll-wrap">
            <div className="team-scroll team-scroll--page">
              {tab === "plan" && <PlanView {...shared} edit={edit ?? null} setEdit={(next) => keepEdit(next ?? undefined)} savedEdit={savedEdit} />}
              {tab === "plan" && <RunHistory data={data} />}
              {tab === "tasks" && <Tasks {...shared} filter={shown} open={openTaskId} heading={jumpedTo} openTask={openTask} inPlan={inPlan} />}
              {tab === "activity" && activity}
            </div>
          </div>
        )}
        {!overview && (
          <TeamNow
            data={data}
            sent={sent}
            stream={shown}
            session={only}
            current={sample || fresh !== "stale"}
            fixed={sample ? data.at : undefined}
            narrow={!railInline}
            short={short}
            whole={stripOpen}
            onWhole={setStripOpen}
            list={tab !== "talk" ? "none" : railInline ? "open" : "folded"}
            openSession={sample ? undefined : openSession}
            seePlan={seePlan}
            seeNeed={seeCard}
            seeTask={seeTask}
            seeTasks={() => {
              setPlace({ stream: independent ? shown : null, session: null });
              setTab("tasks");
            }}
          />
        )}
        {/* One composer, whatever is shown. Who it writes to is named over the field, and is one session. */}
        <footer className="team-compose">
          <TeamComposer
            // Each view's picker and field are its own: nothing typed or opened for one is shown for another.
            key={viewKey(here, view)}
            data={data}
            to={to}
            toNow={() => addressedAt(fresh === "stale" ? fresh : room.fresh()).to}
            addressed={addressed}
            onChoose={(chosen) => remember(keptAfterChoice(addressed.auto, chosen, draft !== "", view.kind === "group"))}
            sent={sent}
            send={mail.send}
            draft={draft}
            setDraft={setDraft}
            note={note}
            shortRoom={short}
            // What is typed becomes the goal, and stays in the field: closing the form loses nothing. A run is a
            // workstream's or the project's: none is started from a session's or an agent's own view.
            startRun={
              live || overview || view.kind === "session" || view.kind === "group"
                ? undefined
                : () => (draft.trim() ? startFrom("draft", draft.trim()) : setSheet("start"))
            }
            field={field}
            onFix={(fix) =>
              fix === "refresh" ? refresh.dispatchEvent(new Event("change")) : fix === "choose-leader" ? seeLeader() : to.session && openSession(to.session)
            }
          />
        </footer>
      </main>
      <aside className="team-side" aria-label="Decisions and run status" ref={side} hidden={!sideShown}>
        {sideInline && (
          <ResizeHandle
            rightPanel
            width={sideWidth}
            bounds={SIDE_WIDTH}
            onWidth={(w) => keep((now) => ({ ...now, sideWidth: Math.min(SIDE_WIDTH.max, Math.max(SIDE_WIDTH.min, Math.round(w))) }))}
          />
        )}
        <div className="team-side-head">
          <h2>Overview</h2>
          <Badge tone={overview ? "neutral" : stands.tone} icon={!overview && stands.tone === "warning"}>
            {overview ? "Project" : stands.label}
          </Badge>
          <PressButton
            size="sm"
            variant={data.pausedAll ? "primary" : "secondary"}
            aria-pressed={data.pausedAll}
            {...shared.control("pause-all")}
            {...pressSends(shared, "pause-all", pauseAll)}
          >
            {/* Its scope is in its name: a run's own pause and a project's stand under it, each named for what it covers. */}
            {data.pausedAll ? "Resume all projects" : "Pause all projects"}
          </PressButton>
          {/* Over the conversation the panel covers the button that opened it: it has its own way out, where a panel's is looked for. */}
          {drawn === "side" && <PressIcon label="Close" icon={<CloseIcon />} subject="side-close" onPress={() => setDrawer(null)} />}
        </div>
        {shared.outcome("pause-all")}
        {/* What the badge is about. An ended run has a notice that says it. */}
        {!overview && live && stands.why && <p className="team-meta">{stands.why}</p>}
        {/* Pause all is said at the top of every view (PausedNotice.tsx). A sample's isn't the app's, so it is said here. */}
        {!overview &&
          notices(data)
            .filter((n) => sample || n.id !== "paused-all")
            .map((n) => (
              <Notice key={n.id} tone={n.tone} title={n.title} live={false}>
                {n.text}
              </Notice>
            ))}
        {/* Who coordinates comes first: it is whom this view writes to, and whose requests come next. */}
        {overview && <CoordinatorWho {...shared} openSession={sample ? undefined : (session) => setPlace({ stream: null, session })} />}
        {/* In a workstream, or a project with one leader, who leads it: named as the composer names it. Where nobody
            leads, "Needs you" says so with the way to choose one, and nothing is said twice here. */}
        {!overview && data.leader && (
          <section aria-label="Leader">
            <h2>Leader</h2>
            <div className="team-coordinator">
              <Identity
                agent={agentOf(data.leader.session)}
                title={sessionName(data, data.leader.session)}
                meta={`${sessionOf(data, data.leader.session)?.agentName ?? "Session"} · ${independent && shown !== null ? streamName(data, shown) : "Whole project"}`}
                missing={sessionOf(data, data.leader.session)?.open === false}
              />
              <Badge tone={lead.tone}>{lead.label}</Badge>
            </div>
            {lead.note && <p className="team-meta">{lead.note}</p>}
            <Actions peers={!sample}>
              <PressButton size="sm" aria-haspopup="dialog" subject={pressOn(data, ["who-leads", data.leader.designation])} onPress={seeLeader}>
                Change leader
              </PressButton>
              {!sample && (
                <PressButton size="sm" subject={data.leader.session} onPress={() => data.leader && setPlace({ stream: shown, session: data.leader.session })}>
                  Open session
                </PressButton>
              )}
            </Actions>
          </section>
        )}
        <section aria-label="Needs you">
          <h2>{owed ? `Needs you (${owed})` : "Needs you"}</h2>
          {owed === 0 && !asking.said && !(overview && data.coordinationUnread) ? (
            <EmptyState>{shown === null ? "Nothing needs you." : "Nothing needs you in this workstream."}</EmptyState>
          ) : (
            <div className="ui-stack">
              {overview && <CoordinatorRequests {...shared} />}
              {attention.map(({ scope, attention }) => (
                <div key={scope}>
                  <PressButton size="sm" subject={scope} onPress={() => setPlace({ stream: scope, session: null })}>
                    {streamName(data, scope)}
                  </PressButton>
                  <p className="team-meta">{attention.join(" · ")}</p>
                </div>
              ))}
              {waiting.map((n) => (
                <div key={n.id} className="team-need" data-task={"task" in n ? n.task : undefined} data-need={n.id}>
                  <NeedCard
                    {...shared}
                    data={"earlier" in n ? inEarlier(data, n.earlier) : data}
                    need={n}
                    seeTask={seeTask}
                    seePlan={seePlan}
                    seeLeader={seeLeader}
                    openTask={openTask}
                    inPlan={inPlan}
                    openSession={sample ? undefined : openSession}
                    openMessaging={openMessaging}
                  />
                </div>
              ))}
              {outside.length > 0 && (
                <Card title="Outside a run" status={<Badge tone="warning">Your decision</Badge>}>
                  <CardHelp>Sessions that work on their own wait for you with these. You decide each one in Plan, in the Workbench.</CardHelp>
                  <ul className="team-progress-tasks">
                    {outside.map((t) => (
                      <li key={t.id} className="team-need" data-task={t.id}>
                        <span className="team-task-title" title={[t.title, ...t.sessions.map((s) => sessionName(data, s))].join("\n")}>
                          {t.title}
                        </span>
                        <PressButton size="sm" aria-label={`Open “${t.title}” in Plan`} subject={t.id} onPress={() => openTask(t.id)}>
                          Open
                        </PressButton>
                      </li>
                    ))}
                  </ul>
                </Card>
              )}
              {asked && <OrganizationPanel now={asked} part="waiting" {...asking} nameOf={nameOf} open={openSession} />}
            </div>
          )}
          {data.moreLoops && <FieldMessage tone="info">More sessions wait on each other than are listed here.</FieldMessage>}
        </section>
        {overview && <ProjectTurns {...shared} />}
        {!overview && <Progress data={data} rows={rows} seeTask={seeTask} />}
        {!overview && <RunStatus {...shared} openMessaging={openMessaging} start={() => setSheet("start")} />}
        {/* Nobody is appointed here, so it comes after what waits for the owner and how the run stands. */}
        {!overview && <CoordinatorNote {...shared} seeAll={() => setPlace({ stream: null, session: null })} />}
        {!sample && <Development project={project.id} name={project.name} changes={changes} nameOf={nameOf} openSession={openSession} />}
        {data.target?.run && (
          <TeamWorkers
            // Each panel beside it is keyed by the same run: a key of its own, or React draws one of them twice.
            key={`workers:${data.target.run}`}
            run={data.target.run}
            disabled={fresh !== "current" || sending.busy !== null}
            onChange={() => refresh.dispatchEvent(new Event("change"))}
          />
        )}
        {data.run && data.run.state !== "ended" && !sample && (
          <TeamAutonomy
            key={`autonomy:${data.run.id}`}
            run={{ id: data.run.id, autonomy: data.run.autonomy }}
            // Whoever leads the run now isn't offered as its own stand-in.
            sessions={data.sessions.filter((s) => s.session !== data.leader?.session).map((s) => s.session)}
            presences={JSON.stringify([data.leader?.designation, data.sessions.map((s) => [s.session, s.open])])}
            nameOf={nameOf}
            disabled={fresh !== "current" || sending.busy !== null}
            onChange={() => refresh.dispatchEvent(new Event("change"))}
          />
        )}
        {/* What would stop the run if nobody were there, read beside what the run may do without asking. */}
        {data.run && data.run.state !== "ended" && !sample && (
          <TeamOvernight
            key={`overnight:${data.run.id}`}
            run={data.run.id}
            running={data.run.state === "running" && !data.pausedAll}
            told={overnightTold(data)}
            nameOf={nameOf}
          />
        )}
        {/* The project's report stays after a run ends: that is when a night's run is read. */}
        {data.run && !sample && <TeamReport key={`report:${data.project}`} project={data.project} />}
        {!independent && <UnresolvedDeliveries {...shared} openSession={openSession} />}
        {overview && <ExecutionSetting {...shared} />}
      </aside>

      {leaderRequest && <LeaderPreview {...shared} request={leaderRequest} close={() => preview(undefined)} />}
      <Dialog open={sheet === "start"} title={startTitle} onClose={() => setSheet(null)}>
        <p className="team-meta">A run gives the team a goal. Its leader proposes a plan, and nothing is assigned until you approve it.</p>
        <StartRun
          {...shared}
          openMessaging={leaving(openMessaging)}
          sent={sent}
          done={(started, from) => {
            setSheet(null);
            // The run has what was typed as a message and never sent, so it isn't left there to be sent as well.
            usedDraft(here, started, from);
          }}
        />
      </Dialog>
      <Dialog open={sheet === "who-leads"} title={leaderTitle} onClose={() => setSheet(null)}>
        <Leader
          {...shared}
          section={leading}
          openSession={sample ? undefined : leaving(openSession)}
          startSession={
            sample || !startSession
              ? undefined
              : () => {
                  // One dialog at a time: the leader's closes for the one that starts a session.
                  setSheet(null);
                  startSession(project.id);
                }
          }
        />
      </Dialog>
      <Dialog open={sheet === "organize"} title="Session organization" onClose={() => setSheet(null)}>
        <div className="ui-stack">
          <OrganizeSetting
            project={project.id}
            settings={settings}
            {...shared.control("organize")}
            save={(mode) => void organize("organize", { to: "organize", project: project.id, organize: mode })}
            keptAs={`organize:${project.id}`}
          />
          {placing.said}
          {organization && <OrganizationPanel now={organization} part="placed" {...placing} said={null} nameOf={nameOf} open={leaving(openSession)} />}
        </div>
      </Dialog>
      <Dialog open={sheet === "read"} title="What leaders can read" onClose={() => setSheet(null)}>
        <WhatLeadersRead {...shared} />
      </Dialog>
      <Dialog open={sheet === "new-stream"} title="New workstream" onClose={() => setSheet(null)}>
        {/* Drawn whenever the dialog is open, also while the grouping is being saved and takes no other change: the
            form holds what was typed and why a save failed, and neither is lost to the save itself. */}
        <NewStream
          project={project}
          name={streamDraft}
          setName={(next) => {
            setStreamDraft(next || undefined);
            room.madeKnown(here);
          }}
          busy={making.busy}
          why={making.why}
          create={createWorkstream && !sample ? createStream : undefined}
        />
      </Dialog>
    </div>
  );
}

/**
 * A workstream for the project: a name. It groups tasks and sessions, and can stay empty. What is typed and why a save
 * failed are the page's to keep (`name`, `why`): this form is taken away with its dialog, and a failed save loses neither.
 * `create` is left out while the grouping can't take a change; what was typed stays.
 */
export function NewStream({
  project,
  name,
  setName,
  busy,
  why,
  create,
}: {
  project: { id: string; name: string };
  name: string;
  setName: (name: string) => void;
  busy: boolean;
  why: string | null;
  create: (() => void) | undefined;
}) {
  return (
    <div className="ui-stack">
      <p className="team-meta">It groups tasks and sessions of {project.name}, and can stay empty. A leader can plan into it once it exists.</p>
      <TextField label="Name" autoFocus maxLength={80} disabled={busy} value={name} onChange={(e) => setName(e.target.value)} error={why ?? undefined} />
      {!create && !busy && (
        <FieldMessage tone="info">
          A workstream can't be created just now: the project's grouping is being read or saved. What you typed stays here.
        </FieldMessage>
      )}
      <Actions align="end">
        <PressButton variant="primary" busy={busy} disabled={!name.trim() || !create} subject={JSON.stringify([project.id, name])} onPress={() => create?.()}>
          Create workstream
        </PressButton>
      </Actions>
    </div>
  );
}

/** How far the run's tasks are, for all of it and for each workstream, with each one's tasks on request. */
function Progress({ data, rows, seeTask }: { data: TeamPageData; rows: StreamRow[]; seeTask: (task: string) => void }) {
  const [all, ...streams] = rows;
  const loose = data.tasks.filter((t) => t.workstream === null);
  const unplaced = runProgress(data.run, loose);
  const list = (tasks: TeamTask[]) => (
    <ul className="team-progress-tasks">
      {tasks.map((t) => {
        const at = taskState(data, t);
        return (
          <li key={t.id}>
            <span className="team-task-title">{t.title}</span>
            <Actions align="end">
              <Badge tone={at.tone}>{at.label}</Badge>
              <PressButton size="sm" variant="quiet" aria-label={`Open “${t.title}”`} subject={t.id} onPress={() => seeTask(t.id)}>
                Open
              </PressButton>
            </Actions>
          </li>
        );
      })}
    </ul>
  );
  return (
    <section className="team-progress" aria-label="Progress">
      <h2>Progress</h2>
      {all.total === 0 ? (
        <p className="team-meta">
          {data.run
            ? data.run.state === "ended"
              ? "This run ended without tasks."
              : `${data.organization ? "The run has no tasks yet" : "No tasks yet"}. They are created when you approve the leader's plan.`
            : data.organization
              ? "No run yet. Tasks outside a run are followed in Plan, in the Workbench."
              : "No run yet, so there are no tasks to follow."}
        </p>
      ) : (
        <>
          <div className="team-meter">
            <span>{data.organization ? "The run's tasks done" : "Tasks done"}</span>
            <span>
              {all.done} of {all.total}
            </span>
          </div>
          <ProgressBar value={all.done} max={all.total} label={`Tasks done: ${all.done} of ${all.total}`} tone={all.done === all.total ? "success" : "info"} />
          {all.exceptions && (
            <p className="team-meta">
              {all.exceptions}.{runOpen(data) && " Only tasks done at their approved revision in this project count toward completion."}
            </p>
          )}
          {streams
            .filter((r) => r.total > 0)
            .map((r) => (
              <Disclosure key={r.id} summary={r.name} meta={`${r.done} of ${r.total}`} className="team-progress-stream">
                {list(tasksIn(data, r.id))}
              </Disclosure>
            ))}
          {loose.length > 0 && (
            <Disclosure summary="No workstream" meta={`${unplaced.done} of ${unplaced.total}`} className="team-progress-stream">
              {list(loose)}
            </Disclosure>
          )}
        </>
      )}
    </section>
  );
}

// ---- agent claims ----

/**
 * Agent claims are Off in a project that has Team on: why that stops the team, and the step that sets them to Ask,
 * confirmed as in the project's setup. Nothing is changed by its being shown, and never to anything but Ask.
 */
export function ClaimsOff({
  project,
  board,
  on,
  control,
  outcome,
  change,
}: {
  project: string;
  board: Board;
  /** What a press here is a press on: the project, its open run and the request that sets claims to Ask (`pressOn`). */
  on: string;
  control: { busy: boolean; disabled: boolean };
  outcome: ReactNode;
  change: () => void;
}) {
  const [asked, ask] = useState(false);
  const opener = useRef<HTMLButtonElement>(null);
  const back = useRef(false);
  // "Keep Off" takes the keyboard back to the step it came from: its own button is gone.
  useEffect(() => {
    if (asked || !back.current) return;
    back.current = false;
    arriveAt(opener.current);
  }, [asked]);
  if (asked)
    return (
      <>
        <ClaimsChange
          project={project}
          board={board}
          team
          on={{ change: on, keep: `${on}:keep` }}
          busy={control.busy}
          disabled={control.disabled && !control.busy}
          change={change}
          keep={() => {
            back.current = true;
            ask(false);
          }}
        />
        {outcome}
      </>
    );
  return (
    <>
      <Notice
        tone="warning"
        title="Agent claims are Off for this project"
        live={false}
        actions={
          <PressButton ref={opener} size="sm" variant="primary" subject={on} onPress={() => ask(true)}>
            Set agent claims to Ask
          </PressButton>
        }
      >
        {CLAIMS_OFF_IN_ROOM}
      </Notice>
      {outcome}
    </>
  );
}

// ---- the leader ----

const scopeKey = (data: TeamPageData) => (data.streams ? JSON.stringify([data.project, data.target?.scope]) : data.project);

export function Leader({
  data,
  send,
  control,
  outcome,
  openSession,
  startSession,
  section,
}: Shared & { openSession?: (session: string) => void; startSession?: () => void; section: RefObject<HTMLElement | null> }) {
  const leader = leaderState(data);
  const current = data.leader ? sessionOf(data, data.leader.session) : undefined;
  const choices = leaderChoices(data);
  const others = leaderOthers(data);
  const named = { sessions: [...data.sessions, ...others.filter((o) => !sessionOf(data, o.session))] };
  // A choice made over one run and its leader is never applied to what came instead. Without one nobody is picked for
  // the owner: a run or a project that nobody leads waits for them to choose.
  const stands = data.leader?.session ?? "";
  // The choice and the key that was typed are the window's, like everything entered in a dialog of the room: the
  // dialog closes when the owner opens the leader's conversation from it, and has them when it is opened again.
  const pick = usePick(
    `${runOpen(data) ? data.run?.id : ""}:${data.leader?.designation ?? ""}`,
    stands,
    data.candidates && [...choices, ...others.map((o) => o.session)],
    `leader:${scopeKey(data)}`,
  );
  const change = pick.value ? leaderChange(data, pick.value) : null;
  // One that no list has: its key, checked by the engine like any other.
  const [typed = "", setTyped] = useUnsaved<string>(`leader-key:${scopeKey(data)}`);
  const type = (key: string) => setTyped(key || undefined);
  const entered = SESSION_KEY.test(typed.trim()) ? typed.trim() : "";
  const byKey = entered ? leaderChange(data, entered) : null;
  const why = [change, byKey].find((c) => c?.label === null);
  const lane = data.target?.scope ?? data.leader?.scope ?? data.runScope?.workstream ?? null;
  return (
    <section className="team-leader" aria-label="Leader" ref={section}>
      <h2>Leader</h2>
      <StatusList wrap>
        <StatusItem
          tone={leader.tone}
          label={
            data.leader ? (
              <Who data={data} session={data.leader.session} />
            ) : data.streams ? (
              "Nobody leads this workstream"
            ) : runOpen(data) ? (
              "Nobody leads this run"
            ) : (
              "Nobody leads this project"
            )
          }
          value={leader.label}
          note={leader.note ?? (data.leader ? `${leaderMode(data.leader)}.` : undefined)}
        />
      </StatusList>
      {lane !== null && (
        <p className="team-meta">{data.leader ? `Leads ${partName(data, lane)} only.` : `This run is led for ${partName(data, lane)} only.`}</p>
      )}
      {/* The project has no session to choose, as the line above says. The app's own dialog starts one: nothing is sent to it. */}
      {startSession && data.candidates?.length === 0 && !data.leaders.length && !data.leader && (
        <Actions>
          <PressButton variant="primary" subject="start-session" onPress={startSession}>
            Start a session
          </PressButton>
        </Actions>
      )}
      {choices.length + others.length > 0 && (
        <div className="ui-form-row">
          <PickSelect
            label={data.leader ? "Change leader" : "Choose a leader"}
            pick={pick}
            options={choices}
            others={{ label: "Other sessions (checked when you make one leader)", options: others.map((o) => o.session) }}
            name={(c) => sessionName(named, c)}
            none={pick.value || pick.dropped === "gone" ? undefined : "Choose a session"}
            disabled={control("choose-leader").busy}
          />
          <PressButton
            variant={["reappoint", "none", "planless"].includes(leader.state) ? "primary" : "secondary"}
            {...control("choose-leader")}
            disabled={control("choose-leader").disabled || !change || change.label === null}
            subject={pressOn(data, change)}
            onPress={() => change && change.label !== null && send("choose-leader", change.action)}
          >
            {change?.label ?? "Make leader"}
          </PressButton>
        </div>
      )}
      <Disclosure summary="A session that isn't listed">
        <div className="ui-stack">
          <TextField
            label="Its key"
            placeholder="agent:session id"
            spellCheck={false}
            value={typed}
            disabled={control("choose-leader:key").busy}
            error={typed.trim() && !entered ? "Enter the key as agent:session id, for example claude:0a1b2c3d." : undefined}
            help={byKey === null && entered ? "It leads already." : undefined}
            onChange={(e) => type(e.target.value)}
          />
          <Actions>
            <PressButton
              {...control("choose-leader:key")}
              disabled={control("choose-leader:key").disabled || !byKey || byKey.label === null}
              subject={pressOn(data, byKey)}
              onPress={async () => {
                if (byKey && byKey.label !== null && (await send("choose-leader:key", byKey.action))) type("");
              }}
            >
              Make it leader
            </PressButton>
          </Actions>
          {outcome("choose-leader:key")}
        </div>
      </Disclosure>
      {why?.label === null && <FieldMessage tone="info">{why.why}</FieldMessage>}
      {/* What the session about to be named lacks to lead this, and who could instead: the engine's reading. A sample asks nothing. */}
      {sampleState() === null &&
        [change && change.label !== null ? pick.value : "", byKey && byKey.label !== null ? entered : ""]
          .filter((s, i, all) => s && all.indexOf(s) === i)
          .map((s) => (
            <CanLead
              key={s}
              of={runOpen(data) && data.run ? { run: data.run.id } : { project: data.project, scope: lane }}
              session={s}
              nameOf={(c) => sessionName(named, c)}
            />
          ))}
      {(entered || others.some((o) => o.session === pick.value)) && !why && (
        <FieldMessage tone="info">Agent Connector checks this session when you make it leader: {CHECKED_WHEN_NAMED}</FieldMessage>
      )}
      {outcome("choose-leader")}
      {(leader.state === "closed" || leader.state === "held") && current && openSession && (
        <Actions>
          <PressButton size="sm" subject={current.session} onPress={() => openSession(current.session)}>
            Open its conversation
          </PressButton>
        </Actions>
      )}
    </section>
  );
}

/** What a leader may read of the project's workstreams to plan: each name, with the owner's one line, unless hidden. */
function WhatLeadersRead(shared: Shared) {
  const streams = shared.data.workstreams.filter((w) => !w.archived);
  if (!streams.length) return <p className="team-meta">This project has no workstreams yet.</p>;
  const hidden = streams.filter((w) => w.hiddenFromAgents).length;
  return (
    <div className="team-read">
      <p className="team-meta">To plan, a leader reads each workstream's name and one line from you. Nothing else of it.{hidden ? ` ${hidden} hidden.` : ""}</p>
      {streams.map((w) => (
        <StreamNote key={w.id} {...shared} stream={w} />
      ))}
    </div>
  );
}

function StreamNote({ data, stream, send, control, outcome }: Shared & { stream: TeamWorkstream }) {
  // Only what the owner touches here: the rest shows, and stays, as it is stored, whoever changes it meanwhile.
  const [draft = {}, setDraft, saved] = useUnsaved<StreamDraft>(`stream:${stream.id}`);
  const change = describeChange(stream, draft);
  const id = `stream:${stream.id}`;
  // While it is being saved the fields wait: what is shown is what is sent.
  const { busy } = control(id);
  return (
    <Disclosure summary={stream.name} meta={stream.hiddenFromAgents ? "Hidden" : undefined}>
      <div className="ui-stack">
        <TextArea
          label="What it is for"
          rows={2}
          disabled={busy}
          maxLength={TEAM_LIMITS.workstreamPurposeChars}
          value={draft.purpose ?? stream.purpose}
          help={overwrites(stream, draft) ?? undefined}
          // One line, as the engine stores it.
          onChange={(e) => setDraft({ ...draft, purpose: e.target.value.replace(/[\r\n]+/g, " "), over: draft.over ?? stream.purpose })}
        />
        <Checkbox
          label="Hide from agents"
          help="No leader reads its name or this line."
          disabled={busy}
          checked={draft.hidden ?? stream.hiddenFromAgents}
          onChange={(e) => setDraft({ ...draft, hidden: e.target.checked })}
        />
        <Actions>
          <PressButton
            size="sm"
            aria-label={`Save what leaders read of ${stream.name}`}
            {...control(id)}
            disabled={control(id).disabled || !change}
            subject={pressOn(data, change)}
            onPress={async () => {
              if (change && (await send(id, { to: "plans", change }))) saved(draft);
            }}
          >
            Save
          </PressButton>
        </Actions>
        {outcome(id)}
      </div>
    </Disclosure>
  );
}

// ---- the conversation ----

/** An answer as its writer formatted it, at its full length only on request: the feed stays readable when it writes a page. */
function Long({ children }: { children: string }) {
  return (
    <div className="team-answer">
      <FoldedMarkdown text={children} />
    </div>
  );
}

/** What opening an update adds to its summary: the whole of what its session wrote, and the report it came with. */
function UpdateMore({ data, entry }: { data: TeamPageData; entry: Extract<FeedItem, { kind: "update" }>["entry"] }) {
  const text = updateText(entry);
  if (!text.original && !text.report) return null;
  return (
    <Disclosure summary={text.more}>
      {text.original && <Said by={sessionName(data, entry.session)}>{text.original}</Said>}
      {text.report && <ReportView {...text.report} />}
    </Disclosure>
  );
}

/**
 * The one conversation: what the owner wrote, what the leader answered, each session's reports, and Agent
 * Connector's own lines, oldest first (feed in team-room.ts). Each line says who, in which part, about which
 * workstream and when. A report shows its summary; the rest opens on request.
 */
export function Conversation({
  data,
  filter,
  items = feed(data, { ...NO_FILTER, stream: filter }),
  narrowed = filter !== null,
  searching = false,
  seeTask,
  seeEarlier,
  seeNeed,
  seePlan,
  ...acts
}: MessageActions & {
  data: TeamPageData;
  filter: Filter;
  /** The feed as the room filtered it; without it, the whole conversation under the workstream's filter. */
  items?: FeedItem[];
  /** A filter or a search is on, so an empty feed isn't an empty conversation. */
  narrowed?: boolean;
  searching?: boolean;
  seeTask: (task: string) => void;
  /** Reads more of the run's updates than are shown. */
  seeEarlier?: () => void;
  /** Goes to what waits for the owner about a task. */
  seeNeed?: (task: string) => void;
  seePlan?: () => void;
}) {
  // More of the run's updates than were read: said, with the way to read them, also where a filter leaves nothing of
  // what was read. What matches may be among the earlier ones.
  const earlier = !!data.moreUpdates && (
    <li className="team-divider">
      <span>{data.moreUpdates === 1 ? "1 earlier update from an agent isn't shown." : `${data.moreUpdates} earlier updates from agents aren't shown.`}</span>
      <PressButton size="sm" variant="quiet" disabled={!seeEarlier} subject="earlier" onPress={() => seeEarlier?.()}>
        Show earlier updates
      </PressButton>
    </li>
  );
  if (!items.length) {
    const nothing = (
      <EmptyState>
        {filter !== null && !searching && !earlier
          ? "No messages or updates in this workstream yet."
          : narrowed
            ? earlier
              ? "Nothing in the updates read so far matches."
              : "Nothing in the conversation matches."
            : data.leader
              ? "Nothing has been said yet. Write to the leader below, or start a run to give the team a goal."
              : "No conversation yet. Choose a leader, then write to it or start a run."}
      </EmptyState>
    );
    if (!narrowed || !earlier) return nothing;
    return (
      <ol className="team-talk" aria-label="Team conversation">
        {earlier}
        <li>{nothing}</li>
      </ol>
    );
  }
  const when = (at: number) => <time dateTime={new Date(at).toISOString()}>{clock(at)}</time>;
  const newest = items.findLast((i) => i.kind === "owner" && i.sent)?.id;
  return (
    <ol className="team-talk" aria-label="Team conversation">
      {earlier}
      {items.map((i) => {
        if (i.kind === "unread")
          return (
            <li key={i.id} className="team-divider team-divider--unread">
              <span>{i.count === 1 ? "1 new since you last read" : `${i.count} new since you last read`}</span>
            </li>
          );
        if (i.kind === "line")
          return (
            <li key={i.id} className="team-divider">
              <span>
                {i.text} {clock(i.at)}
              </span>
              {i.plan && seePlan && (
                <PressButton size="sm" variant="quiet" subject={i.id} onPress={seePlan}>
                  Review the plan
                </PressButton>
              )}
            </li>
          );
        const thread = filter === null && "stream" in i && i.stream ? ` · ${streamName(data, i.stream)}` : "";
        if (i.kind === "owner")
          return (
            <OwnerMessage
              // One message all the way: what the owner opened on it stays open when its line arrives in the session's log.
              key={i.sent ? `sent:${i.sent.id}` : i.id}
              data={data}
              item={i}
              newest={i.id === newest}
              named={filter === null}
              {...acts}
            />
          );
        if (i.kind === "background")
          return (
            <li key={i.id} className="team-line">
              <BackgroundRow data={data} item={i} />
            </li>
          );
        if (i.kind === "note")
          return (
            <li key={i.id} className="team-line team-line--note">
              <div className="team-meta">
                {/* A picked session's own line names that session: it may never have led. */}
                {i.goal
                  ? `Run goal · written by ${i.goal.by ? sessionName(data, i.goal.by) : "the project's coordinator"} under its authority, not by you`
                  : i.own && i.to
                    ? `Message to ${sessionName(data, i.to)}`
                    : "Message to the leader"}{" "}
                · {clock(i.at)}
                {thread}
              </div>
              <Long>{i.text}</Long>
            </li>
          );
        const session = i.kind === "said" ? i.session : i.entry.session;
        const agent = sessionOf(data, session)?.agent ?? agentOf(session);
        const head = (part: string, more?: ReactNode) => (
          <div className="team-msg-head">
            <b className="team-msg-name">{sessionName(data, session)}</b>
            {part && <span className="team-chip">{part}</span>}
            {more}
            <span className="team-meta">{when(i.at)}</span>
          </div>
        );
        if (i.kind === "said")
          return (
            <li key={i.id} className="team-msg">
              <Avatar agent={agent} />
              <div className="team-msg-body">
                {/* A leader's line is the leader's by the run's record. A picked session's own line says the part it has now, or none. */}
                {head(i.own ? partNow(data, i.session) : "Leader", thread && <span className="team-meta">{thread}</span>)}
                <Long>{i.text}</Long>
              </div>
            </li>
          );
        const e = i.entry;
        const text = updateText(e);
        const status = updateStatus(e.did);
        return (
          <li key={i.id} className="team-msg team-update">
            <Avatar agent={agent} />
            <div className="team-msg-body">
              {head(
                partIn(data, e),
                <>
                  <span className="team-chip">{streamName(data, e.workstream)}</span>
                  {e.did !== "progress" && <Badge tone={status.tone}>{status.label}</Badge>}
                  {i.needsOwner && <Badge tone="warning">Needs you</Badge>}
                </>,
              )}
              <p className="team-agent-text" title={DID[e.did]}>
                <MarkdownLine text={text.summary} />
              </p>
              <Actions>
                {i.needsOwner && e.task && seeNeed && (
                  <PressButton size="sm" subject={`need:${e.task}`} onPress={() => e.task && seeNeed(e.task)}>
                    Review
                  </PressButton>
                )}
                {e.task && (
                  <PressButton size="sm" variant="quiet" subject={e.task} onPress={() => e.task && seeTask(e.task)}>
                    View rubric
                  </PressButton>
                )}
              </Actions>
              <UpdateMore data={data} entry={e} />
              {i.earlier.length > 0 && (
                <Disclosure summary={i.earlier.length === 1 ? "1 earlier update on this" : `${i.earlier.length} earlier updates on this`}>
                  <ul className="team-earlier-updates">
                    {/* Folded, never cut: each earlier update opens to everything its session wrote and reported, as the newest does. */}
                    {i.earlier.map((old) => (
                      <li key={old.id}>
                        <span className="team-meta">{clock(old.at)}</span>{" "}
                        <span className="team-agent-text">
                          <MarkdownLine text={updateText(old).summary} />
                        </span>
                        <UpdateMore data={data} entry={old} />
                      </li>
                    ))}
                  </ul>
                </Disclosure>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

// ---- tasks and rubrics ----

/**
 * What the owner can press for a task, with more beside it, and why the last press wasn't made. Each control belongs to
 * what it was drawn for: a newer proposal, mark, claim or revision gets a new one. `lead`: the first settles what the
 * owner is shown the task for, so it stands out. In a task's own row every one of them is only something they can do.
 */
function TaskActs({
  acts,
  at,
  lead,
  first,
  data,
  send,
  control,
  outcome,
  children,
}: Shared & { acts: TaskAct[]; at: string; lead?: boolean; first?: ReactNode; children?: ReactNode }) {
  const id = (a: TaskAct) => `${at}:${a.act}`;
  return (
    <>
      <Actions>
        {first}
        {acts.map((a, i) =>
          a.question ? (
            <Confirm
              key={a.act}
              label={a.label}
              question={a.question}
              danger={a.danger}
              size="sm"
              disabled={control(id(a)).disabled}
              {...confirmSends({ data, send }, id(a), a.action, a.subject)}
            />
          ) : (
            <PressButton
              key={`${a.act}:${a.subject}`}
              size="sm"
              variant={lead && i === 0 ? "primary" : "secondary"}
              {...control(id(a))}
              {...pressSends({ data, send }, id(a), a.action, a.subject)}
            >
              {a.label}
            </PressButton>
          ),
        )}
        {children}
      </Actions>
      {acts.map(
        (a) =>
          a.leaves && (
            <p key={a.act} className="team-meta">
              “{a.label}”: {a.leaves}
            </p>
          ),
      )}
      {acts.map((a) => (
        <Fragment key={a.act}>{outcome(id(a))}</Fragment>
      ))}
    </>
  );
}

type TaskLinks = { openTask: (task: string) => void; inPlan: (task: string) => boolean };

/** `heading` is given the title of the task that is `open`: a control that shows a task moves the focus there. */
export function Tasks({
  filter,
  open,
  heading,
  ...rest
}: Shared & TaskLinks & { filter: Filter; open: string | null; heading?: RefObject<HTMLSpanElement | null> }) {
  const { data } = rest;
  const list = tasksIn(data, filter);
  const rows = (of: TeamPageData, tasks: TeamTask[]) =>
    tasks.map((t) => (
      <TaskRow key={t.id + (open === t.id ? ":open" : "")} {...rest} data={of} task={t} open={open === t.id} heading={open === t.id ? heading : undefined} />
    ));
  // Of a run that isn't shown, only what still waits for the owner.
  const earlier = data.earlier.flatMap(({ run }) => {
    const of = inEarlier(data, run.id);
    const waiting = tasksIn(of, filter).filter((t) => taskNeeds(of, t).length);
    return waiting.length ? [{ of, run, waiting }] : [];
  });
  return (
    <div className="team-tasks" onKeyDown={onceOnSummary}>
      {list.length ? (
        <>
          <p className="ui-group-help">Each task with how it will be judged: what its worker reports, and what its latest review that counts found.</p>
          {rows(data, list)}
        </>
      ) : (
        <EmptyState>
          {data.run
            ? data.tasks.length || data.run.state === "ended"
              ? "No tasks here in this run."
              : "No tasks here yet. They are created when you approve a plan."
            : data.organization
              ? "No run yet."
              : "No run yet, so no tasks."}
          {data.organization && " This lists a run's tasks. Those outside a run are in Plan, in the Workbench."}
        </EmptyState>
      )}
      {earlier.map(({ of, run, waiting }) => (
        <section key={run.id} className="team-tasks" aria-label={fromRun(run)}>
          <h3>{fromRun(run)}</h3>
          <p className="ui-group-help">What still waits for you in it. The run shown now doesn't touch these tasks.</p>
          {rows(of, waiting)}
        </section>
      ))}
    </div>
  );
}

/** What was found about a task, in a list of why it is the owner's. A long list of files is folded away, with how many there are. */
const Found = ({ lines }: { lines: FoundLine[] }) =>
  lines.map(({ line, files }) => (
    <li key={JSON.stringify([line, files?.names])}>
      {line}
      {files && (
        <Disclosure summary={files.label}>
          <ul className="team-files">
            {files.names.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
          {files.rest && <p className="team-meta">{files.rest}</p>}
        </Disclosure>
      )}
    </li>
  ));

function ProposalChecks({ data, task }: { data: TeamPageData; task: TeamTask }) {
  const work = workOf(data, task);
  const proposal = work?.proposal;
  if (task.settling || !work || !proposal || (proposal.state !== "pending" && proposal.state !== "confirmed") || proposal.verification === undefined)
    return null;
  const review = standingVerdict(work);
  const checks = verificationLines(proposal.verification ?? []);
  return (
    <div>
      <h3>Worker verification</h3>
      {checks.length ? <ReportedChecks lines={checks} /> : <p className="team-meta">No checks reported.</p>}
      {review && (
        <p className="team-meta">
          {review.verdict === "approved" ? "Reviewer approved the proposal." : "Reviewer requested changes."}{" "}
          {review.summary ? <MarkdownLine text={review.summary} /> : "No review summary provided."}
        </p>
      )}
    </div>
  );
}

function TaskRow({
  task,
  open,
  heading,
  openTask,
  inPlan,
  ...shared
}: Shared & TaskLinks & { task: TeamTask; open: boolean; heading?: RefObject<HTMLSpanElement | null> }) {
  const { data } = shared;
  const state = taskState(data, task);
  const acts = taskActs(data, task);
  const turn = lastTurn(data, task);
  const stopped = stoppedAs(data, task);
  const others = heldByOthers(data, task);
  const arbitration = arbitrationAs(data, task);
  const ruled = workOf(data, task)?.arbitration;
  const aside = runOpen(data) ? asideAs(data, task) : null;
  const notTold = leaderUntold(data, task);
  const found = foundOn(data, task);
  const earlier = earlierVerdicts(data, task);
  // Its review rounds, once there were two: whether each round's reviewer was the same session, resumed or replaced.
  const rounds = reviewerRounds(data, task);
  const waits = waitsAs(data, task);
  const adrift = adriftAs(data, task);
  const silent = reviewSilent(data, task);
  // Where its latest work isn't from the session that has it now.
  const author = workOf(data, task)?.proposal?.by;
  // Its marks as they stand, then what else makes its proposed work the owner's.
  const marks = marksOf(data, task).map((r) => markSaid(data, task, r));
  const reasons = [
    ...marks,
    ...whyYours(data, task).filter((why) => !marks.includes(why)),
    // One that is held for its leader or an arbiter isn't the owner's to decide yet: said apart, below.
    ...(stopped && !others ? [stopped.says] : []),
    ...(aside ? [aside.says] : []),
    ...(notTold ? [notTold] : []),
  ];
  return (
    <Disclosure
      className="team-task"
      section
      open={open}
      summary={
        <span className="team-task-summary">
          <span className="team-task-title" ref={heading}>
            {task.title}
          </span>
          <Badge tone={state.tone} icon={state.tone === "warning"}>
            {state.label}
          </Badge>
        </span>
      }
    >
      <p className="team-meta">
        {streamName(data, task.workstream)} · Worker: {task.agent ? <Who data={data} session={task.agent} /> : "nobody named"} · Reviewer:{" "}
        {task.reviewer ? <Who data={data} session={task.reviewer} /> : "nobody named"}
        {task.holder && task.holder !== task.agent && (
          <>
            {" "}
            · Held by <Who data={data} session={task.holder} />
          </>
        )}
        {author && author !== (task.holder ?? task.agent) && (
          <>
            {" "}
            · Its latest work is from <Who data={data} session={author} />
          </>
        )}
      </p>
      {earlier && <p className="team-meta">{earlier}</p>}
      {rounds.length > 0 && (
        // In full: a session's name is as long as its owner made it, and a line that is cut would hide whether the
        // reviewer was the same, and made the row wider than a narrow window.
        <StatusList wrap>
          {rounds.map((r) => (
            <StatusItem key={r.id} tone={r.tone} label={r.label} value={r.value} note={r.note} />
          ))}
        </StatusList>
      )}
      {advised(data, task).map((said) => (
        <p key={said} className="team-meta">
          {said}
        </p>
      ))}
      {waits && <p className="team-meta">{waits}</p>}
      {task.objective && <Markdown text={task.objective} />}
      {task.dependencies.length > 0 && (
        <p className="team-meta">
          After:{" "}
          {task.dependencies
            .map((d) => data.tasks.find((x) => x.id === d)?.title)
            .map((title) => (title === undefined ? "a task outside this run" : quoted([title])))
            .join(", ")}
        </p>
      )}
      <h3>Rubric</h3>
      {task.criteria.length ? (
        <ol className="team-rubric">
          {task.criteria.map((c, i) => {
            const claims = criterionClaims(c, silent);
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: a criterion is its position in the task's revision, and two may read the same
              <li key={i}>
                <span>{c.text}</span>
                <span className="team-meta">
                  Worker: {claims.worker}
                  {c.by && (
                    <>
                      , by <Who data={data} session={c.by} />
                    </>
                  )}{" "}
                  · Reviewer:{" "}
                  {claims.tone === "neutral" ? (
                    claims.reviewer
                  ) : (
                    <Badge tone={claims.tone} icon>
                      {claims.reviewer}
                    </Badge>
                  )}
                </span>
                {criterionSaid(data, task, i).map((s, n) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: what was said of one criterion is a fixed list, and two may read the same
                  <Said key={n} by={s.by}>
                    {s.text}
                  </Said>
                ))}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="team-meta">No criteria.</p>
      )}
      <ProposalChecks data={data} task={task} />
      {runOpen(data) && changedAfterApproval(task) && !aside && <FieldMessage tone="warning">{changedText(data, task)}</FieldMessage>}
      {adrift && !stopped && !aside && <FieldMessage tone="warning">{adrift}</FieldMessage>}
      {reasons.length > 0 && (
        <div>
          <h3>Yours to decide</h3>
          <ul className="team-reasons">
            {reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
            <Found lines={found} />
          </ul>
        </div>
      )}
      {others && stopped && <p className="team-meta">{stopped.says}</p>}
      {arbitration && <p className="team-meta">{arbitration}</p>}
      {ruled?.summary && <Said by={sessionName(data, ruled.arbiter)}>{ruled.summary}</Said>}
      {task.blocker && task.holder && <Said by={sessionName(data, task.holder)}>{task.blocker}</Said>}
      {task.column === "blocked" && task.holder && <p className="team-meta">{blockedAs(data, task)}</p>}
      {turn && (
        <p className="team-meta">
          The last turn of <Who data={data} session={task.holder} /> {turnEnding(turn)}.
        </p>
      )}
      {task.settling && <FieldMessage tone="info">{SETTLING}</FieldMessage>}
      {acts.length > 0 && <TaskActs {...shared} acts={acts} at={`row:${task.id}`} />}
      {canReassign(data, task) && <Named {...shared} task={task} />}
      {inPlan(task.id) && (
        <Actions>
          <PressButton size="sm" subject={task.id} onPress={() => openTask(task.id)}>
            Open in Plan
          </PressButton>
        </Actions>
      )}
    </Disclosure>
  );
}

/** Who the owner names to do a task and to review it. Naming a worker has the engine offer it the task. It gives neither a role. */
function Named({ data, send, control, outcome, task }: Shared & { task: TeamTask }) {
  const sessions = sessionChoices(data, task.agent, task.reviewer);
  // Each choice is over the name that stands: one changed elsewhere meanwhile is shown, and a choice over it is dropped.
  const agent = usePick(`agent:${task.agent ?? ""}`, task.agent ?? "", data.candidates && sessions);
  const reviewer = usePick(`reviewer:${task.reviewer ?? ""}`, task.reviewer ?? "", data.candidates && sessions);
  const held = heldFirst(data, task);
  const row = (
    id: string,
    label: string,
    pick: typeof agent,
    now: string | null,
    change: (session: string | null) => Extract<TeamAction, { to: "runs" }>["change"],
  ) => (
    <>
      <div className="ui-form-row">
        <PickSelect label={label} pick={pick} options={sessions} name={(s) => sessionName(data, s)} none="Nobody" disabled={control(id).busy} />
        <PressButton
          size="sm"
          aria-label={`Save the ${label.toLowerCase()} of ${task.title}`}
          {...control(id)}
          disabled={control(id).disabled || pick.dropped === "gone" || pick.value === (now ?? "")}
          {...pressSends({ data, send }, id, { to: "runs", change: change(pick.value || null) })}
        >
          Save
        </PressButton>
      </div>
      {outcome(id)}
    </>
  );
  return (
    <Disclosure summary="Change who does or reviews it">
      <div className="ui-stack">
        {held ? (
          <FieldMessage tone="info">{held}</FieldMessage>
        ) : (
          row(`agent:${task.id}`, "Worker", agent, task.agent, (s) => ({ action: "set-agent", task: task.id, agent: s }))
        )}
        {row(`reviewer:${task.id}`, "Reviewer", reviewer, task.reviewer, (s) => ({ action: "set-reviewer", task: task.id, reviewer: s }))}
        {!held && <p className="team-meta">A worker you name is offered the task once it can start, and claims it at once by accepting.</p>}
        <p className="team-meta">
          Naming a reviewer gives it no role: a session reviews only with the reviewer's role for the part of this project the task is in.
        </p>
      </div>
    </Disclosure>
  );
}

// ---- what needs the owner ----

/** What a session asks, by the engine's word for it. */
const ASKS: Record<TeamPermission["kind"], { title: string; badge: string; about: (p: TeamPermission) => string }> = {
  permission: { title: "A session asks permission", badge: "Permission", about: (p) => `your answer about ${p.title}` },
  question: { title: "A session asks you something", badge: "Question", about: () => "your answer to its question" },
  plan: { title: "A session shows you its own plan", badge: "Its plan", about: () => "your decision on it" },
};

export function NeedCard({
  need,
  seeTask,
  seePlan,
  seeLeader,
  openTask,
  inPlan,
  openSession,
  openMessaging,
  ...shared
}: Shared &
  TaskLinks & {
    need: Need;
    openMessaging: () => void;
    seeTask: (task: string) => void;
    seePlan: () => void;
    seeLeader: () => void;
    openSession?: (session: string) => void;
  }) {
  const { data, control, outcome } = shared;
  const stream = need.workstream === null ? "All workstreams" : streamName(data, need.workstream);
  // The data is its own run's: which one that is, where it isn't the one shown.
  const where = "earlier" in need && need.earlier && data.run ? `${fromRun(data.run)} · ${stream}` : stream;
  if (need.kind === "messaging")
    return (
      <Card title="Agent messaging is off" status={<Badge tone="warning">Nothing is sent</Badge>}>
        <CardHelp>{messagingOff(data)}</CardHelp>
        <CardHelp>“Require first-contact approval” can stay on.</CardHelp>
        <Actions>
          <PressButton size="sm" variant="primary" subject="messaging" onPress={openMessaging}>
            Open Messaging settings
          </PressButton>
        </Actions>
      </Card>
    );
  if (need.kind === "hidden") {
    // Another reason, and one a later engine adds, is said in the engine's words alone.
    const hidden = data.planBlocked?.code === "workstream-hidden" ? need.workstream : null;
    return (
      <Card title="The leader can't propose a plan" status={<Badge tone="warning">{hidden === null ? "No plan" : "Hidden"}</Badge>}>
        <CardHelp>{data.planBlocked?.message}</CardHelp>
        {hidden !== null && (
          <Actions>
            <PressButton
              variant="primary"
              {...control(need.id)}
              {...pressSends(shared, need.id, { to: "plans", change: { action: "describe-workstream", workstream: hidden, hideFromAgents: false } })}
            >
              Show {partName(data, hidden)} to agents
            </PressButton>
          </Actions>
        )}
        {outcome(need.id)}
      </Card>
    );
  }
  if (need.kind === "plan-stalled")
    return (
      <Card title="The leader stopped without a plan" status={<Badge tone="warning">No plan</Badge>}>
        <CardHelp>
          {sessionName(data, need.session)} was asked twice and ended its turns without one. Ask it in its own conversation, or choose another leader.
        </CardHelp>
        <Actions>
          {openSession && (
            <PressButton size="sm" variant="primary" subject={need.session} onPress={() => openSession(need.session)}>
              Open the leader's conversation
            </PressButton>
          )}
          <PressButton size="sm" subject="choose-leader" onPress={seeLeader}>
            Choose another leader
          </PressButton>
        </Actions>
      </Card>
    );
  if (need.kind === "leading") {
    const { code, message } = data.planBlocked ?? {};
    // Appointing it again would change nothing: its client isn't given the tool.
    const other = code === "run-leader-tool";
    const again = data.leader && !other ? leaderChange(data, data.leader.session) : null;
    const title = !data.leader ? "Choose who leads this run" : other ? "Choose another leader" : "Appoint the leader again";
    return (
      <Card title={title} status={<Badge tone="warning">{other ? "Can't plan" : leaderState(data).label}</Badge>}>
        <CardHelp>
          {data.leader && `${sessionName(data, data.leader.session)}. `}
          {other || code === "run-leader-role" ? message : leaderState(data).note}
        </CardHelp>
        {again && again.label === null && <CardHelp>{again.why}</CardHelp>}
        <Actions>
          {again && again.label !== null && (
            <PressButton variant="primary" {...control(need.id)} {...pressSends(shared, need.id, again.action)}>
              {again.label}
            </PressButton>
          )}
          {leaderChoices(data).length + leaderOthers(data).length > 0 && (
            <PressButton size="sm" variant={other ? "primary" : "secondary"} subject="choose-leader" onPress={seeLeader}>
              {data.leader ? "Choose another leader" : "Choose a leader"}
            </PressButton>
          )}
        </Actions>
        {outcome(need.id)}
      </Card>
    );
  }
  if (need.kind === "plan") {
    const plan = data.card?.plan;
    if (!plan || !data.card) return null;
    const n = plan.proposal.tasks.length;
    const mine = plan.proposal.tasks.filter((t) => t.ownerOnly).length;
    return (
      <Card title={plan.revision === 1 ? "Approve the plan?" : `Approve revision ${plan.revision} of the plan?`} status={<Badge tone="warning">Plan</Badge>}>
        <CardHelp>
          {planBy(data, plan)} · {n === 1 ? "1 task" : `${n} tasks`} · {planTarget(data, plan.proposal.workstream)}
          {mine > 0 && ` · ${mine} yours to confirm`}
        </CardHelp>
        {!data.card.approvable && <FieldMessage tone="warning">It can't be approved as it is. The plan says why.</FieldMessage>}
        <Actions>
          <PressButton variant="primary" subject="plan" onPress={seePlan}>
            Review the plan
          </PressButton>
        </Actions>
      </Card>
    );
  }
  if (need.kind === "permission") {
    const p = data.permissions.find((x) => x.id === need.permission);
    if (!p) return null;
    const { title, badge, about } = ASKS[p.kind] ?? ASKS.permission;
    return (
      <Card title={title} status={<Badge tone="warning">{badge}</Badge>}>
        <CardHelp>
          {where} · {sessionName(data, p.session)} waits for {about(p)}.
        </CardHelp>
        <CardHelp>Answer it in that session's own conversation, where you can see what it asks.</CardHelp>
        {openSession && (
          <Actions>
            <PressButton size="sm" subject={p.session} onPress={() => openSession(p.session)}>
              Open its conversation
            </PressButton>
          </Actions>
        )}
      </Card>
    );
  }
  if (need.kind === "session") {
    const w = (data.wakes ?? []).find((x) => x.id === need.wake);
    if (!w) return null;
    const { title, badge, says } = heldFor(data, w);
    const task = w.causes.find((c) => data.tasks.some((t) => t.id === c.task))?.task;
    return (
      <Card title={title} status={<Badge tone="warning">{badge}</Badge>}>
        <CardHelp>
          {where} · {says}
        </CardHelp>
        <Actions>
          {openSession && (
            <PressButton size="sm" variant="primary" subject={w.recipient} onPress={() => openSession(w.recipient)}>
              Open its conversation
            </PressButton>
          )}
          {w.recipient === data.leader?.session ? (
            <PressButton size="sm" subject="choose-leader" onPress={seeLeader}>
              Choose another leader
            </PressButton>
          ) : (
            task && (
              <PressButton size="sm" subject={task} onPress={() => seeTask(task)}>
                View task and rubric
              </PressButton>
            )
          )}
        </Actions>
      </Card>
    );
  }
  if (need.kind === "loop") {
    const loop = data.loops.find((l) => l.id === need.loop);
    if (!loop) return null;
    return (
      <Card title="Sessions wait on each other" status={<Badge tone="warning">Loop</Badge>}>
        <CardHelp>{where} · None of them can go on until you settle one of these.</CardHelp>
        <ul className="team-reasons">
          {loopLines(data, loop).map((l, i) => {
            const session = loop.steps[i]?.session;
            return (
              <li key={l}>
                {l}
                {session && openSession && (
                  <PressButton
                    size="sm"
                    variant="quiet"
                    subject={session}
                    aria-label={`Open its conversation: ${sessionName(data, session)}`}
                    onPress={() => openSession(session)}
                  >
                    Open its conversation
                  </PressButton>
                )}
              </li>
            );
          })}
        </ul>
        <CardHelp>
          This is what the sessions reported. Agent Connector changes nothing because of it. Tell one of them in its own conversation how to go on without the
          others.
        </CardHelp>
      </Card>
    );
  }
  if (need.kind === "wake") {
    const earlier = data.earlierWakes.find((x) => x.id === need.wake);
    const w = earlier ?? (data.wakes ?? []).find((x) => x.id === need.wake);
    if (!w) return null;
    return (
      <Card title="A wake-up may not have arrived" status={<Badge tone="warning">Uncertain</Badge>}>
        <CardHelp>
          {earlier ? (earlier.of ? fromRun(earlier.of) : "Another run") : where} · To {sessionName(data, w.recipient)}, {wakeFor(w)}
          {w.sentAt ? `, sent at ${clock(w.sentAt)}` : ""}.
        </CardHelp>
        <CardHelp>
          {earlier
            ? "It was for another run. Until that session reads its tasks, or you dismiss this one, later wake-ups to it wait."
            : "Its session may be working on it. Until that session reads its tasks, or you dismiss this one, later wake-ups to it wait. Dismissing it sends a new one for whatever still needs that session, and that counts as another turn."}
        </CardHelp>
        <Actions>
          <PressButton
            size="sm"
            variant="primary"
            {...control(need.id)}
            {...pressSends(shared, need.id, { to: "wakes", change: { action: "dismiss", wake: w.id } }, earlier ? "earlier" : "now")}
          >
            {earlier ? "Dismiss it" : "Dismiss, and wake it again if needed"}
          </PressButton>
          {openSession && (
            <PressButton size="sm" subject={w.recipient} onPress={() => openSession(w.recipient)}>
              Open its conversation
            </PressButton>
          )}
        </Actions>
        {outcome(need.id)}
      </Card>
    );
  }
  const task = data.tasks.find((t) => t.id === need.task);
  if (!task) return null;
  const view = (
    <PressButton size="sm" subject={task.id} onPress={() => seeTask(task.id)}>
      View task and rubric
    </PressButton>
  );
  const plan = inPlan(task.id) && (
    <PressButton size="sm" subject={task.id} onPress={() => openTask(task.id)}>
      Open in Plan
    </PressButton>
  );
  const settling = task.settling && <FieldMessage tone="info">{SETTLING}</FieldMessage>;
  /** What settles this card's reason, of what the owner can do with the task now. The rest is in the task's own row. */
  const acts = (...settles: string[]) => taskActs(data, task).filter((a) => settles.includes(a.act));
  const talk = (session: string | null, lead?: true) =>
    session &&
    openSession && (
      <PressButton size="sm" variant={lead ? "primary" : "secondary"} subject={session} onPress={() => openSession(session)}>
        {session === task.reviewer && session !== task.holder ? "Open its reviewer's conversation" : "Open its worker's conversation"}
      </PressButton>
    );
  if (need.kind === "blocker")
    return (
      <Card title={task.title} status={<Badge tone="warning">Blocked</Badge>}>
        <CardHelp>
          {where} · {task.holder ? `${sessionName(data, task.holder)} is blocked. ${blockedAs(data, task)}` : "Its worker is blocked."}
        </CardHelp>
        {task.blocker && task.holder && <Said by={sessionName(data, task.holder)}>{task.blocker}</Said>}
        {settling}
        {/* Ending its claim is offered once nobody else will act: before that, its leader is asked. */}
        <TaskActs {...shared} first={talk(task.holder, true)} acts={blockedForOwner(data, task) ? acts("end-claim") : []} at={need.id}>
          {view}
          {plan}
        </TaskActs>
      </Card>
    );
  if (need.kind === "aside") {
    const said = asideAs(data, task);
    return (
      <Card title={task.title} status={<Badge tone="warning">{said?.label ?? "Set aside"}</Badge>}>
        <CardHelp>
          {where} · {said?.says}
        </CardHelp>
        {settling}
        <TaskActs
          {...shared}
          first={
            inPlan(task.id) && (
              <PressButton size="sm" variant="primary" subject={task.id} onPress={() => openTask(task.id)}>
                Open in Plan
              </PressButton>
            )
          }
          acts={acts("stop-run")}
          at={need.id}
        >
          {view}
        </TaskActs>
      </Card>
    );
  }
  const found = ["changed", "disagreement", "late", "confirm"].includes(need.kind) ? foundOn(data, task) : [];
  if (need.kind === "changed")
    return (
      <Card title={task.title} status={<Badge tone="warning">Changed after approval</Badge>}>
        <CardHelp>
          {where} · {changedText(data, task)}
        </CardHelp>
        {/* Done with no confirmation of its work, so nothing else here asks the owner about what was found: this approval may end the run. */}
        {task.column === "done" && workOf(data, task)?.proposal?.state !== "confirmed" && found.length > 0 && (
          <ul className="team-reasons">
            <Found lines={found} />
          </ul>
        )}
        {adriftAs(data, task) && <CardHelp>{adriftAs(data, task)}</CardHelp>}
        {settling}
        {/* An approval before the task is delegated again is over with the next revision, so it isn't offered first. */}
        <TaskActs {...shared} lead acts={heldAdrift(data, task) ? acts("end-claim") : acts("delegate-task", "approve-task")} at={need.id}>
          {view}
        </TaskActs>
      </Card>
    );
  if (need.kind === "asks")
    return (
      <Card title={task.title} status={<Badge tone="warning">Asks you</Badge>}>
        <CardHelp>
          {where} · {task.asks === 1 ? "A claim or an offer" : `${task.asks} claims or offers`} on it {task.asks === 1 ? "waits" : "wait"} for your answer in
          Plan.
        </CardHelp>
        <Actions>{plan || view}</Actions>
      </Card>
    );
  const stopped = need.kind === "stopped" ? stoppedAs(data, task) : null;
  // Where a session stopped, asking it comes before what the owner can do instead.
  const ask = talk(stopped?.talk ?? null, true);
  const held = need.kind === "confirm" ? confirmWaits(data, task) : null;
  // Said where what the leader would hear of is: work the owner confirms is theirs whoever knows of it.
  const notTold = need.kind === "confirm" ? null : leaderUntold(data, task);
  const said = {
    disagreement: {
      badge: "Disagreement",
      text: needsOwner("disagreement"),
      reasons: [],
      settles: ["clear-mark:disagreement"],
      more: talk(task.holder),
    },
    unassignable: { badge: "Not offered", text: needsOwner("unassignable"), reasons: [], settles: ["offer-again"], more: null },
    stopped: { badge: "Stopped", text: stopped?.says ?? "", reasons: [], settles: stopped?.settles ?? [], more: null },
    late: { badge: "Changed late", text: needsOwner("late-change"), reasons: [], settles: ["clear-mark:late-change"], more: null },
    confirm: {
      badge: "Yours to confirm",
      text: task.proposal?.verdict === "approved" ? "A reviewer approved it." : "Its work is proposed as done.",
      reasons: [...whyYours(data, task), ...advised(data, task)],
      settles: ["give-role", "confirm", ...["plan", "owner", "sensitive-change", "unassessed"].map((r) => `clear-mark:${r}`), "decline"],
      more: null,
    },
  }[need.kind];
  return (
    <Card title={task.title} status={<Badge tone="warning">{said.badge}</Badge>}>
      <CardHelp>
        {where} · {said.text}
      </CardHelp>
      {said.reasons.length + found.length > 0 && (
        <ul className="team-reasons">
          {said.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
          <Found lines={found} />
        </ul>
      )}
      {said.settles.includes("confirm") && <ProposalChecks data={data} task={task} />}
      {held && <FieldMessage tone="info">{held}</FieldMessage>}
      {notTold && <FieldMessage tone="info">{notTold}</FieldMessage>}
      {settling}
      <TaskActs {...shared} lead={!ask} first={ask} acts={acts(...said.settles)} at={need.id}>
        {said.more}
        {view}
        {plan}
      </TaskActs>
    </Card>
  );
}

// ---- the run ----

export function RunStatus({
  openMessaging,
  start,
  ...shared
}: Shared & {
  openMessaging: () => void;
  /** Opens the form that starts a run somewhere else. Without it the form is drawn here. */
  start?: () => void;
}) {
  const { data, control, outcome } = shared;
  const run = data.run;
  const live = runOpen(data);
  const { turns, more } = troubledTurns(data);
  const wakes = wakeRows(data);
  const absent = absentParts(data);
  const change = (of: Extract<TeamAction, { to: "runs" }>["change"]): TeamAction => ({ to: "runs", change: of });
  return (
    <section className="team-run" aria-label="Run status">
      <h2>Run status</h2>
      <AgentTurns {...shared} />
      {run && !live && <p className="team-meta">{turnsCounted(data)}</p>}
      {run && live && (
        <>
          <Actions>
            <PressButton
              {...control("run")}
              {...pressSends(shared, "run", change({ action: run.state === "paused" ? "resume" : "pause", run: run.id }))}
              variant={run.state === "paused" ? "primary" : "secondary"}
            >
              {run.state === "paused" ? "Resume this run" : "Pause this run"}
            </PressButton>
            <Confirm
              label="Stop run"
              danger
              question={STOP_QUESTION}
              disabled={control("run:stop").disabled}
              {...confirmSends(shared, "run:stop", change({ action: "stop", run: run.id }))}
            />
          </Actions>
          {outcome("run")}
          {outcome("run:stop")}
        </>
      )}
      {!live &&
        (start ? (
          <Actions>
            <PressButton variant="primary" subject="start" onPress={start}>
              {run ? "Start another run…" : "Start a run…"}
            </PressButton>
          </Actions>
        ) : (
          <StartRun {...shared} openMessaging={openMessaging} />
        ))}
      {wakes.length > 0 && (
        <Disclosure summary="Wake-ups" meta={String(wakes.length)} open={wakes.some((w) => w.tone === "warning")}>
          <StatusList wrap>
            {wakes.map((w) => (
              <StatusItem key={w.id} tone={w.tone} label={w.label} value={w.value} note={w.note} />
            ))}
          </StatusList>
        </Disclosure>
      )}
      {turns.length > 0 && (
        <Disclosure summary="Turns that didn't finish" meta={String(turns.length + more)} open>
          <StatusList wrap>
            {turns.map((t) => (
              <StatusItem
                key={t.id}
                tone={t.ended === "unknown" ? "neutral" : "warning"}
                label={sessionName(data, t.session)}
                value={turnEnding(t.ended)}
                note={`Started at ${clock(t.startedAt)}${t.branch ? ` on ${t.branch}` : ""}${t.commit ? ` at ${t.commit}` : ""}.`}
              />
            ))}
          </StatusList>
          {more > 0 && <p className="team-meta">{more === 1 ? "1 earlier one isn't listed." : `${more} earlier ones aren't listed.`}</p>}
        </Disclosure>
      )}
      {absent.length > 0 && (
        <Disclosure summary="Not in this version yet">
          <ul className="team-reasons">
            {absent.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
        </Disclosure>
      )}
    </section>
  );
}

const goalKey = (project: string) => `goal:${project}`;
const goalFromKey = (project: string) => `goal-from:${project}`;
/** Goals the owner typed that others took the place of. Each stays until they put it back or discard it. */
const goalKeptKey = (project: string) => `goal-kept:${project}`;
const keptGoals = (project: string) => (unsaved.get(goalKeptKey(project)) as string[] | undefined) ?? [];
const KEPT_SHOWN = 120;

export function StartRun({
  data,
  send,
  control,
  outcome,
  openMessaging,
  sent = [],
  done,
}: Shared & {
  openMessaging: () => void;
  /** What the owner sent from the room: a goal that the leader was already asked for is said to be one. */
  sent?: readonly SentMessage[];
  /** Told once the run started, with its goal and where that was taken from, so a dialog around the form can close. */
  done?: (goal: string, from: GoalFrom | undefined) => void;
}) {
  const off = messagingOff(data);
  const { leaders, why, without } = startLeaders(data);
  // Everything the owner entered here is the window's, and none of it this form's: the goal, the limit and the leader
  // are still there when the dialog around the form was closed, by them or to open something else, and opened again.
  const key = scopeKey(data);
  const [goal = "", setGoal, savedGoal] = useUnsaved<string>(goalKey(key));
  const [from, setFrom] = useUnsaved<GoalFrom>(goalFromKey(key));
  const [kept = [], setKept] = useUnsaved<string[]>(goalKeptKey(key));
  const keepOnly = (goals: string[]) => setKept(goals.length ? goals : undefined);
  const asked = alreadyAsked(goal, from, sent);
  const over = goal.trim().length - TEAM_LIMITS.goalChars;
  const [limit = String(TEAM_DEFAULTS.turnLimit), setLimit] = useUnsaved<string>(`start-limit:${key}`);
  const keys = [...new Set(leaders.map(leaderKey))];
  const pick = usePick(key, "", keys, `start-leader:${key}`);
  // The first one shown is a choice as well: it isn't swapped for another behind the owner's back.
  if (!pick.value && !pick.dropped && keys.length) pick.choose(keys[0]);
  const leader = leaders.find((l) => leaderKey(l) === pick.value);
  const { busy } = control("start");
  const wanted = Number(limit);
  const valid = Number.isInteger(wanted) && wanted >= 1 && wanted <= LIMIT_MAX;
  const closed = leader && sessionOf(data, leader.session)?.open !== true;
  // What the run may do without asking, given with the goal as one decision (docs/team-autonomy.md). Off unless the
  // owner turns it on here. The engine takes it from the desktop app alone, and says so where it refuses.
  // It is allowed for one goal and one leader: another goal put in this one's place, or another leader, starts with
  // nothing allowed until the owner ticks it again (allowedForStands).
  const [allowedFor, setAllowedFor] = useUnsaved<AllowedFor>(`start-unattended:${key}`);
  const unattended = allowedForStands(allowedFor, goal, pick.value);
  // What no longer stands is forgotten as soon as the form has another goal or leader, not only left unused: going
  // back to the first leader, or writing the first goal again, starts with nothing allowed (allowedKept).
  const allowedNow = allowedKept(allowedFor, goal, pick.value);
  useEffect(() => {
    if (allowedNow?.goal !== allowedFor?.goal || allowedNow?.leader !== allowedFor?.leader) setAllowedFor(allowedNow);
  }, [allowedNow, allowedFor, setAllowedFor]);
  const [hours = String(AUTONOMY_FORM.hours.default), setHours] = useUnsaved<string>(`start-hours:${key}`);
  const [reviewers = "prefer-cross-provider", setReviewers] = useUnsaved<ReviewerRule>(`start-reviewers:${key}`);
  const allowed = unattended ? writeOf({ ...NOTHING_ALLOWED, hours, reviewers }, { id: "" }, 0) : null;
  const start: TeamAction | null = leader
    ? {
        to: "runs",
        change: {
          action: "start",
          project: data.project,
          goal: goal.trim(),
          leader: leader.designation,
          turnLimit: wanted,
          ...(data.target?.scope && { scope: data.target.scope, epoch: data.target.epoch }),
          ...(allowed && "body" in allowed && { autonomy: firstPolicy(allowed.body) }),
        },
      }
    : null;
  return (
    <div className="ui-stack">
      <TextArea
        // In a dialog the title says what this starts, so the field is named for what it holds.
        label={done ? "Goal" : data.run ? "Start another run" : "Start a run"}
        help="The goal, in your words. The leader reads it."
        rows={3}
        disabled={busy}
        maxLength={TEAM_LIMITS.goalChars}
        value={goal}
        // A message can be longer than a goal: none of it is cut without the owner.
        error={over > 0 ? `This is ${over} characters over what a goal can have. Shorten it to start the run.` : undefined}
        onChange={(e) => {
          // The owner's own edit of the goal keeps what they allowed for it. A goal put in its place doesn't, and
          // neither does what is written after the goal was emptied.
          if (unattended) setAllowedFor(allowedForGoal(e.target.value, pick.value));
          setGoal(e.target.value);
        }}
      />
      {asked && (
        <FieldMessage tone="warning">
          {asked.same ? "You already sent this" : "This goal was taken from your message"} to {sessionName(data, asked.message.session)} at{" "}
          {clock(asked.message.at)}. It may be working on that, and a run with the same request can do the work twice. Wait for its answer, or make the goal
          what is still to do.
        </FieldMessage>
      )}
      {keptBeside(goal, kept).map((k) => (
        <div className="team-kept-goal" key={k}>
          {k.length <= KEPT_SHOWN ? (
            <FieldMessage tone="info">Your earlier goal is kept: “{k}”</FieldMessage>
          ) : (
            // Two long ones can begin alike: the whole of it can be read before it is put back or discarded.
            <Disclosure summary={`Your earlier goal is kept: “${k.slice(0, KEPT_SHOWN - 1)}…”`}>
              <p className="team-kept-goal-text">{k}</p>
            </Disclosure>
          )}
          <PressButton
            size="sm"
            variant="quiet"
            disabled={busy}
            subject={pressOn(data, ["goal-back", k, goal])}
            onPress={() => {
              keepOnly(keptAfter(k, goal, from, kept));
              setGoal(k);
              setFrom(undefined);
            }}
          >
            Put it back
          </PressButton>
          <PressButton
            size="sm"
            variant="quiet"
            disabled={busy}
            subject={pressOn(data, ["goal-drop", k])}
            onPress={() => keepOnly(kept.filter((x) => x !== k))}
          >
            Discard it
          </PressButton>
        </div>
      ))}
      {leaders.length > 0 && (
        <PickSelect label="Leader" pick={pick} options={keys} name={(k) => leaderLabel(data, leaders.find((l) => leaderKey(l) === k)!)} disabled={busy} />
      )}
      {off && (
        <Notice
          tone="warning"
          live={false}
          actions={
            <PressButton size="sm" subject="messaging" onPress={openMessaging}>
              Open Messaging settings
            </PressButton>
          }
        >
          {off}
        </Notice>
      )}
      <Disclosure summary="Without asking" meta={unattended ? `On, for ${hours} hours` : "Off"}>
        <Checkbox
          label="Let this run go on without asking"
          help="For a set time, within what you choose here, for this goal and this leader. You can change or withdraw it while the run goes on, in the desktop app. The turn limit below is the most the whole run may use, and it never allows spending."
          checked={unattended}
          disabled={busy || !goal.trim()}
          onChange={(e) => setAllowedFor(e.target.checked ? allowedForGoal(goal, pick.value) : undefined)}
        />
        {!goal.trim() && <FieldMessage tone="info">Write the goal first. This is allowed for one goal.</FieldMessage>}
        {allowedFor && !unattended && !!goal.trim() && (
          <FieldMessage tone="warning">You allowed this for another goal or leader. Tick it again to allow it for this one.</FieldMessage>
        )}
        {unattended && (
          <>
            <NumberField
              label="For"
              unit="hours"
              min={AUTONOMY_FORM.hours.min}
              max={AUTONOMY_FORM.hours.max}
              value={hours}
              disabled={busy}
              onChange={(e) => setHours(e.target.value)}
            />
            <Select label="Reviewers appointed without asking" value={reviewers} disabled={busy} onChange={(e) => setReviewers(e.target.value as ReviewerRule)}>
              {Object.entries(REVIEWER_RULE).map(([rule, words]) => (
                <option key={rule} value={rule}>
                  {words}
                </option>
              ))}
            </Select>
            {allowed && "error" in allowed && <FieldMessage tone="warning">{allowed.error}</FieldMessage>}
          </>
        )}
      </Disclosure>
      <div className="ui-form-row">
        <NumberField label="Turn limit" unit="turns" min={1} max={LIMIT_MAX} value={limit} disabled={busy} onChange={(e) => setLimit(e.target.value)} />
        <PressButton
          variant="primary"
          {...control("start")}
          disabled={control("start").disabled || !goal.trim() || over > 0 || !valid || !leader || why !== null || (allowed !== null && "error" in allowed)}
          // Also the run that is shown though it has ended: one started and ended meanwhile is another state to start from.
          subject={pressOn(data, start, data.run?.id ?? null)}
          onPress={async () => {
            if (start && (await send("start", start))) {
              // The run has what was entered: the next one starts from an empty form. Goals that are kept still are.
              savedGoal(goal);
              setLimit(undefined);
              pick.forget();
              // What was allowed was for that run: the next one starts with nothing allowed.
              setAllowedFor(undefined);
              setHours(undefined);
              setReviewers(undefined);
              setFrom(undefined);
              keepOnly(keptBeside(goal, keptGoals(key)));
              done?.(goal.trim(), from);
            }
          }}
        >
          Start run
        </PressButton>
      </div>
      {why && <FieldMessage tone="info">{why}</FieldMessage>}
      {without && <FieldMessage tone="info">{without}</FieldMessage>}
      {!why && closed && (
        <FieldMessage tone="info">This leader's session isn't open. Agent Connector doesn't open it: the run waits until you do.</FieldMessage>
      )}
      {startBilling(data, leader).map((b) => (
        <FieldMessage key={b.text} tone={b.tone}>
          {b.text}
        </FieldMessage>
      ))}
      {outcome("start")}
    </div>
  );
}
