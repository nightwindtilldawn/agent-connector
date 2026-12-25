// The Team room's left column: the project, its workstreams, and the sessions in the team. A workstream or a session
// pressed here filters the one conversation; pressed again, the filter is lifted. It draws a `Roster`
// (web/src/team-room.ts), whose shape a later organization answer can fill without this column changing.
import { type ReactNode, useId } from "react";
import type { RoomPlace } from "./team-room.ts";
import { presenceName, type Roster } from "./team-roster.ts";
import { PressButton, PressIcon, SessionName } from "./TeamParts.tsx";
import { Avatar, Badge, type DotTone, LeaderIcon, ListRow, OpenIcon, PlusIcon, ProgressRing, Select } from "./ui/index.ts";

const DOT: Record<Roster["sessions"][number]["state"], DotTone> = { running: "success", open: "info", closed: "off", unknown: "off" };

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
}: {
  roster: Roster;
  place: RoomPlace;
  onPlace: (next: Pick<RoomPlace, "stream" | "session">) => void;
  project: { id: string; name: string };
  projects: ReadonlyArray<{ id: string; name: string }>;
  onProject: (id: string) => void;
  /** Opens a session's own, complete conversation. Left out where there is none to open. */
  openSession?: (session: string) => void;
  /** Left out where a workstream can't be created now. */
  onNewStream?: () => void;
  /** Opens what leaders can read of the workstreams. */
  onRead?: () => void;
  /** Room for one control of the session-organization work, in the column's header. */
  organize?: ReactNode;
}) {
  const streams = useId();
  const agents = useId();
  const all = place.stream === null && place.session === null;
  const streamName = (id: string) => roster.workstreams.find((w) => w.id === id)?.name ?? id;
  return (
    <aside className="team-rail" aria-label="Team organization">
      <div className="team-rail-head">
        {projects.length > 1 ? (
          <Select label="Project" value={project.id} onChange={(e) => onProject(e.target.value)}>
            {projects.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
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
            {roster.groups.length > 1 && <h3>{g.name}</h3>}
            {g.sessions.map((s) => (
              <ListRow
                key={s.session}
                mark={<Avatar agent={s.agent} tone={DOT[s.state]} presence={presenceName(s.state)} />}
                label={
                  <>
                    <SessionName label={s.label ?? s.name} mark={s.label === undefined ? null : s.mark} />
                    {s.leader && <LeaderIcon />}
                  </>
                }
                help={[s.role, s.activity, ...s.also.map((a) => `also in ${streamName(a.workstream)}`)].filter(Boolean).join(" · ")}
                title={`${s.name}\n${s.role} · ${s.activity}`}
                selected={place.session === s.session}
                onSelect={() => onPlace({ stream: null, session: place.session === s.session ? null : s.session })}
                end={
                  openSession && (
                    <PressIcon
                      size="sm"
                      label={`Open ${s.name}'s own conversation`}
                      icon={<OpenIcon />}
                      subject={`open:${s.session}`}
                      onPress={() => openSession(s.session)}
                    />
                  )
                }
              />
            ))}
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
