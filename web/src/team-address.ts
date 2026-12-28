// Who the Team page's one composer writes to, for what the owner looks at (docs/team-conversation.md). Nothing of
// the browser is in it.
//
// A message has exactly one recipient, and the page always names it. Each view has a recipient of its own: all
// workstreams, the project's coordinator; a workstream, its leader; one agent's sessions, one of them that the page
// suggests; a session, that session. The owner can choose another session of the view, and that choice is the view's
// until they change it. A draft is for whoever it was begun for: once that session is no longer what it was (another
// leads, its roles changed, it closed), nothing is sent until the owner picks the recipient again. The page never
// moves a draft to another session by itself.
//
// What the page works out here only refuses early. Every message says who it is for, as a leader (`leading`) or as
// itself (`direct`, the engine's stamp for the session), and the engine holds it to that when it arrives and again at
// the last step of its delivery (src/team-runs.ts, src/team-recipient.ts).
import type { TeamPageData } from "./team-contract.ts";
import { type Direct, type Fresh, heldWhy, type Leading, type Recipient, recipient, unreachable } from "./team-room.ts";
import type { Roster, RosterSession } from "./team-roster.ts";
import { messageKey } from "./team-unsaved.ts";
import { sessionName, sessionParts, streamName } from "./team-view.ts";

/** What the owner looks at. `stream`: the workstream it is in, or null for the whole project and for sessions in none. */
export type TeamView =
  | { kind: "all" }
  | { kind: "stream"; stream: string }
  | { kind: "group"; stream: string | null; group: string; agent: string; sessions: readonly string[] }
  | { kind: "session"; stream: string | null; session: string };

/** Under what a view's draft is kept. A workstream's and the project's are where they always were (team-unsaved.ts). */
export const viewKey = (project: string, view: TeamView): string =>
  view.kind === "all"
    ? messageKey(project, null)
    : view.kind === "stream"
      ? messageKey(project, view.stream)
      : `message:${JSON.stringify([project, view.stream, view.kind, view.kind === "group" ? [view.group, view.agent] : view.session])}`;

/** The view in the page's words, kept with a message sent from it. */
export function viewName(data: TeamPageData, view: TeamView, agentName: (agent: string) => string): string {
  if (view.kind === "all") return data.streams ? "All workstreams" : "Team chat";
  if (view.kind === "stream") return streamName(data, view.stream);
  const where = view.stream === null ? "" : ` in ${streamName(data, view.stream)}`;
  return view.kind === "session" ? sessionName(data, view.session) : `${agentName(view.agent)} sessions${where}`;
}

/** One session the owner could pick as the recipient, as the page knows it now. */
export interface AddressOption {
  session: string;
  /** Its name in two parts: what it is called, and what tells it from another called the same (the start of its id), or null. */
  label: string;
  mark: string | null;
  agent: string;
  agentName: string;
  /** Its part, in a word or two: "Leader", "Coordinator", a role's own label. */
  role: string;
  /** The workstream it is placed in, by name; "Whole project"; or null. */
  place: string | null;
  /** As what it would be written to: the leader of what is shown, or itself. */
  as: "leading" | "session";
  /** What it is now, as one string: a draft begun for it goes only while this stays the same. */
  id: string;
  direct?: Direct;
  /** Why it can't be written to now, in a word or two, or null. */
  unavailable: string | null;
}

/** Who a view's draft was begun for, or who the owner chose for the view. */
export interface KeptAddress {
  session: string;
  /** The option's `id` then. */
  id: string;
  /** The owner picked it. Else it was the view's own recipient when the draft began. */
  chosen: boolean;
}

/**
 * What a view keeps once the owner picked a session in it. One they picked instead of the view's own recipient stays
 * the view's until they change it. The view's own recipient, picked again (after another began to lead, say), is no
 * choice against the view: a draft is held to it as it is now, and with nothing typed the view follows its own
 * recipient again. So an owner who confirmed the leader once isn't asked again at every later change of leader.
 */
