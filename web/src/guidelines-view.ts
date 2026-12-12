// The guidelines editor's state (BoardGuidelines.tsx), kept apart from the component so every step of it is tested:
// what the owner typed, the save on its way, and what a saved or refused save leaves behind. The engine decides
// every save; this only says what the page holds and offers.
//
// The rule the steps keep: nothing the owner typed is dropped except by the owner. While a save is on its way the
// text can't be changed, so the answer is always about the text on the page. A refused save leaves the text as it is.
import { GUIDELINES_MAX_CHARS, type GuidelinesProjectSummary, type GuidelinesVersionView } from "../../src/api-types.ts";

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

/** When a version was handed to agents. It says served, never read: nothing records what an agent did with it. */
export function servedLine(v: Pick<GuidelinesVersionView, "firstServedAt" | "lastServedAt">, ago: (at: number) => string): string {
  if (v.firstServedAt === null || v.lastServedAt === null) return "Not served to an agent yet.";
  return `Last served to an agent ${ago(v.lastServedAt)}; first served ${ago(v.firstServedAt)}.`;
}

/**
 * The projects the board shows a guidelines editor for: those on the board, and those that have guidelines saved,
 * which stay reachable when their last task has moved away. Each once, in order.
 */
export function guidelineProjects(onBoard: readonly string[], saved: readonly GuidelinesProjectSummary[]): string[] {
  return [...new Set([...onBoard, ...saved.map((s) => s.project)])].sort();
}
