import type { Board } from "../../src/api-types.ts";
import { rolesSupported } from "./roles-view.ts";
import { active, current, reviewClass, reviewLabel, type Review, type Task } from "./workspace.ts";

/** Read-only facts about this work. Session placement and titles never establish a role. */
export function Responsibilities({
  board,
  project,
  tasks,
  reviews,
  identity,
  inspect,
}: {
  board: Board;
  project: string;
  tasks: Task[];
  reviews: Review[];
  identity: (key: string) => string;
  inspect: (task: Task, review?: Review) => void;
}) {
  const targets = new Map(tasks.map((t) => [t.id, t]));
  const held = tasks.filter((t) => t.claim);
  const grants = rolesSupported(board) ? board.designations.filter((d) => d.project === project && d.state === "live") : null;
  const rows = reviews.filter((r) => targets.has(r.task));
  const open = rows.filter((r) => active(r) && current(targets.get(r.task)!, r));
  const past = rows.filter((r) => !open.includes(r));
  const showReview = (r: Review) => {
    const t = targets.get(r.task)!;
    return (
      <button type="button" className="wb-btn owner" key={r.id} onClick={() => inspect(t, r)}>
        {identity(r.reviewer)}
        <small>
          {t.title} · {r.proposal} · rev {r.revision} · {reviewLabel(r)}
          {r.counts !== null && " · " + reviewClass(r) + " now"}
        </small>
      </button>
    );
  };
  return (
    <details className="responsibilities">
      <summary>Responsibilities</summary>
      <h3>Claim holders</h3>
      {held.length === 0 && <p>No current claims</p>}
      {held.map((t) => (
        <button type="button" key={t.id} className="wb-btn owner" onClick={() => inspect(t)}>
          {identity(t.claim!.holder)}
          <small>{t.title}</small>
        </button>
      ))}
      <h3>Reviewers</h3>
      {open.length === 0 && <p>No active reviews</p>}
      {open.map(showReview)}
      {!!past.length && (
        <details>
          <summary>Earlier reviews · {past.length}</summary>
          {past.map(showReview)}
        </details>
      )}
      {tasks.some((t) => t.context?.more) && <small>Some earlier reviews are omitted.</small>}
      {project && (
        <>
          <h3>Project-wide roles</h3>
          {grants === null ? (
            <p>Roles unavailable</p>
          ) : !grants.length ? (
            <p>No live project roles</p>
          ) : (
            <>
              <small>These roles apply to Project-scope tasks only. Each action still requires engine approval.</small>
              {grants.map((d) => (
                <p key={d.id}>
                  <b>{d.label}</b> · {identity(d.session)}
                  {d.actions.map((a) =>
                    a.usable === true ? null : (
                      <small key={a.action}>
                        {" "}
                        · {a.action} {a.usable === null ? "unverified" : "unavailable"}
                      </small>
                    ),
                  )}
                </p>
              ))}
            </>
          )}
        </>
      )}
    </details>
  );
}
