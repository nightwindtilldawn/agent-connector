// What the owner looks at on the Team page, from where they are and who is listed, and where the words of a message
// that didn't go through are put when they edit it (docs/team-conversation.md, "Who a message is for"). Nothing of
// the browser is in it: the page (web/src/TeamPage.tsx) gives it what it has and draws what this answers.
//
// One rule runs through all of it: what the owner typed stays with whoever it was typed for. A view is not taken
// away from under its words, a session has one view however it was reached, and words are never put into a draft
// that is for somebody else.
import { type KeptAddress, keptOf, type TeamView, viewKey } from "./team-address.ts";
import type { FeedItem, RoomPlace, SentMessage } from "./team-room.ts";
import type { Roster } from "./team-roster.ts";
import { recipientKey } from "./team-unsaved.ts";

type Picked = Pick<RoomPlace, "stream" | "session" | "agent" | "group">;

/**
 * Where a pick in the left column leads. Where workstreams run on their own, a session is shown in its own
 * workstream, and one that is in none is shown as itself, whatever workstream was open: the workstream that was
 * open is not its place, and its leader is not who a message to it would be measured against.
 */
export function placeFor(team: Pick<Roster, "sessions">, independent: boolean, next: Picked): Picked {
  if (!independent || !next.session) return next;
  return { ...next, stream: team.sessions.find((s) => s.session === next.session)?.place.workstream ?? null };
}

export interface Looking {
  view: TeamView;
  /** The one session whose view is shown, or null. */
  only: string | null;
  /** The agent whose sessions in one group are shown together, or null. */
  provider: string | null;
  /** The group that agent's row is in. Null with no agent. */
  group: string | null;
  /** Those sessions, which are none where the row is no longer there. Null with no agent. */
  among: readonly string[] | null;
}

/** Whether something of the owner's is kept under a view: words that weren't sent, or who they are for. */
export function holdsWords(project: string, view: TeamView, read: (key: string) => unknown): boolean {
  const key = viewKey(project, view);
  const text = read(key);
  return (typeof text === "string" && text !== "") || read(recipientKey(key)) !== undefined;
}

/**
 * What the owner looks at: all of it, the workstream that is open (`shown`), one agent's sessions in a group, or one
 * session. A session or an agent's row that is picked is shown while it is listed. Once it isn't (it closed and was
 * taken off the list, its group is gone), its view stays for as long as it holds something of the owner's (`holds`):
 * the draft stays where it can be seen, the composer says that nobody there can be written to, and nothing typed for
 * it is shown under the workstream's leader or the coordinator instead. With nothing held, the page shows what the
 * session or the row was part of.
 */
export function looking(
  team: Pick<Roster, "sessions" | "groups"> | null,
  place: Omit<Picked, "stream">,
  shown: string | null,
  holds: (view: TeamView) => boolean,
): Looking {
  const no = { only: null, provider: null, group: null, among: null };
  const rest: Looking = { view: shown !== null ? { kind: "stream", stream: shown } : { kind: "all" }, ...no };
  if (!team) return rest;
  const session = place.session ?? null;
  if (session !== null) {
    const view: TeamView = { kind: "session", stream: shown, session };
    if (team.sessions.some((s) => s.session === session) || holds(view)) return { ...no, view, only: session };
  }
  const [agent, id] = [place.agent ?? null, place.group ?? null];
  if (agent === null || id === null) return rest;
  // An agent's row is one group's. Where that group or the row in it is no longer there, it has no sessions: never
  // every session of that agent in the project.
  const group = team.groups.find((g) => g.id === id);
  const among = group?.providers.find((p) => p.agent === agent)?.sessions.map((s) => s.session) ?? [];
  const view: TeamView = { kind: "group", stream: shown, group: id, agent, sessions: among };
  return (group && team.sessions.some((s) => s.agent === agent)) || holds(view) ? { view, only: null, provider: agent, group: id, among } : rest;
}

/**
 * When each session was last heard of in what is shown (`items`, the feed of the view itself): the one suggestion the
 * page makes among an agent's sessions goes by it, and by nothing that is shown somewhere else.
 */
export function heardIn(items: readonly FeedItem[]): (session: string) => number {
  const heard = new Map<string, number>();
  for (const i of items) {
    const session = i.kind === "said" || i.kind === "background" ? i.session : i.kind === "update" ? i.entry.session : null;
    if (session) heard.set(session, Math.max(heard.get(session) ?? 0, i.at));
  }
  return (session) => heard.get(session) ?? 0;
}

/** Why a message's words can't be put into a draft now. They stay with the message, which has the only copy. */
export const NO_WORKSTREAM = "Its workstream isn't in this project any more, so it can't be edited there. Its words stay here.";
export const OTHER_DRAFT = "A draft for another recipient waits where this would be edited. Send or clear that draft first. This message's words stay here.";

export type PutBack =
  /** The draft the words go into (`key`), what it holds then, who it is held to, and where the owner is taken to see it. */
  { key: string; text: string; to: KeptAddress; place: Pick<RoomPlace, "stream" | "session"> } | { why: string };

/**
 * Where the words of a message that didn't go through go when the owner edits it, or why they stay with it.
 *
 * They go back to who they were written for and to nobody else. One written to a session as itself goes into that
 * session's own view, whatever the owner looks at now: what is typed there, and who that is for, is left alone. One
 * written to a leader goes into the view of what it leads, the workstream's or the team's. Either way the draft is
 * held to the recipient as the message named it (`keptOf`): the session, as what it was written to then. If that is
 * no longer so, the composer holds the draft until the owner picks the recipient, as for any draft.
 *
 * A draft that already stands there is added to only when it is for that same recipient, as it was then. Words for
 * two recipients are never put into one draft: the message stays as it is, with its words, and says why.
 *
 * `read`: what the window keeps under a key (web/src/team-unsaved.ts). `canOpen`: whether a workstream can be shown.
 */
export function putBack(
  project: string,
  m: Pick<SentMessage, "session" | "text" | "stream" | "direct" | "target" | "leading">,
  read: (key: string) => unknown,
  canOpen: (stream: string | null) => boolean,
): PutBack {
  const stream = m.direct ? null : (m.stream ?? null);
  if (!m.direct && !canOpen(stream)) return { why: NO_WORKSTREAM };
  const view: TeamView = m.direct ? { kind: "session", stream: null, session: m.session } : stream !== null ? { kind: "stream", stream } : { kind: "all" };
  const key = viewKey(project, view);
  const place = m.direct ? { stream: null, session: m.session } : { stream, session: null };
  const to = keptOf(m);
  const there = read(key);
  if (typeof there !== "string" || !there.trim()) return { key, text: m.text, to, place };
  const kept = read(recipientKey(key)) as KeptAddress | undefined;
  if (!kept || kept.session !== to.session || kept.id !== to.id) return { why: OTHER_DRAFT };
  // Words put back from two runs are for two runs' leaders.
  if (kept.run !== undefined && to.run !== undefined && kept.run !== to.run) return { why: OTHER_DRAFT };
  // Joined to a draft for the same leader, the words still say which run they were written in: the whole draft is
  // then held to that run, as the words alone would be.
  return { key, text: `${there.trimEnd()}\n${m.text}`, to: to.run !== undefined ? { ...kept, run: to.run } : kept, place };
}
