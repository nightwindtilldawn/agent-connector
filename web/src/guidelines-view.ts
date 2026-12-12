// What the guidelines editor shows for its state (BoardGuidelines.tsx), kept apart from the component so it can be
// tested. The engine decides every save; this only says what the page offers.
import { GUIDELINES_MAX_CHARS, type GuidelinesVersionView } from "../../src/api-types.ts";

/** The owner's unsaved text, with the version it was started from (0 when the project had none). */
export interface GuidelinesDraft {
  text: string;
  base: number;
}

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
  canSave: boolean;
  /** The version a save names: the one the draft was started from. */
  expectedVersion: number;
}

export function guidelinesEditor(current: GuidelinesVersionView | null, draft: GuidelinesDraft | null): GuidelinesEditor {
  const saved = current?.text ?? "";
  const version = current?.version ?? 0;
  const text = draft?.text ?? saved;
  const over = Math.max(0, text.length - GUIDELINES_MAX_CHARS);
  const changed = draft !== null && draft.text !== saved;
  const stale = draft !== null && draft.base !== version;
  return { text, count: text.length, over, changed, stale, canSave: changed && !stale && over === 0, expectedVersion: draft?.base ?? version };
}

/** When a version was handed to agents. It says served, never read: nothing records what an agent did with it. */
export function servedLine(v: GuidelinesVersionView, ago: (at: number) => string): string {
  if (v.firstServedAt === null || v.lastServedAt === null) return "Not served to an agent yet.";
  return `Last served to an agent ${ago(v.lastServedAt)}; first served ${ago(v.firstServedAt)}.`;
}
