// The Team page's navigation: project, workstream, agent, session (web/src/team-nav.ts decides what is listed).
// A workstream opens its own conversation and lists its sessions under it. An agent with several sessions in one
// place has a row that shows them as one conversation, each line under its session. A session's row shows that
// session alone, and a separate action opens its complete conversation in the Workbench. A search narrows all of it.
// The column draws a Roster (web/src/team-room.ts), whose shape session organization fills without this changing.
//
// A workstream is one line: its name, and at the line's end how it stands, how many things in it wait for the owner
// and the fold. The project and the search stand over the list and stay there while it scrolls.
import { type ReactNode, useId, useState } from "react";
import { branchOpen, NAV_BRANCH_SHOWN, type NavBranch, navTree } from "./team-nav.ts";
import type { RoomPlace } from "./team-room.ts";
import { presenceName, type Roster, type RosterSession, type RosterWorkstream } from "./team-roster.ts";
import { PressButton, PressIcon, SessionName } from "./TeamParts.tsx";
import {
  Avatar,
  Badge,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  type DotTone,
  EmptyState,
  LeaderIcon,
  ListRow,
  OpenIcon,
  PlusIcon,
  ProgressRing,
  Select,
  TextField,
} from "./ui/index.ts";

const DOT: Record<Roster["sessions"][number]["state"], DotTone> = { running: "success", silent: "off", open: "info", closed: "off", unknown: "off" };

/** From this many rows on there is something to search. */
const SEARCH_FROM = 8;

/**
 * How something stands, for the end of its one line: how many of its tasks are done where it has any ("2/5"), else
 * how its run stands ("Paused"). That it has no tasks is said by the count not being there. Of what the note says
 * beside the count, that a task is blocked stays: "2/5, 1 blocked". So does what is said after the note ("archived").
 * The whole note is the row's tooltip.
 */
const standing = (note: string, tasks: { done: number; total: number }): string => {
  const [first = "", ...after] = note.split(" · ");
  const counted = `${tasks.done} of ${tasks.total} done`;
  const blocked = /, (\d+ blocked)\b/.exec(first)?.[1];
  const short =
    tasks.total > 0 && first.startsWith(counted) ? `${tasks.done}/${tasks.total}${blocked ? `, ${blocked}` : ""}` : first.startsWith("No tasks") ? "" : first;
  return [short, ...after].filter(Boolean).join(" · ");
};
const streamNote = (w: RosterWorkstream): string => (w.hiddenFromAgents ? `${w.note} · hidden from agents` : w.note);

/**
 * A session under its agent's own row: the agent's name is on that row, so only a screen reader is told it again
 * here, and the line is left to what tells the sessions apart. Drawn as `SessionName` draws a name.
 */
function NameUnder({ agent, label, mark }: { agent: string; label: string; mark: string | null | undefined }) {
  const said = `${agent} · `;
  if (!label.startsWith(said) || label.length === said.length) return <SessionName label={label} mark={mark} />;
  return (
    <span className="team-name" title={mark ? `${label} · ${mark}` : label}>
      <span className="team-name-label">
        <span className="sr-only">{said}</span>
        {label.slice(said.length)}
      </span>
      {mark && <span className="team-name-mark"> · {mark}</span>}
    </span>
  );
}

