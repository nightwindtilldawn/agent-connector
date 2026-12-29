// What the Team page says of the readiness check for leaving a run unattended (docs/team-overnight.md): the engine's
// lines, put as status lines, with what stops the run first. Nothing of the browser is in here. It reads the
// engine's answer and decides nothing: every sentence is the engine's, and so is the order.
import type { OvernightLine, OvernightPart, OvernightReadiness } from "../../src/api-types.ts";

export type OvernightTone = "danger" | "warning" | "info" | "neutral" | "success";
export interface OvernightRow {
  /** Unique among the rows of one answer. */
  key: string;
  tone: OvernightTone;
  /** What it is about: the part of the run, with its tasks or its session. */
  label: string;
  /** When, in a few words. */
  value: string;
  /** What is so, and what the owner can do. */
  note: string;
}

const PART: Record<OvernightPart, string> = {
  run: "Run",
  policy: "Policy",
  turns: "Turns",
  leading: "Leader",
  tasks: "Tasks",
  reviews: "Reviews",
  workers: "Workers",
  waits: "Waits",
  sessions: "Session",
  coordination: "Coordinator",
};
const TONE: Record<OvernightLine["when"], OvernightTone> = { now: "danger", at: "info", if: "warning", unknown: "warning", holds: "neutral" };

/** The state in a word or two, for the panel's title and its badge. Colour is never the only cue. */
export function overnightVerdict(check: OvernightReadiness): { tone: OvernightTone; text: string } {
  if (check.goesOn === "no") return { tone: "danger", text: "Stops now" };
  if (check.goesOn === "unknown") return { tone: "warning", text: "Not all known" };
  return { tone: "success", text: "Nothing stops it now" };
}

/**
 * What is so, then what the owner can do, as two sentences. Where the engine says a cause in the morning report's
 * words (a task that waits is one line of its list) the first ends without a full stop: it is given one here, so the
 * two don't run together. Nothing else of either is changed.
 */
export const overnightNote = (says: string, can: string) => (can ? `${/[.!?]$/.test(says) ? says : `${says}.`} ${can}` : says);

function row(line: OvernightLine, index: number, name: (session: string) => string, time: (at: number) => string): OvernightRow {
  const about = [
    PART[line.part],
    ...(line.keys?.length ? [line.keys.join(", ")] : []),
    // A session is named by the page's own name for it. The engine's sentences name none.
    ...(line.session ? [name(line.session)] : []),
  ];
  const value =
    line.when === "now"
      ? "Now"
      : line.when === "at" && line.at !== undefined
        ? `At ${time(line.at)}`
        : line.when === "if"
          ? "If it happens"
          : line.when === "unknown"
            ? "Not known"
            : "Fine";
  return { key: `${index}:${line.id}`, tone: TONE[line.when], label: about.join(" · "), value, note: overnightNote(line.says, line.can) };
}

/**
 * The lines in three groups, each in the engine's order. `critical` is always shown: what stops the run now, what
 * comes at a known time, and what couldn't be determined. `later` would stop it only if something happens. `fine`
 * was looked at and stops nothing.
 */
export function overnightRows(
  check: OvernightReadiness,
  name: (session: string) => string,
  time: (at: number) => string,
): { critical: OvernightRow[]; later: OvernightRow[]; fine: OvernightRow[] } {
  const rows = check.lines.map((line, i) => ({ line, row: row(line, i, name, time) }));
  const of = (...when: OvernightLine["when"][]) => rows.filter((r) => when.includes(r.line.when)).map((r) => r.row);
  return { critical: of("now", "at", "unknown"), later: of("if"), fine: of("holds") };
}
