import { useState } from "react";
import type { Board, ScopeSummary, ScopeRequest, DesignationCandidate } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { CandidateOptions } from "./BoardRoles.tsx";
import { rolesFor } from "./roles-view.ts";

type Stream = { id: string; project: string; name: string; state: string };
const actions = { delegate: "Change delegation", grant: "Assign role", remove: "Remove role", suspend: "Suspend scope" };
export function ScopeControls({
  board,
  project,
  streams,
  task,
  scope,
  identity,
  inspect,
  refresh,
}: {
  board: Board;
  project: string;
  streams: Stream[];
  task?: string;
  scope?: string;
  identity: (key: string) => string;
  inspect: (task: string) => void;
  refresh: () => void;
}) {
  const [preview, set] = useState<ScopeSummary>();
  const [notice, say] = useState("");
  const [busy, wait] = useState(false);
  const [candidates, list] = useState<DesignationCandidate[] | null>(null);
  const [choosing, show] = useState(false);
  const [session, choose] = useState("");
  const [role, select] = useState("");
  const [dest, target] = useState<string>();
  const data = board.roleScopes;
  if (!data || !project) return null;
  const current = data.tasks.find((x) => x.task === task);
  const effective = current?.scope ?? scope ?? "";
  const name = (id: string) => (id ? (streams.find((x) => x.project === project && x.id === id)?.name ?? "Unavailable workstream") : "Project");
  const grants = data.grants.filter((g) => g.project === project && g.scope === effective);
  const delegated = data.tasks.filter((x) => x.scope === effective);
  const options = streams.filter((x) => x.project === project && x.state === "active");
  const enabled = board.projects.some((p) => p.project === project && p.mode !== "off");
  // Only the roles this project can have now; one chosen earlier that it no longer can have reads as none.
  const roles = rolesFor(board, project);
  const chosenRole = roles.find((r) => r.id === role);
  // `identity` gives a session's Workbench name with its key, or only the key when the Workbench doesn't list it.
  const label = (key: string, title: string | null, agent: string) => {
    const known = identity(key);
    return (known !== key ? known : title ? title + " · " + key : key) + " · " + agent;
  };
  const history = data.ended.filter((d) => d.project === project && d.scope === scope);
  const unavailable = delegated.filter((x) => x.suspended || !x.verified);
  const stale = (e: unknown) => say(e instanceof Error ? e.message : "Check the current scope before trying again.");
  async function run(request?: ScopeRequest) {
    if (busy) return;
    wait(true);
    say("");
    try {
      if (request) set((await api.previewScope(request)).result);
      else if (preview) {
        set(undefined);
        await api.applyScope(preview.token);
        say("Updated. Session and task placement stayed the same.");
        show(false);
        choose("");
        select("");
        target(undefined);
      }
    } catch (e) {
      stale(e);
    } finally {
      wait(false);
      if (!request) refresh();
    }
  }
  async function picker() {
    show(true);
    wait(true);
    say("");
    try {
      const result = await api.designationCandidates(project);
      if (result.project === project) list(result.candidates);
    } catch (e) {
      show(false);
      stale(e);
    } finally {
      wait(false);
    }
  }
  function link(id: string) {
    return (
      <button type="button" className="wb-btn owner" key={id} onClick={() => inspect(id)}>
        {board.tasks.find((t) => t.id === id)?.title ?? id}
      </button>
    );
  }
  return (
    <details className="responsibilities">
      <summary>
        {task
          ? "Delegated to " + name(effective) + (current?.suspended ? " · Suspended" : current && !current.verified ? " · Unverified" : "")
          : "Workstream roles"}
      </summary>
      <div className="orgForm">
        <small>Only the delegated scope supplies the Leader and Reviewers. Moving a task or session does not change authority.</small>
        {notice && <p role="status">{notice}</p>}
        {busy && <p role="status">Checking…</p>}
        {preview ? (
          <section>
            <h3>
              {actions[preview.request.kind]} · {preview.name}
            </h3>
            <small>{project}</small>
            {preview.request.kind === "grant" && (
              <p>
                {preview.request.role} · {preview.request.session} · {preview.actions.join(", ")}
              </p>
            )}
            {preview.affected.map((d) => (
              <p key={d.id}>
                End {d.role} · {d.session} · {d.offers.length} open offers · {d.reviews.length} active reviews
              </p>
            ))}
            {preview.work.map((w) => (
              <div key={w.generation}>
                {w.title} · {w.task} · Rev {w.revision} · {name(w.from)}
                {w.open.length > 0 && <small> · {w.open.map((x) => x.kind).join(", ")}</small>}
                {preview.blocked && link(w.task)}
              </div>
            ))}
            {preview.blocked ? <p>Resolve active work in the task inspector before changing delegation.</p> : null}
            {preview.request.kind === "suspend" ? (
              <p>
                Ends grants and offers, closes requests and reviews, and makes pending proposals stale. Claims remain available for release or revocation.
                Restore requires fresh authorization.
              </p>
            ) : preview.request.kind === "delegate" ? (
              <p>Advances the task revision. Only the destination scope will apply.</p>
            ) : (
              <p>Removing a role ends its open work. Existing verdicts remain subject to current confirmation checks.</p>
            )}
            {!preview.blocked && (
              <button type="button" className="wb-btn primary" disabled={busy} onClick={() => void run()}>
                Confirm · {actions[preview.request.kind]}
              </button>
            )}
            <button type="button" className="wb-btn outline" disabled={busy} onClick={() => set(undefined)}>
              Cancel
            </button>
          </section>
        ) : task ? (
          <>
            <label>
              Delegate task
              <select value={dest ?? effective} disabled={busy} onChange={(e) => target(e.target.value)}>
                <option value="">Project</option>
                {options.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
                {effective && !options.some((o) => o.id === effective) && (
                  <option disabled value={effective}>
                    Archived · {name(effective)}
                  </option>
                )}
              </select>
            </label>
            <button
              type="button"
              className="wb-btn outline"
              disabled={
                busy ||
                (!current?.suspended && (dest ?? effective) === effective) ||
                (!options.some((x) => x.id === (dest ?? effective)) && (dest ?? effective) !== "")
              }
              onClick={() => void run({ kind: "delegate", scope: dest ?? effective, task, project })}
            >
              Review delegation
            </button>
          </>
        ) : (
          scope && (
            <>
              {!!history.length && (
                <details>
                  <summary>Recent role changes</summary>
                  {history.map((d) => (
                    <p key={d.id}>
                      {d.label} · {identity(d.session)} · {d.cause} <small>{d.endedAt && new Date(d.endedAt).toLocaleString()}</small>
                    </p>
                  ))}
                </details>
              )}
              {grants.length === 0 && <p>No workstream roles assigned</p>}
              {grants.map((d) => (
                <div key={d.id}>
                  <b>{d.label}</b> · {identity(d.session)}
                  <small>{!d.verified ? " · Project unverified" : d.actions.some((a) => !a.usable) ? " · Eligibility unconfirmed" : ""}</small>
                  <button
                    type="button"
                    className="wb-btn outline"
                    disabled={busy}
                    onClick={() => void run({ kind: "remove", scope, project, designation: d.id })}
                  >
                    Remove…
                  </button>
                </div>
              ))}
              {choosing ? (
                <>
                  <label>
                    Session
                    <select value={session} onChange={(e) => choose(e.target.value)}>
                      <option value="">Choose a session…</option>
                      <CandidateOptions candidates={candidates} named={label} />
                    </select>
                  </label>
                  <label>
                    Role
                    <select value={chosenRole?.id ?? ""} onChange={(e) => select(e.target.value)}>
                      <option value="">Choose a role…</option>
                      {roles.map((r) => (
                        <option value={r.id} key={r.id}>
                          {r.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="wb-btn primary"
                    disabled={busy || !chosenRole || !session}
                    onClick={() => chosenRole && void run({ kind: "grant", scope, project, session, role: chosenRole.id })}
                  >
                    Review assignment
                  </button>
                  <button type="button" className="wb-btn outline" onClick={() => show(false)}>
                    Cancel
                  </button>
                </>
              ) : enabled && options.some((s) => s.id === scope) ? (
                <button type="button" disabled={busy} className="wb-btn outline" onClick={() => void picker()}>
                  Assign role…
                </button>
              ) : (
                <small>Assignment requires an active workstream and agents enabled for the project.</small>
              )}
              {!!delegated.length && (
                <>
                  <h3>Delegated tasks</h3>
                  {!grants.some((d) => d.verified && d.actions.some((a) => a.action === "review" && a.usable === true)) && (
                    <small>No verified Reviewer shown. Eligibility is checked on each review.</small>
                  )}
                  {delegated.map((d) => (
                    <div key={d.task}>
                      {unavailable.includes(d) && <small>{d.suspended ? "Suspended" : "Unverified"}</small>}
                      {link(d.task)}
                    </div>
                  ))}
                </>
              )}
              {(grants.length > 0 || delegated.some((d) => !d.suspended)) && (
                <button type="button" className="wb-btn outline" disabled={busy} onClick={() => void run({ kind: "suspend", scope, project })}>
                  Suspend scope…
                </button>
              )}
            </>
          )
        )}
      </div>
    </details>
  );
}
