// The owner's designations in one project (docs/working-state-teams.md §2): which session holds which role, when it
// was last seen, and whether it can act yet. A designation is a grant of fixed working-state actions to that one
// session; it gives no other access and never passes to another session. Everything shown, role names included, is
// what the engine stored: this page decides nothing, and the engine checks every designation the owner asks for.
import { useState } from "react";
import type { AgentWriteMode, Board, DesignationView } from "../../src/api-types.ts";
import { api, type Session, timeAgo } from "./api.ts";
import { providerName } from "./settingsParts.tsx";

/** A folder path as text to compare: one separator, no trailing one, case ignored as Windows ignores it. */
const folder = (path: string) => path.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();

/**
 * Whether a session's folder is the project's or inside it, by whole components. Only what the picker offers: the
 * engine places the session itself when the owner designates it, and refuses one that isn't in the project.
 */
function inProject(session: Session, project: string): boolean {
  if (!session.cwd) return false;
  const [cwd, root] = [folder(session.cwd), folder(project)];
  return cwd === root || cwd.startsWith(root + "\\");
}

const sessionName = (key: string, sessions: Map<string, Session>) => {
  const s = sessions.get(key);
  return s ? `${s.title || "Untitled session"} · ${providerName(s.agent)}` : "A session not in the list now";
};

/** Why a live designation can't be used yet, as far as the engine has seen; null when it can, or nothing needs saying. */
function cantActNote(d: DesignationView): string | null {
  if (d.state !== "live") return null;
  const role = d.label.toLowerCase();
  if (d.lastTrust === null) return `Not seen since it was designated, so it isn't known yet whether it can act as ${role}.`;
  const blocked = d.actions.filter((a) => a.usable === false);
  // An action the engine no longer defines can't be used at any identity level; the rest wait for a stronger one.
  const retired = blocked.filter((a) => a.requires === null);
  const waiting = blocked.filter((a) => a.requires !== null);
  const notes = [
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
  act,
}: {
  project: string;
  mode: AgentWriteMode;
  board: Board;
  sessions: Session[];
  act: (run: () => Promise<unknown>) => void;
}) {
  const [session, setSession] = useState("");
  const [role, setRole] = useState("");
  const byKey = new Map(sessions.map((s) => [s.key, s]));
  const mine = board.designations.filter((d) => d.project === project);
  const live = mine.filter((d) => d.state === "live");
  const ended = mine.filter((d) => d.state !== "live");
  // The sessions in this project's folder. Whether one can hold a role now is the engine's answer when it is asked.
  const offered = sessions.filter((s) => inProject(s, project));
  const chosenRole = board.roles.find((r) => r.id === role);
  const holder = chosenRole?.exclusive ? live.find((d) => d.role === chosenRole.id && d.session !== session) : undefined;
  return (
    <details className="board-roles">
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
            setSession("");
          }}
        >
          <label>
            Session{" "}
            <select value={session} onChange={(e) => setSession(e.target.value)}>
              <option value="">{offered.length ? "Choose a session…" : "No session in this project"}</option>
              {offered.map((s) => (
                <option key={s.key} value={s.key}>
                  {sessionName(s.key, byKey)}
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
