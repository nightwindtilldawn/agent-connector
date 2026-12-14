// The guidelines editor's state (BoardGuidelines.tsx), kept apart from the component so every step of it is tested:
// what the owner typed, the save on its way, and what a saved or refused save leaves behind. The engine decides
// every save; this only says what the page holds and offers.
//
// The rule the steps keep: nothing the owner typed is dropped except by the owner. While a save is on its way the
// text can't be changed, so the answer is always about the text on the page. A refused save leaves the text as it is.
import {
  GUIDELINES_MAX_CHARS,
  GUIDELINES_SCHEMA,
  type GuidelinesList,
  type GuidelinesProjectSummary,
  type GuidelinesVersionView,
} from "../../src/api-types.ts";

/** The owner's unsaved text, with the version it was started from (0 when the project had none). */
export interface GuidelinesDraft {
  text: string;
  base: number;
}

export interface EditorState {
  /** What the owner typed and hasn't saved; null when the page shows the saved text. */
  draft: GuidelinesDraft | null;
  /** The save on its way: the text and expected version it sent. Null when none is. */
  saving: GuidelinesDraft | null;
  /** Why the last save wasn't made, in the engine's words. Cleared by the next save or by discarding. */
  refused: string | null;
}

export const EDITOR_IDLE: EditorState = { draft: null, saving: null, refused: null };

export type EditorEvent =
  /** The owner changed the text. */
  | { type: "typed"; text: string }
  /** The owner pressed Save. */
  | { type: "save" }
  /** The engine saved the text sent, as this version. */
  | { type: "saved"; version: number }
  /** The engine refused the save, or it never arrived. */
  | { type: "refused"; message: string }
  /** The owner gave up the unsaved text, to see the saved one. */
  | { type: "discard" };

export interface GuidelinesEditor {
  /** The text in the editor: the draft, or the saved text when nothing is being edited. */
  text: string;
  count: number;
  /** How many characters over the limit the text is. */
  over: number;
  /** The draft differs from the saved text. */
  changed: boolean;
  /** Another version was saved since the draft was started: the engine would refuse this draft. */
  stale: boolean;
  /** A save is on its way: the text can't be changed until it is answered. */
  saving: boolean;
  canSave: boolean;
  /** The version a save names: the one the draft was started from. */
  expectedVersion: number;
}

/** What the page shows and offers, for the saved version it knows and the editor's state. */
export function guidelinesEditor(current: GuidelinesVersionView | null, state: EditorState): GuidelinesEditor {
  const { draft } = state;
  const saved = current?.text ?? "";
  const version = current?.version ?? 0;
  const text = draft?.text ?? saved;
  const over = Math.max(0, text.length - GUIDELINES_MAX_CHARS);
  // Replacing a version that can't be read is a change whatever the text, the empty one included.
  const changed = draft !== null && (draft.text !== saved || current?.unreadable === true);
  const stale = draft !== null && draft.base !== version;
  const saving = state.saving !== null;
  return {
    text,
    count: text.length,
    over,
    changed,
    stale,
    saving,
    canSave: changed && !stale && over === 0 && !saving,
    expectedVersion: draft?.base ?? version,
  };
}

/**
 * The editor's next state. `current` is the saved version the page knows when the event happens.
 *
 * - typed: starts or changes the draft, which keeps the version it was started from. Ignored while a save is on its
 *   way: the page makes the text read-only then, and this holds even if a keystroke gets through.
 * - save: sends the draft, if the page offers a save. The draft stays on the page.
 * - saved: the text sent is now the saved text, so the draft is done. Were the draft to differ from what was sent,
 *   it would be kept, as an edit of the new version.
 * - refused: the draft stays exactly as it was, with the reason. A stale draft stays stale until the owner discards it.
 * - discard: drops the draft and the reason. Ignored while a save is on its way.
 */
