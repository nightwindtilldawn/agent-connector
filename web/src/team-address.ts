// Who the Team page's one composer writes to, for what the owner looks at (docs/team-conversation.md). Nothing of
// the browser is in it.
//
// A message has exactly one recipient, and the page always names it. Each view has a recipient of its own: all
// workstreams, the project's coordinator; a workstream, its leader; one agent's sessions, one of them that the page
// suggests; a session, that session. The owner can choose another session of the view, and that choice is the view's
// until they change it. A draft is for whoever it was begun for: once that session is no longer what it was (another
// leads, it was appointed again, a run began or ended under it, its roles changed, it closed), nothing is sent until
// the owner picks the recipient again. One begun while nobody could be written to is nobody's until they pick. The
// page never moves a draft to another session by itself.
//
// What the page works out here only refuses early. Every message says who it is for, as a leader (`leading`) or as
// itself (`direct`, the engine's stamp for the session), and the engine holds it to that when it arrives and again at
// the last step of its delivery (src/team-runs.ts, src/team-recipient.ts).
import type { TeamPageData } from "./team-contract.ts";
import { type Direct, type Fresh, heldWhy, type Leading, type Recipient, recipient, type SentMessage, unreachable } from "./team-room.ts";
import type { Roster, RosterSession } from "./team-roster.ts";
import { messageKey } from "./team-unsaved.ts";
import { sessionName, sessionParts, streamName } from "./team-view.ts";

/** What the owner looks at. `stream`: the workstream it is in, or null for the whole project and for sessions in none. */
export type TeamView =
  | { kind: "all" }
  | { kind: "stream"; stream: string }
  | { kind: "group"; stream: string | null; group: string; agent: string; sessions: readonly string[] }
  | { kind: "session"; stream: string | null; session: string };

/**
 * Under what a view's draft is kept. A workstream's and the project's are where they always were (team-unsaved.ts).
 * A session has one, and an agent's row in a group has one, whatever workstream was open when the owner picked it:
 * what was typed for a session is never kept in two places, and stays its own when the session is placed elsewhere.
 */
export const viewKey = (project: string, view: TeamView): string =>
  view.kind === "all"
    ? messageKey(project, null)
    : view.kind === "stream"
      ? messageKey(project, view.stream)
      : `message:${JSON.stringify(view.kind === "group" ? [project, "group", view.group, view.agent] : [project, "session", view.session])}`;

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
  /**
   * Only for the words of a message that was sent, put back (`keptOf`): the run it was written in, or null for none,
   * where it was written to a project's leader. Such words are not sent on in another run, or outside one, until the
   * owner confirms the recipient. A draft the owner typed has none, and follows its leader through runs.
   */
  run?: string | null;
}

/**
 * What a view keeps once the owner picked a session in it. One they picked instead of the view's own recipient stays
 * the view's until they change it. The view's own recipient, picked again (after another began to lead, say), is no
 * choice against the view: a draft is held to it as it is now, and with nothing typed the view follows its own
 * recipient again. So an owner who confirmed the leader once isn't asked again at every later change of leader.
 *
 * `suggesting`: the view is an agent's sessions, where its own recipient is only what the page suggests, and that
 * moves with whoever was heard of last. A session the owner picked there is their choice also when it is the one
 * suggested: it stays the recipient when the suggestion goes to another.
 */
export function keptAfterChoice(
  own: KeptAddress | null,
  picked: Pick<AddressOption, "session" | "id">,
  drafting: boolean,
  suggesting = false,
): KeptAddress | undefined {
  if (!suggesting && own && own.session === picked.session && own.id === picked.id) return drafting ? own : undefined;
  return { session: picked.session, id: picked.id, chosen: true };
}

/**
 * A draft that was begun for nobody: no session could be written to from its view then, or its words were put there
 * with no recipient kept. It names no session, so it is never anybody's by itself: when a recipient appears, the
 * owner picks it before anything is sent.
 */
export const UNADDRESSED: KeptAddress = { session: "", id: "", chosen: false };
const unaddressed = (kept: KeptAddress | undefined): boolean => kept !== undefined && kept.session === "";

/**
 * What a view keeps when its field changes from `was` to `text`. A draft that begins is for the view's own recipient
 * as it is at that moment (`auto`), or for nobody where there is none. While it stands that never changes by typing.
 * Once the field is empty again nothing is kept of it, so the view follows its own recipient. A session the owner
 * chose stays through all of it.
 */
