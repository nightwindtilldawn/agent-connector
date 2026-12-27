import { DetailRow } from "./PolicyRow.tsx";
import { ProjectAssignment } from "./ProjectAssignment.tsx";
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
import {
  roleEndEffects,
  afterGrant,
  changeRole,
  CHECKED_WHEN_NAMED,
  otherSessions,
  roleSession,
  rolesFor,
  type RoleDraft,
  type RoleResult,
} from "./roles-view.ts";
import { providerName } from "./settingsParts.tsx";
import { shortIds } from "./short-ids.ts";
import { watchQuery } from "./watchQuery.ts";
import { Button, InfoHelp, Dialog, Notice, Select, TextField } from "./ui/index.ts";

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
  openSession,
}: {
  project: string;
  mode: AgentWriteMode;
  board: Board;
  /** The workbench's session list: names the sessions that hold a role, and is the picker's second group. */
  sessions: Session[];
  changes: EventTarget;
  openSession?: (key: string) => void;
}) {
  const [open, setOpen] = useState(false);
  /** The session chosen from the list, or the key entered by hand: one or the other. */
  const [draft, edit] = useState<RoleDraft>({ project, picked: "", typed: "", role: "" });
  const { picked, typed, role } = draft;
  const [pending, setPending] = useState<string>();
  const writing = useRef(false);
  const [feedback, report] = useState<{ removal?: string; title: string; result: RoleResult }>();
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
  const [assign, setAssign] = useState(false);
  const [review, inspect] = useState<string>();
  const [removing, target] = useState<DesignationView>();
  const cancel = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const assignButton = useRef<HTMLButtonElement>(null);
  const done = useRef<HTMLButtonElement>(null);
  const focusNext = useRef<number | null>(null);
  const signature = (d: DesignationView) => JSON.stringify([d.project, d.id, d.session, d.role, d.label, d.actions.map((a) => a.action).sort()]);
  const exact = removing && live.some((d) => signature(d) === signature(removing));
  const grant = JSON.stringify([give, mode, chosenRole, placed.has(session), replaced.map(signature).sort()]);
  const canGive = ready && review === grant;
  useLayoutEffect(() => {
    if (!open || removing || focusNext.current === null) return;
    const buttons = list.current?.querySelectorAll<HTMLButtonElement>(".assignment-more:not(:disabled)");
    const nearby = buttons?.[Math.min(buttons.length - 1, focusNext.current)];
    focusNext.current = null;
    (nearby ?? (mode === "off" ? done : assignButton).current)?.focus();
  }, [open, removing, mode]);
  function dismiss() {
    if (writing.current) return;
    if (!exact) focusNext.current = 0;
    target(undefined);
    report(undefined);
  }
  async function save(remove?: DesignationView) {
    if (writing.current || (remove ? !exact || remove !== removing : !canGive)) return;
    writing.current = true;
    setPending(remove?.id ?? "give");
    report(undefined);
    const index = remove ? live.findIndex((d) => d.id === remove.id) : 0;
    const result = remove
      ? await changeRole("ended", () => api.removeDesignation(remove.id))
      : await changeRole("live", () => api.designate(give.project, give.session, give.role));
    if (result.applied) {
      if (remove) {
        focusNext.current = index;
        target(undefined);
      } else {
        edit((current) => afterGrant(current, draft, result));
        setAssign(false);
        inspect(undefined);
      }
    }
    const message = remove ? (result.applied ? "removed from" : "not removed from") : result.applied ? "given to" : "not given to";
    report({ title: (remove?.label ?? chosenRole?.label ?? role) + " " + message + " " + holderName(remove?.session ?? session), result, removal: remove?.id });
    setPending(undefined);
    writing.current = false;
    changes.dispatchEvent(new Event("change"));
  }
  const notice = feedback && (
    <div className="roleOutcome">
      <Notice title={feedback.title} tone={feedback.result.applied ? "success" : "danger"}>
        {!feedback.result.applied && feedback.result.reason}
      </Notice>
    </div>
  );
  const back = () => {
    if (!writing.current) {
      report(undefined);
      if (review) inspect(undefined);
      else setAssign(false);
    }
  };
  return (
    <>
      <DetailRow label="Project roles" value={live.length + " assigned"} open={() => setOpen(true)} />
      <Dialog
        stepEscape
        open={open}
        title="Project roles"
        className="decision-sheet project-roles"
        titleHelp={
          <InfoHelp label="About project roles">
            A role grants specific task actions across this project to one session. It never passes to another session.
          </InfoHelp>
        }
        onClose={() => {
          if (!writing.current) setOpen(false);
        }}
        footer={
          <div className="decision-pair">
            <Button ref={done} onClick={() => setOpen(false)}>
              Done
            </Button>
            <Button
              ref={assignButton}
              wrap
              variant="primary"
              disabled={mode === "off" || !!pending}
              onClick={() => {
                report(undefined);
                setAssign(true);
              }}
            >
              Assign role
            </Button>
          </div>
        }
      >
        {!removing && !assign && notice}
        {mode === "off" && <Notice>Set Agent claims to Ask or Allow before assigning a role.</Notice>}
        <div className="assignment-list" ref={list}>
          {!live.length && <p>No session has a role here.</p>}
          {live.map((d) => (
            <ProjectAssignment
              key={signature(d)}
              role={d}
              session={byKey.get(d.session)}
              description={holderName(d.session)}
              disabled={!!pending || !!(feedback?.result.applied && feedback.removal === d.id)}
              warning={cantActNote(d)}
              open={
                openSession && byKey.has(d.session)
                  ? () => {
                      setOpen(false);
                      openSession(d.session);
                    }
                  : undefined
              }
              remove={() => {
                report(undefined);
                target(d);
              }}
            />
          ))}
        </div>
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

        {removing && (
          <Dialog
            stepEscape
            open
            title={"Remove " + removing.label.toLowerCase() + " role?"}
            onClose={dismiss}
            initialFocus={cancel}
            className="decision-sheet"
            footer={
              <div className="decision-pair">
                <Button ref={cancel} disabled={!!pending} onClick={dismiss}>
                  Cancel
                </Button>
                <Button wrap variant="danger" busy={!!pending} disabled={!exact} subject={signature(removing)} onClick={() => void save(removing)}>
                  Remove role
                </Button>
              </div>
            }
          >
            <strong>{holderName(removing.session)}</strong>
            <code>{removing.session}</code>
            <span className="decision-context">{project}</span>
            <p>
              This session loses the actions granted by its {removing.label} role across this project ({removing.actions.map((a) => a.action).join(", ")}).
              Other grants are unchanged.
            </p>
            <p>{roleEndEffects([removing])}</p>
            {!exact && <Notice tone="warning">This assignment changed or ended. Close this dialog and check the current roles.</Notice>}
            {notice}
          </Dialog>
        )}
        <Dialog
          stepEscape
          open={assign}
          title={review ? "Review assignment" : "Assign project role"}
          className="decision-sheet"
          onClose={back}
          footer={
            <div className="decision-pair">
              <Button disabled={!!pending} onClick={back}>
                {review ? "Back" : "Cancel"}
              </Button>
              {review ? (
                <Button key="give" wrap variant="primary" disabled={!canGive} busy={!!pending} subject={grant} onClick={() => void save()}>
                  Assign role
                </Button>
              ) : (
                <Button key="review" wrap variant="primary" disabled={!ready} subject={grant} onClick={() => inspect(grant)}>
                  Review assignment
                </Button>
              )}
            </div>
          }
        >
          <span className="decision-context">{project}</span>
          {review ? (
            canGive ? (
              <>
                <strong>
                  {chosenRole?.label} · {holderName(session)}
                </strong>
                <code>{session}</code>
              </>
            ) : (
              <Notice tone="warning">The session or role changed. Go back and review the assignment again.</Notice>
            )
          ) : (
            <div className="board-role-form">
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
            </div>
          )}
          {(!review || canGive) && (
            <>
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
            </>
          )}
          {replaced.length > 0 && (!review || canGive) && <Notice tone="warning">{roleEndEffects(replaced, chosenRole?.actions)}</Notice>}
          {assign && notice}
        </Dialog>
      </Dialog>
    </>
  );
}