export function editorStep(state: EditorState, event: EditorEvent, current: GuidelinesVersionView | null): EditorState {
  switch (event.type) {
    case "typed":
      if (state.saving) return state;
      return { ...state, draft: { text: event.text, base: state.draft?.base ?? current?.version ?? 0 } };
    case "save": {
      if (!state.draft || !guidelinesEditor(current, state).canSave) return state;
      return { draft: state.draft, saving: { ...state.draft }, refused: null };
    }
    case "saved": {
      if (!state.saving) return state;
      const kept = state.draft && state.draft.text !== state.saving.text ? { text: state.draft.text, base: event.version } : null;
      return { draft: kept, saving: null, refused: null };
    }
    case "refused":
      if (!state.saving) return state;
      return { draft: state.draft, saving: null, refused: event.message };
    case "discard":
      if (state.saving) return state;
      return EDITOR_IDLE;
  }
}

/**
 * When a version was handed to agents. It says served, never read: nothing records what an agent did with it. And it
 * says of the last time that it is recorded to the minute, which is how the engine keeps it (SERVED_TIMES_NOTE).
 */
export function servedLine(v: Pick<GuidelinesVersionView, "firstServedAt" | "lastServedAt">, ago: (at: number) => string): string {
  if (v.firstServedAt === null || v.lastServedAt === null) return "Not served to an agent yet.";
  return `Last served to an agent ${ago(v.lastServedAt)} (recorded to the minute); first served ${ago(v.firstServedAt)}.`;
}

/** What the page says of those times when the owner points at them. */
export const SERVED_TIMES_NOTE =
  "The last time is recorded to the minute: when an agent is served again within a minute of the recorded time, that time stays as it is.";

/**
 * Whether the board must keep a project's editor on the page whatever its lists say. It must while the editor holds a
 * draft, which only the owner ends, by saving or discarding it, and while a save is on its way. And it must for the
 * moment after a save, while the editor knows a version (`current`) newer than the one the list has shown (`listed`,
 * 0 for none): once the list shows it, the project is listed as one that has guidelines, and this lets go.
 */
export function holdsEditor(current: GuidelinesVersionView | null, state: EditorState, listed: number): boolean {
  return state.draft !== null || state.saving !== null || (current !== null && current.version > listed);
}

/**
 * What every project's editor holds, kept for the page rather than by the editor: the Workbench draws an editor only
 * while its project is open, and the owner's unsaved text must outlast a look at a task, a session or the board. A
 * save on its way is answered here too, whether or not its editor is still drawn.
 */
export class GuidelinesDrafts {
  private readonly states = new Map<string, EditorState>();
  private readonly saved = new Set<string>();
  private kept: readonly string[] = [];
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  readonly get = (project: string): EditorState => this.states.get(project) ?? EDITOR_IDLE;
  /**
   * The projects that must stay reachable whatever the lists say: those with unsaved text or a save on its way, and
   * those saved here, which a list read before the save doesn't show. The same array while they are the same.
   */
  readonly held = () => this.kept;

  step(project: string, event: EditorEvent, current: GuidelinesVersionView | null) {
    const before = this.get(project);
    const state = editorStep(before, event, current);
    if (state === before) return;
    if (event.type === "saved") this.saved.add(project);
    if (state.draft || state.saving) this.states.set(project, state);
    else this.states.delete(project);
    const kept = [...new Set([...this.states.keys(), ...this.saved])].sort();
    if (kept.join("\n") !== this.kept.join("\n")) this.kept = kept;
    for (const listener of this.listeners) listener();
  }
}

/** The projects whose editors are held, after one editor says whether it is. The same set when nothing changed. */
export function heldAfter(held: ReadonlySet<string>, project: string, holds: boolean): ReadonlySet<string> {
  if (held.has(project) === holds) return held;
  const next = new Set(held);
  if (holds) next.add(project);
  else next.delete(project);
  return next;
}

