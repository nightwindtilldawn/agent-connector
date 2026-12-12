// The owner's designations in one project (docs/working-state-teams.md §2): which session holds which role, when it
// was last seen, and whether it can act yet. A designation is a grant of fixed working-state actions to that one
// session; it gives no other access and never passes to another session. Everything shown, role names included, is
// what the engine stored: this page decides nothing, and the engine checks every designation the owner asks for.
// The sessions offered for a role are the ones the engine itself places in the project now.
import { useEffect, useState } from "react";
import type { AgentWriteMode, Board, DesignationCandidate, DesignationView } from "../../src/api-types.ts";
import { api, type Session, timeAgo } from "./api.ts";
import { providerName } from "./settingsParts.tsx";
import { watchQuery } from "./watchQuery.ts";

/** The start of a session's own id, enough to tell two sessions with one title apart. */
const shortId = (key: string) => key.slice(key.indexOf(":") + 1, key.indexOf(":") + 9);

const sessionName = (key: string, sessions: Map<string, Session>) => {
  const s = sessions.get(key);
  return s ? `${s.title || "Untitled session"} · ${providerName(s.agent)}` : "A session not in the list now";
};

/** Why a live designation can't be used yet, as far as the engine has seen; null when it can, or nothing needs saying. */
function cantActNote(d: DesignationView): string | null {
  if (d.state !== "live") return null;
  const role = d.label.toLowerCase();
  const blocked = d.actions.filter((a) => a.usable === false);
  // An action the engine doesn't define, or a grant it can't read, can't be used at any identity level; the rest
  // wait for a stronger one.
  const retired = blocked.filter((a) => a.requires === null);
  const waiting = blocked.filter((a) => a.requires !== null);
  const notes = [
    d.actions.some((a) => a.usable === null) && `Not seen since it was designated, so it isn't known yet whether it can act as ${role}.`,
    waiting.length > 0 &&
      `Can't act as ${role} yet: its identity is at ${d.lastTrust} level (${waiting.map((a) => `${a.action} needs ${a.requires}`).join(", ")}).`,
    retired.length > 0 && `No longer available: ${retired.map((a) => a.action).join(", ")}.`,
  ].filter(Boolean);
  return notes.length > 0 ? notes.join(" ") : null;
}

export function BoardRoles({
  project,
  mode,
  board,
  sessions,
  changes,
  act,
}: {
  project: string;
  mode: AgentWriteMode;
  board: Board;
  /** The workbench's session list, only to name the sessions that hold a role. */
  sessions: Session[];
  changes: EventTarget;
  act: (run: () => Promise<unknown>) => void;
}) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState("");
  const [role, setRole] = useState("");
  /** The sessions the engine would let the owner designate here now; null until it has answered. */
  const [candidates, setCandidates] = useState<DesignationCandidate[] | null>(null);
  const [failed, setFailed] = useState(false);
  const offering = open && mode !== "off";
  useEffect(() => {
    if (!offering) return;
    return watchQuery(
      changes,
      (signal) => api.designationCandidates(project, signal),
      (result) => {
        setCandidates(result.candidates);
        setFailed(false);
      },
      () => {
        setCandidates(null);
        setFailed(true);
      },
    );
  }, [changes, project, offering]);
  // A session picked earlier that the engine no longer offers is not designated: the choice is dropped.
  const session = offering && candidates?.some((c) => c.session === picked) ? picked : "";
  useEffect(() => {
    if (picked && candidates && !candidates.some((c) => c.session === picked)) setPicked("");
  }, [picked, candidates]);
  const byKey = new Map(sessions.map((s) => [s.key, s]));
  const mine = board.designations.filter((d) => d.project === project);
  const live = mine.filter((d) => d.state === "live");
  const ended = mine.filter((d) => d.state !== "live");
  const chosenRole = board.roles.find((r) => r.id === role);
  const holder = chosenRole?.exclusive ? live.find((d) => d.role === chosenRole.id && d.session !== session) : undefined;
  return (
    <details className="board-roles" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        Roles in <code>{project}</code> <span className="muted">{live.length}</span>
      </summary>
      <p className="board-meta muted">
        A role grants its session a fixed set of planning-board actions, and nothing else. It belongs to that one session and never passes to another.
      </p>
      {live.length === 0 && <p className="board-meta">No session has a role here.</p>}
      <ul className="board-reported">
        {live.map((d) => {
          const note = cantActNote(d);
          return (
            <li key={d.id}>
              <strong>{d.label}</strong>: {sessionName(d.session, byKey)} <code>{d.session}</code>
              <span className="muted">
                {" "}
                · designated {timeAgo(d.createdAt)}
                {d.lastSeenAt !== null && ` · last seen ${timeAgo(d.lastSeenAt)}`}
              </span>
              {note && <div className="board-role-note">{note}</div>}
              <div className="board-actions">
                <button type="button" className="set-button" onClick={() => act(() => api.removeDesignation(d.id))}>
                  Remove role
                </button>
              </div>
            </li>
          );
        })}
      </ul>
      {mode === "off" ? (
        <p className="board-meta">Agents are Off in this project. Set it to Ask or Allow before you give a session a role.</p>
      ) : (
        <form
          className="board-role-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!session || !role) return;
            act(() => api.designate(project, session, role));
            setPicked("");
          }}
        >
          <label>
            Session{" "}
            <select value={session} onChange={(e) => setPicked(e.target.value)}>
              <option value="">
                {failed
                  ? "Couldn’t load this project’s sessions"
                  : candidates === null
                    ? "Loading sessions…"
                    : candidates.length
                      ? "Choose a session…"
                      : "No session in this project now"}
              </option>
              {(candidates ?? []).map((c) => (
                <option key={c.session} value={c.session}>
                  {`${c.title || "Untitled session"} · ${providerName(c.agent)} · ${shortId(c.session)}`}
                </option>
              ))}
            </select>
          </label>
          <label>
            Role{" "}
            <select value={role} onChange={(e) => setRole(e.target.value)}>
              <option value="">Choose a role…</option>
              {board.roles.map((r) => (
                <option key={r.id} value={r.id} title={r.summary}>
                  {r.label}
                </option>
              ))}
            </select>
          </label>
          <button type="submit" className="set-button" disabled={!session || !role}>
            Give role
          </button>
          {chosenRole && (
            <span className="board-meta muted">
              {chosenRole.summary}
              {holder && ` This ends the role ${sessionName(holder.session, byKey)} holds now.`}
            </span>
          )}
        </form>
      )}
      {ended.length > 0 && (
        <details>
          <summary>Earlier roles ({ended.length})</summary>
          <ul className="board-reported">
            {ended.map((d) => (
              <li key={d.id}>
                {d.label}: {sessionName(d.session, byKey)} <code>{d.session}</code>
                <span className="muted">
                  {" "}
                  · ended ({(d.reason ?? "").replace("-", " ")}) {timeAgo(d.endedAt)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </details>
  );
}
