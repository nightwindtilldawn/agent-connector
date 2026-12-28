// Workstreams open their own threads. Under each, sessions are listed by agent: workstream, then agent, then session.
// An agent's row shows its sessions' Team activity as one conversation. Agent rows open the native history in the Workbench.
// A separate action keeps the session's Team activity filter. The rail draws a Roster
// (web/src/team-room.ts), whose shape a later organization answer can fill without this column changing.
import { type ReactNode, useId, useState } from "react";
import type { RoomPlace } from "./team-room.ts";
import { presenceName, type Roster, type RosterSession } from "./team-roster.ts";
import { PressButton, PressIcon, SessionName } from "./TeamParts.tsx";
import { Avatar, Badge, ChevronDownIcon, ChevronRightIcon, type DotTone, LeaderIcon, ListRow, ListIcon, PlusIcon, ProgressRing, Select } from "./ui/index.ts";

const DOT: Record<Roster["sessions"][number]["state"], DotTone> = { running: "success", silent: "off", open: "info", closed: "off", unknown: "off" };

const GROUP_SHOWN = 8;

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
  headed = false,
  agentName = (agent) => agent,
}: {
  roster: Roster;
  /** Sessions are organized here: the workstream they are in is named also where everybody is in one, and long groups begin short. */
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
}) {
  const streams = useId();
  const agents = useId();
  const all = place.stream === null && place.session === null;
  // A project can have hundreds of past sessions: a group begins with the first of them, and the rest is a press away.
  const [whole, showWhole] = useState<ReadonlySet<string>>(new Set());
  // An agent's sessions in a group are shown until the owner folds them. Kept for the visit.
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const streamName = (id: string) => roster.workstreams.find((w) => w.id === id)?.name ?? id;
  // Without organization the column has the few sessions with a part, all of them shown.
  const rest = (g: Roster["groups"][number]) => (headed && !whole.has(g.id) ? Math.max(0, g.sessions.length - GROUP_SHOWN) : 0);
  const does = (s: RosterSession) => [s.role, s.activity, ...s.also.map((a) => `also in ${streamName(a.workstream)}`)].filter(Boolean).join(" · ");
  return (
    <aside className="team-rail" aria-label="Team organization">
      <div className="team-rail-head">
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
        {organize}
      </div>
      <nav className="team-rail-part" aria-labelledby={streams}>
        <div className="team-rail-title">
          <h2 id={streams}>Workstreams</h2>
          {onNewStream && <PressIcon size="sm" label="New workstream" icon={<PlusIcon />} subject="new-stream" onPress={onNewStream} />}
        </div>
        <ListRow
          mark={<span className="team-hash">#</span>}
          label={<span>All workstreams</span>}
          help={roster.all.note}
          selected={all}
          onSelect={() => onPlace({ stream: null, session: null })}
          end={roster.all.needs > 0 && <Badge tone="warning">{roster.all.needs}</Badge>}
        />
        {roster.workstreams.map((w) => (
          <ListRow
            key={w.id}
            mark={w.tasks.total ? <ProgressRing value={w.tasks.done} max={w.tasks.total} /> : <span className="team-hash">#</span>}
            label={<span>{w.name}</span>}
            help={w.hiddenFromAgents ? `${w.note} · hidden from agents` : w.note}
            title={w.purpose || undefined}
            selected={place.stream === w.id}
            onSelect={() => onPlace({ stream: place.stream === w.id ? null : w.id, session: null })}
            end={w.needs > 0 && <Badge tone="warning">{w.needs}</Badge>}
          />
        ))}
      </nav>
      <section className="team-rail-part" aria-labelledby={agents}>
        <div className="team-rail-title">
          <h2 id={agents}>Agents</h2>
          <span className="team-meta">{roster.sessions.length}</span>
        </div>
        {roster.sessions.length === 0 && <p className="team-meta team-rail-empty">No session has a part here yet. Choose a leader to begin.</p>}
        {roster.groups.map((g) => (
          <div key={g.id} className="team-rail-group">
            {(roster.groups.length > 1 || (headed && roster.workstreams.some((w) => w.id === g.id))) && <h3>{g.name}</h3>}
            {g.providers.map((p) => {
              // Workstream, then agent, then session. An agent with several sessions here has a row of its own: it
              // opens their Team activity as one conversation, and folds them under it. One session alone is its own
              // row, as before: it already carries its agent's mark and name, and a row above it would say nothing more.
              const shown = p.sessions.filter((s) => g.sessions.indexOf(s) < g.sessions.length - rest(g));
              const rows = shown.map((s) => (
                <ListRow
                  key={s.session}
                  mark={<Avatar agent={s.agent} tone={DOT[s.state]} presence={presenceName(s.state)} />}
                  label={
                    <>
                      <SessionName label={s.label ?? s.name} mark={s.label === undefined ? null : s.mark} />
                      {s.leader && <LeaderIcon />}
                    </>
                  }
                  help={does(s)}
                  title={`${openSession ? "Open conversation · " : ""}${s.name}\n${headed ? does(s) : `${s.role} · ${s.activity}`}`}
                  selected={place.session === s.session}
                  onSelect={() => (openSession ? openSession(s.session) : onPlace({ stream: null, session: place.session === s.session ? null : s.session }))}
                  end={
                    openSession && (
                      <PressIcon
                        size="sm"
                        label={`Filter Team activity for ${s.name}`}
                        icon={<ListIcon />}
                        subject={`activity:${s.session}`}
                        onPress={() => onPlace({ stream: null, session: place.session === s.session ? null : s.session })}
                      />
                    )
                  }
                />
              ));
              if (p.sessions.length < 2) return rows;
              const fold = `${g.id}\n${p.agent}`;
              const stream = roster.workstreams.some((w) => w.id === g.id) ? g.id : null;
              // Its group goes with it: "Whole project" and "Not organized yet" are both no workstream, and an agent's
              // row in one of them is not the other's.
              const chosen = place.session === null && place.agent === p.agent && place.stream === stream && place.group === g.id;
              const name = agentName(p.agent);
              const sessions = `${p.sessions.length} sessions`;
              return (
                <div key={p.agent} className="team-rail-provider">
                  <ListRow
                    mark={<Avatar agent={p.agent} size="sm" />}
                    label={<span>{name}</span>}
                    help={sessions}
                    title={`${name} · ${sessions}\nShow their Team activity as one conversation, each line under its session`}
                    selected={chosen}
                    onSelect={() =>
                      onPlace({ stream: chosen ? place.stream : stream, session: null, agent: chosen ? null : p.agent, group: chosen ? null : g.id })
                    }
                    end={
                      <PressIcon
                        size="sm"
                        label={folded.has(fold) ? `Show ${name} sessions` : `Hide ${name} sessions`}
                        icon={folded.has(fold) ? <ChevronRightIcon /> : <ChevronDownIcon />}
                        subject={`fold:${fold}`}
                        onPress={() => setFolded(folded.has(fold) ? new Set([...folded].filter((f) => f !== fold)) : new Set([...folded, fold]))}
                      />
                    }
                  />
                  {!folded.has(fold) && rows.length > 0 && (
                    <div className="team-rail-sessions" role="group" aria-label={`${name} sessions in ${g.name}`}>
                      {rows}
                    </div>
                  )}
                </div>
              );
            })}
            {rest(g) > 0 && (
              <PressButton size="sm" variant="quiet" subject={g.id} onPress={() => showWhole(new Set([...whole, g.id]))}>
                {`Show ${rest(g)} more`}
              </PressButton>
            )}
          </div>
        ))}
      </section>
      {onRead && roster.workstreams.length > 0 && (
        <div className="team-rail-foot">
          <PressButton size="sm" variant="quiet" subject="read" onPress={onRead}>
            What leaders can read
          </PressButton>
        </div>
      )}
    </aside>
  );
}