export function keptAfterChoice(own: KeptAddress | null, picked: Pick<AddressOption, "session" | "id">, drafting: boolean): KeptAddress | undefined {
  if (own && own.session === picked.session && own.id === picked.id) return drafting ? own : undefined;
  return { session: picked.session, id: picked.id, chosen: true };
}

export interface Addressed {
  to: Recipient;
  /** Everybody the owner could pick here, in the order the page lists them. */
  options: AddressOption[];
  /** The recipient among them, or null where it is nobody or no longer offered. */
  option: AddressOption | null;
  /** Why it is the recipient: the view's own, one the page suggests, or the owner's choice. Null with nobody. */
  why: "own" | "suggested" | "chosen" | null;
  /** The view's own recipient now, as it would be kept when a draft begins. */
  auto: KeptAddress | null;
}

// A leader is one recipient for as long as it leads under one designation: a run that begins or ends under it is no
// other recipient, and the same session appointed again is.
const leaderId = (session: string, leading: Leading) =>
  `L:${session}:${"epoch" in leading ? JSON.stringify(leading) : JSON.stringify([leading.project, leading.designation ?? null])}`;

/**
 * The sessions a view offers. From all workstreams, every session of the project; from a workstream, or a session or
 * an agent's sessions in one, that workstream's; from a group outside every workstream, that group's.
 */
function offered(team: Roster, view: TeamView, leader: string | null): RosterSession[] {
  if (view.kind === "all") return team.sessions;
  const group =
    view.stream !== null
      ? team.groups.find((g) => g.id === view.stream)
      : view.kind === "group"
        ? team.groups.find((g) => g.id === view.group)
        : view.kind === "session"
          ? team.groups.find((g) => g.sessions.some((s) => s.session === view.session))
          : undefined;
  const sessions = [...(group?.sessions ?? [])];
  // A workstream's leader is written to from it, wherever its session is placed.
  const leads = leader === null ? undefined : team.sessions.find((s) => s.session === leader);
  if (leads && !sessions.includes(leads)) sessions.unshift(leads);
  return sessions;
}

export function addressOptions(data: TeamPageData, team: Roster, view: TeamView, agentName: (agent: string) => string): AddressOption[] {
  const base = recipient(data, "current");
  // A leader is written to as one only from what it leads: the workstream shown, or the project where it has one leader.
  const leader = data.streams && !data.target ? null : (data.leader?.session ?? null);
  const coordinator = data.coordinator?.session ?? null;
  const stamps = new Map((data.recipients ?? []).map((r) => [r.session, r.stamp]));
  return offered(team, view, leader).map((s) => {
    const { label, mark } = sessionParts(data, s.session);
    const leads = s.session === leader;
    const stamp = stamps.get(s.session);
    const closed = unreachable(data, s.session);
    const common = {
      session: s.session,
      label,
      mark,
      agent: s.agent,
      agentName: agentName(s.agent),
      place: s.place.workstream !== null ? streamName(data, s.place.workstream) : s.whole ? "Whole project" : null,
    };
    if (leads) return { ...common, role: "Leader", as: "leading" as const, id: leaderId(s.session, base.leading), unavailable: closed ? "Unavailable" : null };
    return {
      ...common,
      role: s.session === coordinator ? "Coordinator" : s.role,
      as: "session" as const,
      id: `D:${stamp ?? ""}`,
      ...(stamp && { direct: { project: data.project, stamp } }),
      // The engine lists only sessions that are open in this project and may be written to.
      unavailable: stamp === undefined ? "Offline" : closed ? "Unavailable" : null,
    };
  });
}

/**
 * Who the composer writes to now. `kept`: who the view's draft was begun for, or who the owner chose for the view.
 * `recent`: when each session was last heard of in what is shown, for the one suggestion the page makes among an
 * agent's sessions.
 */
