// The owner's designations in one project (docs/working-state-teams.md §2): which session holds which role, when it
// was last seen, and whether it can act yet. A designation is a grant of fixed working-state actions to that one
// session; it gives no other access and never passes to another session. Everything shown, role names included, is
// what the engine stored: this page decides nothing, and the engine checks every designation the owner asks for.
//
// The picker offers first the sessions the engine itself places in the project now. That list can't be complete (an
// agent may not list its sessions, or only its recent ones), so the owner can also choose any other session the
// workbench knows, or enter a session's key: the engine checks whichever is named when it is designated.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AgentWriteMode, Board, DesignationCandidate, DesignationView } from "../../src/api-types.ts";
import { api, type Session, timeAgo } from "./api.ts";
import { afterGrant, changeRole, CHECKED_WHEN_NAMED, otherSessions, roleSession, rolesFor, type RoleDraft, type RoleResult } from "./roles-view.ts";
import { providerName } from "./settingsParts.tsx";
import { shortIds } from "./short-ids.ts";
import { watchQuery } from "./watchQuery.ts";
import { Button, Notice, Select, TextField } from "./ui/index.ts";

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

export function CandidateOptions({
  candidates,
  named,
  failed = false,
}: {
  candidates: DesignationCandidate[] | null;
  named: (key: string, title: string | null, agent: string) => string;
  failed?: boolean;
}) {
  return (
    <optgroup label={failed ? "In this project now (couldn’t be loaded)" : candidates === null ? "In this project now (loading…)" : "In this project now"}>
      {(candidates ?? []).map((c) => (
        <option key={c.session} value={c.session} title={c.session}>
          {named(c.session, c.title, c.agent)}
        </option>
      ))}
      {candidates?.length === 0 && <option disabled>No session listed here now</option>}
    </optgroup>
  );
}
export function BoardRoles({
  project,
  mode,
  board,
  sessions,
  changes,
}: {
  project: string;
  mode: AgentWriteMode;
  board: Board;
  /** The workbench's session list: names the sessions that hold a role, and is the picker's second group. */
  sessions: Session[];
  changes: EventTarget;
}) {
  const [open, setOpen] = useState(false);
  /** The session chosen from the list, or the key entered by hand: one or the other. */
  const [draft, edit] = useState<RoleDraft>({ project, picked: "", typed: "", role: "" });
  const { picked, typed, role } = draft;
  const [pending, setPending] = useState<string>();
  const writing = useRef(false);
  const [feedback, report] = useState<{ removal?: string; title: string; result: RoleResult }>();
  const heading = useRef<HTMLElement>(null);
  const form = useRef<HTMLFormElement>(null);
  const outcome = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Keep a refusal next to the action even when it was at the bottom of the scrolled inspector.
    const target = outcome.current;
    if (!feedback || !target || !open) return;
    const active = document.activeElement;
    if (!active || !heading.current?.parentElement?.contains(active)) return;
    target.scrollIntoView({ block: "nearest" });
    active.scrollIntoView({ block: "nearest" });
  }, [feedback, open]);
  /** The sessions the engine places in this project now; null until it has answered. */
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
  const placed = new Set((candidates ?? []).map((c) => c.session));
  const others = otherSessions(sessions, placed);
  const offered = new Set([...placed, ...others.map((s) => s.key)]);
  // A session picked earlier that is no longer in the list is not designated: the choice is dropped.
  const stillOffered = offering && offered.has(picked);
  const session = roleSession(draft, offered);
  const byKey = new Map(sessions.map((s) => [s.key, s]));
  const mine = board.designations.filter((d) => d.project === project);
  const live = mine.filter((d) => d.state === "live");
  const ended = mine.filter((d) => d.state !== "live");
  const short = shortIds([...offered, ...mine.map((d) => d.session)]);
  const named = (key: string, title: string | null | undefined, agent: string) => `${title || "Untitled session"} · ${providerName(agent)} · ${short(key)}`;
  /** A session that holds or held a role, by what the workbench knows of it now. */
  const holderName = (key: string) => {
    const s = byKey.get(key);
    return s ? named(key, s.title, s.agent) : `A session not in the list now · ${short(key)}`;
  };
  // Only the roles this project can have now. One chosen earlier that it no longer can have (the owner turned Team off
  // since) is not given: the choice reads as none.
  const roles = rolesFor(board, project);
  const chosenRole = roles.find((r) => r.id === role);
  if ((picked && offering && !stillOffered) || (role && !chosenRole)) edit({ ...draft, role: chosenRole?.id ?? "", picked: stillOffered ? picked : "" });
  // An exclusive role's actions have one holder in a project: giving it ends every live role here that grants one of
  // them, whichever session holds it. (The same session's same role is refused instead, so it isn't listed.)
  const replaced = chosenRole?.exclusive
    ? live.filter((d) => d.actions.some((a) => chosenRole.actions.includes(a.action)) && !(d.session === session && d.role === chosenRole.id))
    : [];
  // Role decisions have one local outcome. The general Workbench action would also move every pane
  // and close whichever dialog happened to be open by the time the engine answered.
  const give = { project: draft.project, session, role };
  const ready = chosenRole && session && offering && draft.project === project;
  async function save(remove?: DesignationView) {
    if (writing.current || (!remove && !ready)) return;
    writing.current = true;
    setPending(remove?.id ?? "give");
    report(undefined);
    const result = remove
      ? await changeRole("ended", () => api.removeDesignation(remove.id))
      : await changeRole("live", () => api.designate(give.project, give.session, give.role));
    const label = remove?.label ?? chosenRole?.label ?? role;
    const key = remove?.session ?? session;
    const name = providerName(key.split(":")[0]) + " · " + short(key);
    if (remove) {
      if (result.applied && (document.activeElement === document.body || document.activeElement?.getAttribute("data-removing") === remove.id))
        heading.current?.focus();
    } else {
      if (result.applied && document.activeElement === form.current?.querySelector("[type=submit]"))
        form.current?.querySelector<HTMLElement>("[name=role]")?.focus();
      edit((current) => afterGrant(current, draft, result));
    }
    const message = remove ? (result.applied ? "removed from" : "not removed from") : result.applied ? "given to" : "not given to";
    report({ title: label + " " + message + " " + name, result, removal: remove?.id });
    setPending(undefined);
    writing.current = false;
    changes.dispatchEvent(new Event("change"));
  }
  const notice = feedback && (
    <div ref={outcome} className="roleOutcome">
      <Notice title={feedback.title} tone={feedback.result.applied ? "success" : "danger"}>
        {!feedback.result.applied && feedback.result.reason}
      </Notice>
    </div>
  );
  const refusedRemoval = feedback?.removal && !feedback.result.applied && live.some((d) => d.id === feedback.removal) ? feedback.removal : null;
  return (
    <details className="board-roles" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary ref={heading}>
        Project roles <span className="muted">{live.length} live</span>
      </summary>
      {feedback && !refusedRemoval && (feedback.removal || mode === "off") && notice}
      <p className="board-meta muted">
        A role grants its session specific task actions across this project. It belongs to that one session and never passes to another.
      </p>
      {live.length === 0 && <p className="board-meta">No session has a role here.</p>}
      <ul className="board-reported">
        {live.map((d) => {
          const note = cantActNote(d);
          return (
            <li key={d.id}>
              <strong>{d.label}</strong>: <span title={d.session}>{holderName(d.session)}</span>
              <span className="muted">
                {" "}
                · designated {timeAgo(d.createdAt)}
                {d.lastSeenAt !== null && ` · last seen ${timeAgo(d.lastSeenAt)}`}
              </span>
              {note && <div className="board-role-note">{note}</div>}
              <div className="board-actions">
                <Button
                  size="sm"
                  variant="danger-quiet"
                  subject={JSON.stringify(["remove", project, d.id])}
                  data-removing={d.id}
                  busy={pending === d.id}
                  disabled={!!pending && pending !== d.id}
                  onClick={() => void save(d)}
                >
                  Remove role
                </Button>
              </div>
              {refusedRemoval === d.id && notice}
            </li>
          );
        })}
      </ul>
      {mode === "off" ? (
        <p className="board-meta">Agents are Off in this project. Set it to Ask or Allow before you give a session a role.</p>
      ) : (
        <form
          ref={form}
          className="board-role-form"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <Select label="Session" name="session" value={stillOffered ? picked : ""} onChange={(e) => edit({ ...draft, picked: e.target.value, typed: "" })}>
            <option value="">Choose a session…</option>
            <CandidateOptions
              candidates={candidates}
              // The name the rest of the panel uses. The engine's own only for a session the workbench doesn't list.
              named={(key, title, agent) => named(key, byKey.get(key)?.title || title, agent)}
              failed={failed}
            />
            {others.length > 0 && (
              <optgroup label="Other sessions (checked when you give the role)">
                {others.map((s) => (
                  <option key={s.key} value={s.key} title={s.key}>
                    {named(s.key, s.title, s.agent)}
                  </option>
                ))}
              </optgroup>
            )}
          </Select>
          <TextField
            label="Or its key"
            name="sessionKey"
            value={typed}
            error={typed.trim() && !session ? "Enter the key as agent:session id, for example claude:0a1b2c3d." : undefined}
            onChange={(e) => edit({ ...draft, typed: e.target.value, picked: "" })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.repeat || e.nativeEvent.isComposing)) e.preventDefault();
            }}
            placeholder="agent:session id"
            spellCheck={false}
          />
          <Select label="Role" name="role" value={chosenRole?.id ?? ""} onChange={(e) => edit({ ...draft, role: e.target.value })}>
            <option value="">Choose a role…</option>
            {roles.map((r) => (
              <option key={r.id} value={r.id} title={r.summary}>
                {r.label}
              </option>
            ))}
          </Select>
          <Button
            type="submit"
            variant="primary"
            subject={JSON.stringify(["give", give, replaced.map((d) => d.id)])}
            busy={pending === "give"}
            disabled={!ready || (!!pending && pending !== "give")}
          >
            Give role
          </Button>
          {!feedback?.removal && notice}
          {session && !placed.has(session) && (
            <span className="board-meta">Agent Connector checks this session when you give the role: {CHECKED_WHEN_NAMED}</span>
          )}
          {chosenRole && (
            <span className="board-meta muted">
              {chosenRole.summary}
              {replaced.length > 0 && " This ends: "}
              {replaced.map((d, i) => (
                <span key={d.id} title={d.session}>
                  {i > 0 && "; "}
                  {d.label}, held by {holderName(d.session)}
                </span>
              ))}
              {replaced.length > 0 && "."}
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
                {d.label}: <span title={d.session}>{holderName(d.session)}</span>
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
