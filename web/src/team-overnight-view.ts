// What the Team page says of the readiness check for leaving a run unattended (docs/team-overnight.md): the engine's
// lines, put as status lines, with what stops the run first. Nothing of the browser is in here. It reads the
// engine's answer and decides nothing: every sentence is the engine's, and so is the order.
import type { OvernightLine, OvernightPart, OvernightReadiness } from "../../src/api-types.ts";
import type { TeamPageData } from "./team-contract.ts";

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
 * What the panel holds: the last answer it read, whether it is reading, what the last read was refused with, and
 * whether a read failed since that answer (`stale`). An answer that is kept over a failed read is an earlier reading,
 * and is never shown as the state of now.
 */
export interface OvernightPanel {
  check: OvernightReadiness | undefined;
  reading: boolean;
  error: string;
  stale: boolean;
}
export const OVERNIGHT_UNREAD: OvernightPanel = { check: undefined, reading: false, error: "", stale: false };

/**
 * The panel after one thing happened to its read. `asked`: a read began, and an earlier failure is said until this one
 * is answered, so what tries again stays where it was pressed. `answered`: the engine's answer came, and is
 * the reading of now. `failed`: no answer came: what was read before is kept and is stale from here on, until an
 * answer comes. `dropped`: an answer came that isn't this run's, and nothing of it is taken.
 */
export function overnightRead(
  panel: OvernightPanel,
  event: { type: "asked" } | { type: "answered"; check: OvernightReadiness } | { type: "failed"; message: string } | { type: "dropped" },
): OvernightPanel {
  if (event.type === "asked") return { ...panel, reading: true };
  if (event.type === "answered") return { check: event.check, reading: false, error: "", stale: false };
  if (event.type === "failed") return { ...panel, reading: false, error: event.message, stale: panel.check !== undefined };
  return { ...panel, reading: false };
}

/**
 * What the page knows of a run that the check goes by: one text, which changes when any of it does, so the check is
 * read again then. Turns taken are left out, except that the limit was reached: with them it would be read at every turn.
 */
export const overnightTold = (data: TeamPageData): string =>
  JSON.stringify([
    data.run && [data.run.state, data.run.turnLimit, data.run.turnsUsed >= data.run.turnLimit],
    [data.pausedAll, data.messaging, data.leader?.designation, data.leader?.lacks, data.needsPlan, data.plans.map((p) => [p.revision, p.state])],
    data.run?.autonomy && [data.run.autonomy.why, data.run.autonomy.revision],
    data.sessions.map((s) => [s.session, s.open]),
    data.tasks.map((t) => [t.id, t.column, t.reviewer, t.holder]),
    Object.values(data.taskStates ?? {}).map((w) => [w.task, w.waits, w.listed?.reason, w.background?.until]),
    (data.wakes ?? []).map((w) => [w.id, w.state, w.hold]),
    data.permissions.map((p) => p.id),
    data.coordination?.escalations.map((e) => [e.id, e.state]),
  ]);

/** Why a read failed, in words: a request that got no answer at all fails with the browser's own, which say nothing here. */
export const overnightFailure = (error: unknown): string =>
  error instanceof TypeError ? "Agent Connector didn't answer." : error instanceof Error && error.message ? error.message : "The check couldn't be read.";

/**
 * What the panel says of its own reading: the words beside its title (`meta`, in view while it is closed), the state
 * beside "Check again" (`badge`), and a sentence over the lines where they are an earlier reading (`kept`). It stands
 * in the one notice of a failed read, beside what tries again, so both are in view while the section is closed.
 *
 * After a read that failed, nothing is said of now: the title says that the check couldn't be read, and what is kept
 * is said as what was read at its time, without the colour of a state, so an earlier "nothing stops it" never reads
 * as the answer of this moment.
 */
export function overnightShown(
  panel: Pick<OvernightPanel, "check" | "reading" | "stale">,
  time: (at: number) => string,
): { meta: string; badge: { tone: OvernightTone; text: string } | null; at: string | null; kept: string | null } {
  const { check } = panel;
  if (!check) return { meta: panel.reading ? "Checking" : "Not checked", badge: null, at: null, kept: null };
  const verdict = overnightVerdict(check);
  const at = time(check.at);
  // A state without its time would be read as of now. While the section is closed its badge isn't in view, and the
  // title has no room for both: then `at` stands under the title.
  if (!panel.stale) return { meta: verdict.text, badge: { tone: verdict.tone, text: `${verdict.text} at ${at}` }, at: `Read at ${at}.`, kept: null };
  return {
    meta: panel.reading ? "Checking" : "Couldn't be read",
    badge: { tone: "neutral", text: `Read at ${at}: ${verdict.text}` },
    at: null,
    kept: `What is listed here was read at ${at} and may no longer be so.`,
  };
}

/**
 * What is so, then what the owner can do, as two sentences. Where the engine says a cause in the morning report's
 * words (a task that waits is one line of its list) the first ends without a full stop: it is given one here, so the
 * two don't run together. Nothing else of either is changed.
 */
export const overnightNote = (says: string, can: string) => (can ? `${/[.!?]$/.test(says) ? says : `${says}.`} ${can}` : says);

function row(line: OvernightLine, index: number, name: (session: string) => string, time: (at: number) => string, stale: boolean): OvernightRow {
  const about = [
    PART[line.part],
    ...(line.keys?.length ? [line.keys.join(", ")] : []),
    // A session is named by the page's own name for it. The engine's sentences name none.
    ...(line.session ? [name(line.session)] : []),
  ];
  const value =
    line.when === "now"
      ? stale
        ? "When read"
        : "Now"
      : line.when === "at" && line.at !== undefined
        ? `At ${time(line.at)}`
        : line.when === "if"
          ? "If it happens"
          : line.when === "unknown"
            ? "Not known"
            : "Fine";
  return { key: `${index}:${line.id}`, tone: stale ? "neutral" : TONE[line.when], label: about.join(" · "), value, note: overnightNote(line.says, line.can) };
}

/**
 * The lines in three groups, each in the engine's order. `critical` is always shown: what stops the run now, what
 * comes at a known time, and what couldn't be determined. `later` would stop it only if something happens. `fine`
 * was looked at and stops nothing. In an earlier reading kept over a failed one (`stale`) no line says "Now" or has
 * the colour of a state.
 */
export function overnightRows(
  check: OvernightReadiness,
  name: (session: string) => string,
  time: (at: number) => string,
  stale = false,
): { critical: OvernightRow[]; later: OvernightRow[]; fine: OvernightRow[] } {
  const rows = check.lines.map((line, i) => ({ line, row: row(line, i, name, time, stale) }));
  const of = (...when: OvernightLine["when"][]) => rows.filter((r) => when.includes(r.line.when)).map((r) => r.row);
  return { critical: of("now", "at", "unknown"), later: of("if"), fine: of("holds") };
}
