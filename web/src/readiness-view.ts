// Tool readiness as the owner reads it (src/messaging/readiness.ts): one short state per session, and the six
// answers behind it in words. Pure, so it is tested without a browser (test/readiness-view.test.ts).
import type { ReadinessLevel, ReadinessView, SessionReadiness } from "../../src/api-types.ts";

type BadgeTone = "neutral" | "info" | "success" | "warning";
type DotTone = "success" | "warning" | "off" | "neutral";

/**
 * A session's tools in a word or two. Only one state asks for attention: a relay that started whose client never
 * finished connecting. Not knowing is not a problem to fix, and neither is access the owner took away.
 */
export function readinessSummary(tools: SessionReadiness): { tone: BadgeTone; label: string } {
  if (tools.supported.state === false) return { tone: "neutral", label: "No tools" };
  if (tools.authorized.state === false) return { tone: "neutral", label: "No access" };
  if (tools.connected.state === false) return { tone: "warning", label: "Not connected" };
  if (tools.connected.state === "unknown") return { tone: "neutral", label: "Unknown" };
  if (tools.advertised.state === true)
    return tools.observedWorking.state === true ? { tone: "success", label: "Working" } : { tone: "success", label: "Tools loaded" };
  if (tools.advertised.state === false) return { tone: "info", label: "Connected" };
  return { tone: "neutral", label: "Tool list changed" };
}

const count = (n: number, one: string) => `${n} ${n === 1 ? one : `${one}s`}`;

/** "just now", "4 min ago", "2 h ago": how old a piece of evidence is. */
export function ago(at: number | undefined, now: number): string | null {
  if (at === undefined) return null;
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.max(1, Math.round(s / 60))} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

const TRUST = { routing: "named by its client", corroborated: "confirmed by Agent Connector", verified: "verified" } as const;

export interface ReadinessRow {
  id: keyof Omit<SessionReadiness, "unattributedRelays">;
  label: string;
  tone: DotTone;
  /** The answer in a few words: "Yes", "No" or "Unknown", then the short facts about a yes. */
  value: string;
  /** Why, in the engine's own sentence, when the answer isn't a plain yes. */
  note?: string;
}

/** The six answers, in the order they build on one another. */
export function readinessRows(tools: SessionReadiness, now: number): ReadinessRow[] {
  const row = (id: ReadinessRow["id"], label: string, level: ReadinessLevel, yes: Array<string | null | undefined>, attention = false): ReadinessRow => {
    const state = level.state;
    const parts = state === true ? ["Yes", ...yes, ago(level.at, now)] : [state === false ? "No" : "Unknown"];
    return {
      id,
      label,
      tone: state === true ? "success" : state === "unknown" ? "neutral" : attention ? "warning" : "off",
      value: parts.filter(Boolean).join(" · "),
      // A yes with a reason is a qualified yes: the qualification is said too.
      ...(level.reason && { note: level.reason }),
    };
  };
  const { supported, connected, advertised, sessionVerified, authorized, observedWorking } = tools;
  return [
    row("supported", "Agent offers tools", supported, []),
    row("connected", "Client connected", connected, [], true),
    row("advertised", "Tools listed", advertised, [advertised.tools && count(advertised.tools.length, "tool")]),
    row("sessionVerified", "Session identified", sessionVerified, [
      sessionVerified.by === "handshake" ? "at startup" : sessionVerified.by === "call" ? "by a tool call" : null,
      sessionVerified.trust && TRUST[sessionVerified.trust],
    ]),
    row("authorized", "Allowed now", authorized, [authorized.tools && count(authorized.tools.length, "tool")]),
    row("observedWorking", "Seen working", observedWorking, [observedWorking.tool]),
  ];
}

/** An agent's clients that serve several sessions and so are tied to none until one calls a tool: how many, in words. */
export function unattributedNote(unattributed: number): string {
  return `${count(unattributed, "connected client")} not tied to a session`;
}

const PHASE_WORDS = { listed: "Tools listed", initialized: "Connected, tools not listed", started: "Started, not connected" } as const;

/** One agent's recorded startup, as a row: the furthest point any of its clients reached lately. */
export function recordedRow(startup: ReadinessView["recorded"][number]["startup"], now: number): { tone: DotTone; value: string; note?: string } {
  const when = startup.at === undefined ? "" : ` · ${ago(startup.at, now)}`;
  if (startup.status === "resolved" && startup.phase)
    return { tone: startup.phase === "listed" ? "success" : startup.phase === "initialized" ? "neutral" : "warning", value: PHASE_WORDS[startup.phase] + when };
  if (startup.status === "stale" && startup.lastPhase)
    return {
      tone: "neutral",
      value: "Out of date",
      note: `Last recorded: ${PHASE_WORDS[startup.lastPhase].toLowerCase()}${when}. No client has reported since.`,
    };
  if (startup.status === "disputed") return { tone: "neutral", value: "Unknown", note: "The recorded values disagree." };
  return { tone: "neutral", value: "Nothing recorded", note: "No client of this agent has reported a startup." };
}

/**
 * Whether a reading is too old to stand as the current state: older than the engine keeps a report for. Ages on
 * the page ("just now") are measured at the reading, so a reading that is kept on screen has to say when it was
 * taken and, past this point, that it is out of date.
 */
export const readingStale = (readAt: number, now: number, ttlMs: number): boolean => now - readAt >= ttlMs;

/** The summary as shown: a reading that is out of date keeps its words and loses its colour. */
export function shownSummary(tools: SessionReadiness, stale: boolean): { tone: BadgeTone; label: string } {
  const summary = readinessSummary(tools);
  return stale ? { tone: "neutral", label: summary.label } : summary;
}