/**
 * The projects the board shows a guidelines editor for. Each once, in order:
 * - those on the board;
 * - those that have guidelines saved, which stay reachable when their last task has moved away;
 * - those whose editor is held (`held`, by holdsEditor), which stay until the owner saves or discards the draft.
 *   Without this, a first draft for a project with nothing saved would vanish with its editor when the project's
 *   last task moved.
 */
export function guidelineProjects(onBoard: readonly string[], saved: readonly GuidelinesProjectSummary[], held: Iterable<string> = []): string[] {
  return [...new Set([...onBoard, ...saved.map((s) => s.project), ...held])].sort();
}

// ---- the list, and an engine that has none ----
//
// The page is served from disk, so a rebuilt page can meet an engine that was started before guidelines existed. That
// engine answers the list's route with "not found". The page then says so once, in a plain line where the editors
// would be, and the rest of the board works as before. Any other failure is shown as the error it is.

/** What the owner reads in place of the editors when the running engine has no guidelines. */
export const GUIDELINES_UNAVAILABLE =
  "Guidelines aren't available yet: this page is newer than the running Agent Connector. Restart Agent Connector to write guidelines.";

/** What the page knows of the guidelines list: the last list it read, and what is wrong with reading it now, if anything. */
export interface GuidelinesListState {
  list: GuidelinesList | null;
  /** "unavailable": the engine has no such route. "failed": any other failure, or an answer that isn't a list. */
  problem: "unavailable" | "failed" | null;
}

/** Before the first answer. */
export const LIST_UNREAD: GuidelinesListState = { list: null, problem: null };

/** How one read of the list ended: with the engine's answer, or with what the page's reader threw. */
export type GuidelinesListRead = { answer: unknown } | { cause: unknown };

/** Whether an answer is a list this page can show: checked here, so nothing it holds can throw when drawn. */
function isList(answer: unknown): answer is GuidelinesList {
  if (!answer || typeof answer !== "object") return false;
  const { schema, projects } = answer as { schema?: unknown; projects?: unknown };
  return (
    schema === GUIDELINES_SCHEMA &&
    Array.isArray(projects) &&
    projects.every((p) => p && typeof p === "object" && typeof p.project === "string" && typeof p.version === "number")
  );
}

/**
 * The state after one read of the list. An answer that is a list replaces the last one and clears the problem. "Not
 * found" (the reader's error with status 404) means the engine has no guidelines: every such answer gives the same
 * state back, so a board that refreshes often says it once and draws nothing again. Anything else is a failure: a
 * server error, no connection, or an answer that isn't a list. A list read before a problem is kept, so the editors
 * open on the page stay, with whatever the owner typed in them.
 */
export function listAfter(state: GuidelinesListState, read: GuidelinesListRead): GuidelinesListState {
  if ("answer" in read) return isList(read.answer) ? { list: read.answer, problem: null } : { list: state.list, problem: "failed" };
  const { cause } = read;
  const status = cause && typeof cause === "object" ? (cause as { status?: unknown }).status : undefined;
  const problem = status === 404 ? "unavailable" : "failed";
  return state.problem === problem ? state : { list: state.list, problem };
}

/** What the board shows for guidelines. */
export interface GuidelinesPanel {
  /** A plain line where the editors would be: the running engine has no guidelines. Not an error. */
  unavailable: string | null;
  /** A read that failed for any other reason, shown as an error. */
  error: string | null;
  /** The projects to show an editor for. None until a list was read. */
  projects: string[];
}

export function guidelinesPanel(state: GuidelinesListState, onBoard: readonly string[], held: Iterable<string> = []): GuidelinesPanel {
  const { list, problem } = state;
  return {
    unavailable: problem === "unavailable" ? GUIDELINES_UNAVAILABLE : null,
    error:
      problem === "failed"
        ? `Couldn’t load the guidelines${list ? ", so what is shown here may be out of date" : ""}. Check the engine connection and try again.`
        : null,
    projects: list ? guidelineProjects(onBoard, list.projects, held) : [],
  };
}