export function address(
  data: TeamPageData,
  team: Roster,
  view: TeamView,
  kept: KeptAddress | undefined,
  fresh: Fresh,
  agentName: (agent: string) => string,
  recent: (session: string) => number = () => 0,
): Addressed {
  const base = recipient(data, fresh);
  const why = heldWhy(fresh);
  const held = why === null ? null : { why, retry: fresh === "stale" };
  const options = addressOptions(data, team, view, agentName);
  const can = (o: AddressOption | undefined): o is AddressOption => !!o && o.unavailable === null;
  const leader = options.find((o) => o.as === "leading");
  const coordinator = data.coordinator ? options.find((o) => o.session === data.coordinator?.session) : undefined;

  // The view's own recipient.
  let own: AddressOption | undefined;
  let suggested = false;
  if (view.kind === "session") own = options.find((o) => o.session === view.session);
  else if (view.kind === "group") {
    const theirs = options.filter((o) => view.sessions.includes(o.session) && can(o));
    // The one that leads here, else the one last heard of in what is shown, else the first listed.
    own = theirs.find((o) => o.as === "leading") ?? theirs.toSorted((a, b) => recent(b.session) - recent(a.session))[0];
    suggested = theirs.length > 1;
  } else own = view.kind === "all" && data.streams ? coordinator : leader;

  const auto: KeptAddress | null = own ? { session: own.session, id: own.id, chosen: false } : null;
  const want = kept ?? auto;
  const common = {
    ...(view.kind !== "all" && view.stream !== null && { stream: view.stream }),
    from: viewName(data, view, agentName),
    leading: base.leading,
  };
  if (!want) {
    // A workstream without a leader says so, with the way to choose one. Elsewhere nobody is written to until the owner picks.
    const blocked = view.kind === "stream" || (view.kind === "all" && !data.streams) ? base.blocked : null;
    return {
      to: {
        ...common,
        session: null,
        name: "nobody",
        blocked,
        held:
          held ?? (blocked ? null : { why: view.kind === "group" ? "No session here can be written to." : "Choose one session.", retry: false, choose: true }),
      },
      options,
      option: null,
      why: null,
      auto,
    };
  }
  const now = options.find((o) => o.session === want.session);
  const to = { ...common, session: want.session, name: sessionName(data, want.session) };
  const whyIt = kept?.chosen ? ("chosen" as const) : suggested ? ("suggested" as const) : ("own" as const);
  const again = (words: string): Addressed => ({
    to: { ...to, blocked: null, held: held ?? { why: words, retry: false, choose: true } },
    options,
    option: now ?? null,
    why: whyIt,
    auto,
  });
  // The leader that can't be written to says why in its own words, as it always did, with the way to choose another.
  if (now?.as === "leading" && now.id === want.id && base.blocked)
    return { to: { ...to, blocked: base.blocked, held }, options, option: now, why: whyIt, auto };
  // Written to as the leader, and it leads here no more: that is said first, whether or not it is still listed here.
  if (want.id.startsWith("L:") && now?.as !== "leading") return again("Leader changed. Confirm the recipient again.");
  if (!can(now)) return again("Session unavailable. Choose another recipient.");
  if (now.id !== want.id)
    return again(
      want.id.startsWith("L:")
        ? "The run or the leader's appointment changed. Confirm the recipient again."
        : "This session's part changed. Confirm the recipient again.",
    );
  return { to: { ...to, ...(now.direct && { direct: now.direct }), blocked: null, held }, options, option: now, why: whyIt, auto };
}

/** The options a search leaves: every word is in the session's name, its agent, its part, its place or its id. */
export function findOptions(options: readonly AddressOption[], query: string): AddressOption[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...options];
  return options.filter((o) => {
    const text = `${o.label} ${o.mark ?? ""} ${o.agentName} ${o.role} ${o.place ?? ""} ${o.session}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

/** One line beside a recipient's name, which says its agent already: "Leader · Billing". */
export const optionLine = (o: Pick<AddressOption, "role" | "place">): string => [o.role, o.place].filter(Boolean).join(" · ");
