// A project in the Workbench's inspector: whether agents may claim its tasks, who offers them, what their completion
// needs, the owner's guidelines and the sessions' roles. The controls are the planning board's own, so both pages
// write the same settings by the same routes. One differs: a change of Off, Ask or Allow can end claims, offers and
// roles, so it first says what it would end (project-settings.ts), and is made only by a second step.
import { useEffect, useRef, useState } from "react";
import { AGENT_WRITE_MODES, type AgentWriteMode, type Board, type GuidelinesView } from "../../src/api-types.ts";
import { api, type Session } from "./api.ts";
import { ProjectGuidelines } from "./BoardGuidelines.tsx";
import { OffersSetting, offersSupported } from "./BoardOffers.tsx";
import { ReviewSettings, reviewsSupported } from "./BoardReviews.tsx";
import { BoardRoles } from "./BoardRoles.tsx";
import { type GuidelinesListState, servedLine } from "./guidelines-view.ts";
import { MODES, modeEffects, offersEffect } from "./project-settings.ts";
import { ROLES_NEED_RESTART, rolesSupported } from "./roles-view.ts";
import { watchQuery } from "./watchQuery.ts";
import { Action, useDraft } from "./Workstreams.tsx";

type Act = (run: () => Promise<unknown>) => void;
const date = (at: number) => new Date(at).toLocaleString();

/** Off, Ask or Allow. Choosing one changes nothing: it shows what the change would do, with the button that makes it. */
function ModeSetting({ project, board, act }: { project: string; board: Board; act: Act }) {
  const mode = board.projects.find((p) => p.project === project)?.mode ?? "off";
  const [draft, choose] = useDraft(mode);
  const next = draft as AgentWriteMode;
  const select = useRef<HTMLSelectElement>(null);
  return (
    <>
      <label className="board-project">
        Agent claims
        <select ref={select} value={next} onChange={(e) => choose(e.target.value)}>
          {AGENT_WRITE_MODES.map((m) => (
            <option key={m} value={m}>
              {MODES[m].label}
            </option>
          ))}
        </select>
      </label>
      {next === mode ? (
        <small>{MODES[mode].says}</small>
      ) : (
        <div className="contextNote" role="status" data-mode-change={next}>
          <b>
            Not changed yet · {MODES[mode].label} to {MODES[next].label}
          </b>
          <p>{MODES[next].says}</p>
          <ul>
            {modeEffects(board, project, next).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <div className="actions">
            {/* Either button leaves with this note, so the keyboard goes back to the setting. A refused change keeps the note. */}
            <Action
              primary
              act={() => {
                select.current?.focus();
                act(() => api.setProjectMode(project, next));
              }}
            >
              Change to {MODES[next].label}
            </Action>
            <Action
              act={() => {
                choose(mode);
                select.current?.focus();
              }}
            >
              Keep {MODES[mode].label}
            </Action>
          </div>
        </div>
      )}
    </>
  );
}

export function ProjectSettings({
  id,
  board,
  input,
  changes,
  guidelines,
  onBoard,
  act,
}: {
  id: string;
  board: Board;
  input: Session[];
  changes: EventTarget;
  /** The last list of guidelines read: it says whether the running engine keeps any. */
  guidelines: GuidelinesListState;
  onBoard: () => void;
  act: Act;
}) {
  const settings = board.projects.find((p) => p.project === id);
  const mode = settings?.mode ?? "off";
  const [guide, read] = useState<GuidelinesView | null>();
  useEffect(
    () =>
      id
        ? watchQuery(
            changes,
            (signal) => api.guidelines(id, signal),
            read,
            () => read(null),
          )
        : undefined,
    [id, changes],
  );
  if (!id) return <p>Tasks without a project have no project roles or guidelines.</p>;
  const g = guide?.project === id ? guide.current : null;
  // A running engine older than this page keeps no offers or reviews: it is sent no setting it doesn't know.
  const offers = offersSupported(board);
  const reviews = reviewsSupported(board);
  const returning = offersEffect(board, id);
  return (
    <>
      <code>{id}</code>
      <section>
        <h3>Project settings</h3>
        <ModeSetting project={id} board={board} act={act} />
        {offers && <OffersSetting project={id} settings={settings} act={act} />}
        {offers && returning && <small>{returning}</small>}
        {reviews && <ReviewSettings project={id} settings={settings} act={act} />}
        {(offers || reviews) && (
          <small>{mode === "off" ? "Agents are Off here: set Ask or Allow to change the rest." : "Only you confirm a task done. A review advises you."}</small>
        )}
        <p>Workstream membership only changes navigation.</p>
        <button type="button" className="wb-btn outline" onClick={onBoard}>
          Manage on planning board
        </button>
      </section>
      <section>
        <h3>Guidelines {g && "· v" + g.version}</h3>
        {guidelines.problem !== "unavailable" && (
          <p style={{ whiteSpace: "pre-wrap" }}>
            {guide === null || g?.unreadable ? "Guidelines unavailable" : guide === undefined ? "Loading…" : g?.text || "No current guidance"}
          </p>
        )}
        {g && <small>Advice only · {servedLine(g, date)}</small>}
        <ProjectGuidelines project={id} read={guidelines} />
      </section>
      <section>
        <h3>Designations</h3>
        {rolesSupported(board) ? (
          <BoardRoles project={id} board={board} sessions={input} mode={mode} changes={changes} act={act} />
        ) : (
          <p>{ROLES_NEED_RESTART}</p>
        )}
      </section>
    </>
  );
}
