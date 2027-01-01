// What a message the owner sent says about where it went, and what the Team page lists under "Activity"
// (docs/team-conversation.md). Nothing of the browser is in it.
//
// A message is written to one session: the page makes one request for it, to that session's own reply route, and the
// engine holds it to who the owner saw named (`leading` or `direct`) or refuses it whole. So a receipt can say how many
// sessions it reached: one, or none. It says what was sent and what the engine answered since, from the browser's
// record of it (web/src/team-sent.ts). It never says what that session is now: its role may have changed, and the
// record is of the moment the owner pressed Send.
import type { CoordinationAct } from "../../src/api-types.ts";
import type { TeamView } from "./team-address.ts";
import { SENT_STATE, type SentMessage } from "./team-room.ts";

export interface Receipt {
  /** How many sessions it reached, and that no other did. */
  reach: string;
  tone: "success" | "info" | "warning" | "danger";
  /** How it stands, in the words the conversation uses for it. */
  state: string;
  /** As what its session was written to: the leader of something, or itself. */
  as: string;
  /**
   * The workstream whose conversation it went into, or that it went into none: one written to a session as itself
   * goes into that session's own conversation, with no thread code, from whatever workstream the owner looked at.
   */
  where: string;
  /** The recipient's part and place as the row over the field named them when it was sent, or null where that wasn't kept. */
  part: string | null;
  /** The delivery's id as the engine gave it, or null where the engine took none. */
  delivery: string | null;
}

const REACH: Record<SentMessage["state"], Pick<Receipt, "reach" | "tone">> = {
  sending: { reach: "Sending to 1 session · 0 other sessions", tone: "info" },
  waiting: { reach: "1 recipient, not picked up yet · 0 other sessions", tone: "info" },
  taken: { reach: "1 recipient, queued · 0 other sessions", tone: "info" },
  started: { reach: "1 recipient · 0 other sessions", tone: "success" },
  refused: { reach: "0 recipients: it was refused, and no session received it", tone: "danger" },
  failed: { reach: "0 recipients: it wasn't sent", tone: "danger" },
  unknown: { reach: "1 session at most · 0 other sessions", tone: "warning" },
};

/** `stream`: a workstream's name by its id. */
export function receiptOf(m: SentMessage, stream: (id: string) => string): Receipt {
  const leader = m.stream ? `The leader of ${stream(m.stream)}` : "The project's leader";
  return {
    ...REACH[m.state],
    state: SENT_STATE[m.state],
    as: m.direct ? "This session, as itself" : m.target ? `${leader}, in the run open then` : leader,
    where: m.direct
      ? `None. It went into the session's own conversation${m.stream ? `, sent from ${stream(m.stream)}` : ""}.`
      : m.stream
        ? stream(m.stream)
        : "None. It was written to the whole team's conversation.",
    part: m.role ? [m.role, m.place].filter(Boolean).join(" · ") : null,
    delivery: m.id.startsWith("local:") ? null : m.id,
  };
}

/** The messages sent from what is shown: all of the project's, a workstream's, or those written to the sessions shown. */
export function sentIn(sent: readonly SentMessage[], view: TeamView): SentMessage[] {
  if (view.kind === "all") return [...sent];
  if (view.kind === "stream") return sent.filter((m) => m.stream === view.stream);
  const sessions = view.kind === "session" ? [view.session] : view.sessions;
  return sent.filter((m) => sessions.includes(m.session) && (view.stream === null || m.stream === undefined || m.stream === view.stream));
}

const names = (value: unknown, ids: ReadonlySet<string>): boolean =>
  typeof value === "string"
    ? ids.has(value)
    : Array.isArray(value)
      ? value.some((v) => names(v, ids))
      : !!value && typeof value === "object" && Object.entries(value).some(([k, v]) => ids.has(k) || names(v, ids));

/**
 * The coordinator's acts that are about what is shown: all of them for the project; for a workstream, those that name
 * it or its run (`run`, or null where it has none open); for sessions, those that name one of them.
 */
export function actsIn(acts: readonly CoordinationAct[], view: TeamView, run: string | null): CoordinationAct[] {
  if (view.kind === "all") return [...acts];
  const ids = new Set(view.kind === "stream" ? [view.stream, ...(run ? [run] : [])] : view.kind === "session" ? [view.session] : view.sessions);
  return acts.filter((a) => names(a.detail, ids));
}

export type ActivityKind = "all" | "sent" | "automatic";
export type ActivityRow = { kind: "sent"; key: string; at: number; message: SentMessage } | { kind: "act"; key: string; at: number; act: CoordinationAct };

/** One list of both, the newest first. Two at the same moment stand as they were given: messages, then acts. */
export function activityRows(sent: readonly SentMessage[], acts: readonly CoordinationAct[], which: ActivityKind): ActivityRow[] {
  const rows: ActivityRow[] = [
    ...(which === "automatic" ? [] : sent.map((message): ActivityRow => ({ kind: "sent", key: `sent:${message.id}`, at: message.at, message }))),
    ...(which === "sent" ? [] : acts.map((act): ActivityRow => ({ kind: "act", key: `act:${act.seq}`, at: act.at, act }))),
  ];
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => b.row.at - a.row.at || a.i - b.i)
    .map(({ row }) => row);
}

/** How many rows the list draws at once. The rest come with "Show earlier". */
export const ACTIVITY_PAGE = 50;