export function TeamRail({
  roster,
  place,
  onPlace,
  project,
  projects,
  onProject,
  openSession,
  onNewStream,
  onRead,
  organize,
  onClose,
  coordinator = null,
  headed = false,
  agentName = (agent) => agent,
}: {
  roster: Roster;
  /** Sessions are organized here: long branches begin short. */
  headed?: boolean;
  place: RoomPlace;
  onPlace: (next: Pick<RoomPlace, "stream" | "session" | "agent" | "group">) => void;
  /** What an agent is called: "Claude Code". Left out, its id is shown. */
  agentName?: (agent: string) => string;
  project: { id: string; name: string };
  /** The projects to choose among. One with Team off (`on: false`) is listed so that it can be set up, and says so. */
  projects: ReadonlyArray<{ id: string; name: string; on?: boolean }>;
  onProject: (id: string) => void;
  /** Opens a session's own, complete conversation. Left out where there is none to open. */
  openSession?: (session: string) => void;
  /** Left out where a workstream can't be created now. */
  onNewStream?: () => void;
  /** Opens what leaders can read of the workstreams. */
  onRead?: () => void;
  /** The control that opens session organization, in the column's header. */
  organize?: ReactNode;
  /** The column is open over the conversation: its header has the button that closes it. */
  onClose?: () => void;
  /** The session that coordinates the project, or null. Its row says "Coordinator", as the composer and the picker do, whatever its role is called. */
  coordinator?: string | null;
}) {
  const streams = useId();
  const [query, setQuery] = useState("");
  // A project can have hundreds of past sessions: a branch begins with the first of them, and the rest is a press away.
  const [whole, showWhole] = useState<ReadonlySet<string>>(new Set());
  // Which branches the owner opened or folded. Kept for the visit.
  const [pressed, setPressed] = useState<ReadonlyMap<string, boolean>>(new Map());
  // An agent's sessions in a branch are shown until the owner folds them. Kept for the visit.
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const tree = navTree(roster, agentName, query);
  const all = place.stream === null && place.session === null && !place.agent;
  const streamName = (id: string) => roster.workstreams.find((w) => w.id === id)?.name ?? id;
  const selected = place.session
    ? (roster.groups.find((g) => g.sessions.some((s) => s.session === place.session))?.id ?? null)
    : (place.group ?? place.stream ?? null);
  const at = { searching: tree.searching, pressed, selected, sessions: roster.sessions.length };
  const rest = (b: NavBranch) => (headed && !tree.searching && !whole.has(b.id) ? Math.max(0, b.listed - NAV_BRANCH_SHOWN) : 0);
  const part = (s: RosterSession) => (s.session === coordinator ? "Coordinator" : s.role);
  const does = (s: RosterSession) => [part(s), s.activity, ...s.also.map((a) => `also in ${streamName(a.workstream)}`)].filter(Boolean).join(" · ");

  /** A branch's sessions: an agent with several has a row of its own above them, and one session alone is its own row. */
  const sessionsOf = (b: NavBranch) => {
    const order = b.providers.flatMap((p) => p.sessions);
    const cut = order.length - rest(b);
    const stream = b.workstream ? b.id : null;
    return b.providers.map((p) => {
      const name = agentName(p.agent);
      // Under its agent's own row a session isn't named by its agent again.
      const grouped = p.sessions.length > 1;
      const rows = p.sessions
        .filter((s) => order.indexOf(s) < cut)
        .map((s) => (
          <ListRow
            key={s.session}
            mark={<Avatar agent={s.agent} tone={DOT[s.state]} presence={presenceName(s.state)} />}
            label={
              <>
                {grouped ? (
                  <NameUnder agent={name} label={s.label ?? s.name} mark={s.label === undefined ? null : s.mark} />
                ) : (
                  <SessionName label={s.label ?? s.name} mark={s.label === undefined ? null : s.mark} />
                )}
                {s.leader && <LeaderIcon />}
              </>
            }
            help={does(s)}
            title={`${s.name}\n${headed ? does(s) : `${part(s)} · ${s.activity}`}`}
            selected={place.session === s.session}
            onSelect={() => onPlace({ stream: null, session: place.session === s.session ? null : s.session })}
            end={
              openSession && (
                <PressIcon
                  size="sm"
                  label={`Open the conversation of ${s.name}`}
                  icon={<OpenIcon />}
                  subject={`open:${s.session}`}
                  onPress={() => openSession(s.session)}
                />
              )
            }
          />
        ));
      if (!grouped) return rows;
      // Its branch goes with it: "Whole project" and "Not organized yet" are both no workstream, and an agent's row
      // in one of them is not the other's.
      const chosen = place.session === null && place.agent === p.agent && place.stream === stream && place.group === b.id;
      const sessions = `${p.sessions.length} sessions`;
      const fold = `${b.id}\n${p.agent}`;
      return (
        <div key={p.agent} className="team-rail-provider">
          <ListRow
            mark={<Avatar agent={p.agent} size="sm" />}
            label={<span>{name}</span>}
            title={`${name} · ${sessions}\nShow them as one conversation, each line under its session`}
            selected={chosen}
            onSelect={() => onPlace({ stream: chosen ? place.stream : stream, session: null, agent: chosen ? null : p.agent, group: chosen ? null : b.id })}
            end={
              <>
                <span className="team-rail-state" title={sessions}>
                  {p.sessions.length}
                  <span className="sr-only"> sessions</span>
                </span>
                {!tree.searching && (
                  <PressIcon
                    size="sm"
                    label={folded.has(fold) ? `Show ${name} sessions` : `Hide ${name} sessions`}
                    icon={folded.has(fold) ? <ChevronRightIcon /> : <ChevronDownIcon />}
                    aria-expanded={!folded.has(fold)}
                    subject={`fold:${fold}`}
                    onPress={() => setFolded(folded.has(fold) ? new Set([...folded].filter((f) => f !== fold)) : new Set([...folded, fold]))}
                  />
                )}
              </>
            }
          />
          {(tree.searching || !folded.has(fold)) && rows.length > 0 && (
            <div className="team-rail-sessions" role="group" aria-label={`${name} sessions in ${b.name}`}>
              {rows}
            </div>
          )}
        </div>
      );
    });
  };
  const more = (b: NavBranch) =>
    rest(b) > 0 && (
      <PressButton size="sm" variant="quiet" subject={b.id} onPress={() => showWhole(new Set([...whole, b.id]))}>
        {`Show ${rest(b)} more`}
      </PressButton>
    );

  // Where some rows fold and one doesn't, the fold's place is kept on it: what stands before it is in one line down the column.
  const foldSlot = !tree.searching && tree.workstreams.some((b) => b.count > 0) && <span className="team-rail-nofold" aria-hidden="true" />;
  const stands = (note: string, tasks: { done: number; total: number }) => {
    const short = standing(note, tasks);
    return (
      short && (
        <span className="team-rail-state" title={note}>
          {short}
        </span>
      )
    );
  };

  return (
    <aside className="team-rail" aria-label="Project navigation">
      {/* The project, the search and the way out stand still: only what is under them scrolls. */}
      <div className="team-rail-head">
        <div className="team-rail-top">
          {projects.length > 1 ? (
            <Select label="Project" value={project.id} onChange={(e) => onProject(e.target.value)}>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.on === false ? `${p.name} · Team off` : p.name}
                </option>
              ))}
            </Select>
          ) : (
            <div className="team-rail-project">
              <span className="team-rail-label">Project</span>
              <b>{project.name}</b>
            </div>
          )}
          {onClose && <PressIcon label="Close" icon={<CloseIcon />} subject="rail-close" onPress={onClose} />}
        </div>
        {organize}
        {(roster.workstreams.length + roster.sessions.length >= SEARCH_FROM || tree.searching) && (
          <TextField
            label="Search workstreams and sessions"
            type="search"
            placeholder="Workstream, agent, session or id"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        )}
      </div>
      <div className="team-rail-body">
        <nav className="team-rail-part" aria-labelledby={streams}>
          <div className="team-rail-title">
            <h2 id={streams}>Workstreams</h2>
            {onNewStream && <PressIcon size="sm" label="New workstream" icon={<PlusIcon />} subject="new-stream" onPress={onNewStream} />}
          </div>
          {!tree.searching && (
            <ListRow
              mark={<span className="team-hash">#</span>}
              label={<span>All workstreams</span>}
              title={roster.all.note || undefined}
              selected={all}
              onSelect={() => onPlace({ stream: null, session: null })}
              end={
                <>
                  {stands(roster.all.note, roster.all)}
                  {roster.all.needs > 0 && <Badge tone="warning">{roster.all.needs}</Badge>}
                  {foldSlot}
                </>
              }
            />
          )}
          {tree.workstreams.map((b) => {
            const w = b.workstream;
            if (!w) return null;
            const open = branchOpen(b, at);
            const note = streamNote(w);
            return (
              <div key={b.id} className="team-rail-group" data-stream={b.id}>
                <div className="team-rail-stream">
                  <ListRow
                    mark={w.tasks.total ? <ProgressRing value={w.tasks.done} max={w.tasks.total} /> : <span className="team-hash">#</span>}
                    label={<span>{w.name}</span>}
                    title={[note, w.purpose].filter(Boolean).join("\n") || undefined}
                    selected={place.stream === w.id && place.session === null && !place.agent}
                    onSelect={() => onPlace({ stream: place.stream === w.id && place.session === null && !place.agent ? null : w.id, session: null })}
                    end={
                      <>
                        {stands(note, w.tasks)}
                        {w.needs > 0 && <Badge tone="warning">{w.needs}</Badge>}
                        {b.count > 0 && !tree.searching ? (
                          <PressIcon
                            size="sm"
                            label={open ? `Hide the sessions of ${w.name}` : `Show the ${b.count === 1 ? "session" : `${b.count} sessions`} of ${w.name}`}
                            icon={open ? <ChevronDownIcon /> : <ChevronRightIcon />}
                            aria-expanded={open}
                            subject={`fold:${b.id}:${open}`}
                            onPress={() => setPressed(new Map([...pressed, [b.id, !open]]))}
                          />
                        ) : (
                          foldSlot
                        )}
                      </>
                    }
                  />
                </div>
                {open && b.listed > 0 && (
                  <div className="team-rail-sessions" role="group" aria-label={`Sessions in ${w.name}`}>
                    {sessionsOf(b)}
                    {more(b)}
                  </div>
                )}
              </div>
            );
          })}
        </nav>
        {tree.others.map((b) => (
          <section key={b.id} className="team-rail-part team-rail-group" aria-label={b.name}>
            <h3>{b.name}</h3>
            {sessionsOf(b)}
            {more(b)}
          </section>
        ))}
        {tree.searching && tree.found === 0 && <EmptyState>No workstream or session matches.</EmptyState>}
        {!tree.searching && roster.sessions.length === 0 && (
          <p className="team-meta team-rail-empty">No session has a part here yet. Choose a leader to begin.</p>
        )}
        {onRead && roster.workstreams.length > 0 && (
          <div className="team-rail-foot">
            <PressButton size="sm" variant="quiet" subject="read" onPress={onRead}>
              What leaders can read
            </PressButton>
          </div>
        )}
      </div>
    </aside>
  );
}
