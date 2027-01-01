import { PolicyRow, type PolicyAction } from "./PolicyRow.tsx";
import { offersEffect } from "./project-settings.ts";
// Task offers (docs/working-state-teams.md §4). An offer reserves a Ready task for one session for a
// fixed time: only that session can claim it, under the project's own Ask or Allow setting, and nothing is sent to it.
// The owner offers a task here, withdraws any open offer, and decides the offers a designated session made to a
// session it hasn't been in contact with. Everything shown is what the engine stored, and the engine checks every
// offer the owner asks for: this page decides nothing.
import { Button } from "./ui/index.ts";
import { useState } from "react";
import type { Board, AgentWriteMode, BoardTask, OfferPolicy, OfferView, ProjectWorkSettings } from "../../src/api-types.ts";
import { api, type Session, timeAgo } from "./api.ts";
import { providerName, SESSION_KEY } from "./settingsParts.tsx";

/**
 * Whether the running engine keeps offers. A page newer than a still-running engine gets a board without them, and
 * must neither draw the controls nor send that engine a setting it doesn't know.
 */
export function offersSupported(board: unknown): boolean {
  const b = board as { tasks?: Array<{ offers?: unknown }>; projects?: Array<{ offers?: unknown }> } | null;
  return !!b && ((b.tasks ?? []).some((t) => Array.isArray(t.offers)) || (b.projects ?? []).some((p) => typeof p.offers === "string"));
}

/** Who may offer a project's tasks: the owner alone, or also a session whose role grants it. */
export function OffersSetting({
  project,
  settings,
  act,
  board,
}: {
  project: string;
  settings: ProjectWorkSettings | undefined;
  act: PolicyAction;
  board: Board;
}) {
  const effect = offersEffect(board, project);
  return (
    <PolicyRow<OfferPolicy>
      project={project}
      act={act}
      label="Task offers"
      value={settings?.offers ?? "owner"}
      disabled={(settings?.mode ?? "off") === "off"}
      options={[
        { value: "owner", label: "Owner only", description: "Only you can reserve a Ready task for a session." },
        {
          value: "designated",
          label: "Owner + designated",
          description: "A session with the offer role can also reserve tasks for sessions it can message. It cannot approve claims.",
        },
      ]}
      preview={() => ({ effects: effect, expected: effect })}
      save={(next) => api.setProjectOffers(project, next)}
    />
  );
}

/** Whether the form to offer a task is shown: it is Ready, agents aren't Off in its project, and it is reserved for no session. */
export const canOffer = (task: BoardTask, mode: AgentWriteMode) => task.column === "ready" && !!task.project && mode !== "off" && !task.reservedFor;

const when = (at: number | null) => (at === null ? "" : new Date(at).toLocaleString());
const words = (code: string | null) => (code ?? "").replaceAll("-", " ");

function Maker({ offer }: { offer: OfferView }) {
  if (offer.from === "plan") return <>the approved plan</>;
  return offer.from === "owner" ? <>you</> : <code title={`Designation ${offer.from.designation}`}>{offer.from.session}</code>;
}

/** A task's offers: the open ones with the owner's decisions, the form to make one, and the earlier ones. */
export function TaskOffers({
  task,
  mode,
  sessions,
  act,
}: {
  task: BoardTask;
  mode: AgentWriteMode;
  sessions: Session[];
  act: (run: () => Promise<unknown>) => Promise<void>;
}) {
  const [offering, setOffering] = useState(false);
  const [picked, setPicked] = useState("");
  const [typed, setTyped] = useState("");
  const offers = task.offers ?? [];
  const ended = task.endedOffers ?? [];
  // A session working for another session never takes part, so it isn't listed; the engine checks whichever is named.
  const listed = sessions.filter((s) => s.parentKey === undefined && SESSION_KEY.test(s.key));
  const entered = typed.trim();
  const missing = picked !== "" && !listed.some((s) => s.key === picked);
  const recipient = entered || picked;
  const session = !missing && SESSION_KEY.test(recipient) ? recipient : "";
  return (
    <>
      {offers.map((o) =>
        o.state === "held" ? (
          <div key={o.id} className="board-claim">
            <div className="board-meta">
              <Maker offer={o} /> asks to offer this task to <code>{o.to}</code>. They haven’t been in contact before, so the offer waits for you until{" "}
              {when(o.heldUntil)}. Letting it through reserves the task for that session; it doesn’t approve messages between the two.
            </div>
            <div className="board-actions">
              <button type="button" className="set-button" onClick={() => act(() => api.decideOffer(o.id, "approve"))}>
                Let this offer through
              </button>
              <button type="button" className="set-button" onClick={() => act(() => api.decideOffer(o.id, "decline"))}>
                Decline
              </button>
            </div>
          </div>
        ) : (
          <div key={o.id} className="board-claim">
            <div className="board-meta">
              Offered to <code>{o.to}</code> by <Maker offer={o} /> · reserved for it until {when(o.expiresAt)}
            </div>
            <div className="board-actions">
              <button type="button" className="set-button" onClick={() => act(() => api.decideOffer(o.id, "withdraw"))}>
                Withdraw offer
              </button>
            </div>
          </div>
        ),
      )}
      {canOffer(task, mode) && (
        <details>
          <summary>Offer this task to a session</summary>
          <form
            className="board-role-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (!session || offering) return;
              // Success dismisses this form. A refusal leaves the recipient available to correct or retry.
              setOffering(true);
              void act(() => api.offerTask(task.id, task.revision, session)).finally(() => setOffering(false));
            }}
          >
            <label>
              Session{" "}
              <select
                disabled={offering}
                value={entered ? "" : picked}
                onChange={(e) => {
                  setPicked(e.target.value);
                  setTyped("");
                }}
              >
                <option value="">Choose a session…</option>
                {missing && (
                  <option value={picked} disabled>
                    No longer listed · {picked}
                  </option>
                )}
                {listed.map((s) => (
                  <option key={s.key} value={s.key} title={s.key}>
                    {`${s.title || "Untitled session"} · ${providerName(s.agent)}`}
                  </option>
                ))}
              </select>
            </label>
            <label>
              or its key{" "}
              <input
                className="ms-input"
                disabled={offering}
                value={typed}
                placeholder="agent:session id"
                onChange={(e) => {
                  setTyped(e.target.value);
                  setPicked("");
                }}
              />
            </label>
            <Button size="sm" type="submit" disabled={!session} busy={offering} subject={JSON.stringify([task.id, task.revision, session])}>
              Offer
            </Button>
          </form>
          <p className="board-meta muted">
            The task is reserved for that session for a fixed time, and nothing is sent to it: it sees the offer when it next lists tasks. It must be a session
            working in this project.
          </p>
        </details>
      )}
      {ended.length > 0 && (
        <details>
          <summary>Earlier offers ({ended.length})</summary>
          <ul className="board-reported">
            {ended.map((o) => (
              <li key={o.id}>
                To <code>{o.to}</code> by <Maker offer={o} />: {words(o.state)}
                {o.reason && o.reason !== o.state && ` (${words(o.reason)})`}
                {o.endedAt !== null && ` · ${timeAgo(o.endedAt)}`}
              </li>
            ))}
          </ul>
        </details>
      )}
    </>
  );
}