export function keptAfterTyping(kept: KeptAddress | undefined, was: string, text: string | undefined, auto: KeptAddress | null): KeptAddress | undefined {
  if (kept?.chosen) return kept;
  if (!text) return undefined;
  return was === "" ? (auto ?? UNADDRESSED) : kept;
}

/**
 * Who a view's draft is held to, from what is kept of it. With nothing typed, only a session the owner chose: what
 * was kept for a draft that is gone holds nothing. Words with nothing kept for them were begun for nobody.
 */
export const keptFor = (draft: string, kept: KeptAddress | undefined): KeptAddress | undefined =>
  draft === "" ? (kept?.chosen ? kept : undefined) : (kept ?? UNADDRESSED);

/**
 * Who a message that was sent was written to, as a draft keeps it: the session, and as what it was then. Its words
 * put back into a draft are held to this, so they go on only while that session is still that. One recorded without
 * what its leader led as (an earlier version's) matches nothing that stands now.
 */
export function keptOf(m: Pick<SentMessage, "session" | "direct" | "target" | "leading">): KeptAddress {
  const led = m.target ?? m.leading;
  return {
    session: m.session,
    id: m.direct ? `D:${m.direct.stamp}` : led ? leaderId(m.session, led) : `L:${m.session}:unrecorded`,
    chosen: false,
    ...(!m.direct && !m.target && m.leading && { run: m.leading.run }),
  };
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

// A leader is one recipient for a draft for as long as it leads under one designation; for a workstream's leader, for
// as long as the whole target stands, its epoch included. The same session appointed again is another recipient. A
// run that begins or ends under one designation is not: the same session leads, and a draft goes out as what stands
// when it is sent (a press that began before the change sends nothing: web/src/ui/press-state.ts). A message already
// sent is held to more, the run it was written in included (`sendAgain` in web/src/team-room.ts).
function leaderId(session: string, leading: Leading): string {
  const as = "epoch" in leading ? leading : { project: leading.project, designation: leading.designation ?? null };
  return `L:${session}:${JSON.stringify(as, Object.keys(as).sort())}`;
}

/**
 * The sessions a view offers. From all workstreams, every session of the project; from a workstream, that
 * workstream's; from a session, those listed with it, and from an agent's row, those of the group the row is in:
 * its own group, whatever workstream was open when the owner picked it. A session or a row that is listed nowhere
 * any more has no group to offer, and its draft still needs somebody: every session of the project is offered, and
 * none of them is the recipient until the owner picks it.
 */
function offered(team: Roster, view: TeamView, leader: string | null): RosterSession[] {
  if (view.kind === "all") return team.sessions;
  const group =
    view.kind === "stream"
      ? team.groups.find((g) => g.id === view.stream)
      : view.kind === "group"
        ? team.groups.find((g) => g.id === view.group)
        : team.groups.find((g) => g.sessions.some((s) => s.session === view.session));
  if (!group && view.kind !== "stream") return team.sessions;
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
  // A draft begun for nobody stays nobody's: the view's own recipient, there since, is not taken for it.
  const want = unaddressed(kept) ? null : (kept ?? auto);
  const common = {
    ...(view.kind !== "all" && view.stream !== null && { stream: view.stream }),
    from: viewName(data, view, agentName),
    leading: base.leading,
  };
  if (!want) {
    // A workstream without a leader says so, with the way to choose one. Elsewhere nobody is written to until the owner picks.
    const blocked = view.kind === "stream" || (view.kind === "all" && !data.streams) ? base.blocked : null;
    const words =
      unaddressed(kept) && can(own)
        ? "This was begun with nobody to write to. Choose the recipient to send it."
        : view.kind === "session"
          ? // The session shown is listed nowhere any more: what was typed for it stays, and goes to nobody else unasked.
            "Session unavailable. Choose another recipient."
          : view.kind === "group"
            ? "No session here can be written to."
            : "Choose one session.";
    return {
      to: { ...common, session: null, name: "nobody", blocked, held: held ?? (blocked ? null : { why: words, retry: false, choose: true }) },
      options,
      option: null,
      why: null,
      auto,
    };
  }
  const now = options.find((o) => o.session === want.session);
  const to = {
    ...common,
    session: want.session,
    name: sessionName(data, want.session),
    // Its part and its place as the row over the field names them, kept with a message sent to it.
    ...(now && { role: now.role, ...(now.place !== null && { place: now.place }) }),
  };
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
  // The words of a message that was sent, put back: written in one run, they aren't sent on in another, or outside
  // one, until the owner says so.
  if (want.run !== undefined && now.as === "leading" && !("epoch" in base.leading) && base.leading.run !== want.run)
    return again("The run or the leader's appointment changed. Confirm the recipient again.");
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
