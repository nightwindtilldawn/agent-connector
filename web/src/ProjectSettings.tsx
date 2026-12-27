// A project in the Workbench's inspector: whether agents may claim its tasks, who offers them, what their completion
// needs, the owner's guidelines and the sessions' roles. The Workbench lists affected claims, offers and roles
// before the owner confirms a write-mode change (project-settings.ts).
import { useRef, useState } from "react";
import { AGENT_WRITE_MODES, type AgentWriteMode, type Board } from "../../src/api-types.ts";
import { api, type Session } from "./api.ts";
import { ProjectGuidelines } from "./BoardGuidelines.tsx";
import { OffersSetting, offersSupported } from "./BoardOffers.tsx";
import { ReviewSettings, reviewsSupported } from "./BoardReviews.tsx";
import { BoardRoles } from "./BoardRoles.tsx";
import type { GuidelinesListState } from "./guidelines-view.ts";
import { CLAIMS_IN_A_RUN, modePreview, MODES, modeEffects, offersEffect, TEAM_SETTING } from "./project-settings.ts";
import { ROLES_NEED_RESTART, rolesSupported } from "./roles-view.ts";
import { OrganizeSetting } from "./SessionOrganization.tsx";
import { ORGANIZE_SETTING } from "./session-places.ts";
import { TeamSetting, teamSupported, useOpenRun } from "./TeamSetting.tsx";
import { Action, useDraft } from "./Workstreams.tsx";
import { Notice } from "./ui/index.ts";

type Act = (run: () => Promise<unknown>) => void;

/** Off, Ask or Allow. Choosing one changes nothing: it shows what the change would do, with the button that makes it. */
function ModeSetting({ project, board, changes, act }: { project: string; board: Board; changes: EventTarget; act: Act }) {
  const settings = board.projects.find((p) => p.project === project);
  const mode = settings?.mode ?? "off";
  const team = (settings?.team ?? "off") !== "off";
  const [draft, choose] = useDraft(mode);
  const next = draft as AgentWriteMode;
  // Off ends the project's team run too, and the board has no runs. With Team off there is none, and nothing is read.
  const run = useOpenRun(project, team && next === "off" && mode !== "off", changes);
  const preview = next === mode ? undefined : modePreview(board, project, next, run);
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
      {!preview ? (
        <>
          <small>{MODES[mode].says}</small>
          {team && mode === "ask" && <small>{CLAIMS_IN_A_RUN}</small>}
        </>
      ) : (
        <div className="contextNote" role="status" data-mode-change={next}>
          <b>
            Not changed yet · {MODES[mode].label} to {MODES[next].label}
          </b>
          <p>{MODES[next].says}</p>
          {team && next === "ask" && <p>{CLAIMS_IN_A_RUN}</p>}
          <ul>
            {modeEffects(board, project, next, team ? run : null).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          <div className="actions">
            {/* Either button leaves with this note, so the keyboard goes back to the setting. A refused change keeps the note. */}
            <Action
              primary
              subject={JSON.stringify([project, next, preview])}
              off={next === "off" && team && run === "unread"}
              act={() => {
                select.current?.focus();
                act(() => api.setProjectMode(project, next, preview));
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
  name,
  board,
  input,
  changes,
  guidelines,
  act,
}: {
  id: string;
  name: string;
  board: Board;
  input: Session[];
  changes: EventTarget;
  /** The last list of guidelines read: it says whether the running engine keeps any. */
  guidelines: GuidelinesListState;
  act: (run: () => Promise<unknown>, local: (reason: string | null) => void) => void;
}) {
  // This editor is keyed by project. Keep a reply with its setting and ignore older replies if the owner
  // changed the same setting again while a save was in flight.
  type Policy = "claims" | "offers" | "reviews" | "team" | "organization";
  const [outcomes, publish] = useState<Partial<Record<Policy, { reason?: string | null }>>>({});
  const save =
    (policy: Policy): Act =>
    (run) => {
      const attempt = {};
      publish((old) => ({ ...old, [policy]: attempt }));
      act(run, (reason) => publish((old) => (old[policy] === attempt ? { ...old, [policy]: { reason } } : old)));
    };
  const feedback = (policy: Policy) => {
    const reason = outcomes[policy]?.reason;
    return reason === undefined ? null : <Notice tone={reason ? "danger" : "success"}>{reason || "Changes saved."}</Notice>;
  };
  const settings = board.projects.find((p) => p.project === id);
  const mode = settings?.mode ?? "off";
  if (!id) return <p>Tasks without a project have no project roles or guidelines.</p>;
  // A running engine older than this page keeps no offers or reviews: it is sent no setting it doesn't know.
  const offers = offersSupported(board);
  const reviews = reviewsSupported(board);
  const returning = offersEffect(board, id);
  const onlyYou = (settings?.team ?? "off") === "off" ? "Only you confirm completion" : "Outside a team run, only you confirm completion";
  const required = settings?.acceptance === "owner-after-review";
  const shortPath = id.replace(/^.+([\\/][^\\/]+[\\/][^\\/]+)$/, "…$1");
  return (
    <div className="projectDetails">
      <h2>{name}</h2>
      <details className="projectPath">
        <summary title={id}>
          <span dir="ltr">{shortPath}</span>
        </summary>
        <input aria-label="Full project directory" readOnly value={id} onFocus={(event) => event.currentTarget.select()} />
      </details>
      <section>
        <h3>Collaboration</h3>
        <dl className="savedPolicies">
          <dt>Agent claims</dt>
          <dd>{MODES[mode].label}</dd>
          <dt>Task offers</dt>
          <dd>{!offers ? "Unavailable" : settings?.offers === "designated" ? "Owner + designated" : "Owner only"}</dd>
          <dt>{reviews ? "Completion" : "Review settings"}</dt>
          <dd>{!reviews ? "Unavailable" : required ? "Owner + review" : "Owner"}</dd>
          {reviews && (
            <>
              <dt>Separation</dt>
              <dd>{settings?.reviewSeparation === "integration" ? "Another integration" : "Another session"}</dd>
              <dt>Review trust</dt>
              <dd>{settings?.reviewTrust === "routing" ? "Routing or higher" : "Corroborated"}</dd>
            </>
          )}
          {/* Named only once the owner turned it on: with Team off these are the policies they always were. */}
          {settings?.team !== undefined && settings.team !== "off" && (
            <>
              <dt>Team</dt>
              <dd>{TEAM_SETTING[settings.team].label}</dd>
            </>
          )}
          {settings?.organize !== undefined && settings.organize !== "off" && (
            <>
              <dt>Session organization</dt>
              <dd>{ORGANIZE_SETTING[settings.organize].label}</dd>
            </>
          )}
        </dl>
        {mode === "off" ? (
          <small>Agent claims are Off. Policies stay saved. In Edit policies, set Ask or Allow to change the rest.</small>
        ) : reviews && required ? (
          <small>{`${onlyYou}. A proposal needs an approving review that counts.`}</small>
        ) : reviews ? (
          <small>{`Reviews advise you. ${onlyYou}.`}</small>
        ) : null}
        {reviews && mode !== "off" && (settings?.team ?? "off") !== "off" && (
          <small> In a team run, approval by the reviewer named in the plan completes a task unless something still needs your decision.</small>
        )}
        <details className="policyEditor">
          <summary>Edit policies</summary>
          <ModeSetting project={id} board={board} changes={changes} act={save("claims")} />
          {feedback("claims")}
          {offers && <OffersSetting project={id} settings={settings} act={save("offers")} />}
          {feedback("offers")}
          {offers && returning && <small>{returning}</small>}
          {reviews && <ReviewSettings project={id} settings={settings} act={save("reviews")} />}
          {feedback("reviews")}
          {teamSupported(board) && <TeamSetting project={id} settings={settings} changes={changes} act={save("team")} />}
          {feedback("team")}
          <OrganizeSetting project={id} settings={settings} save={(organize) => save("organization")(() => api.setProjectOrganize(id, organize))} />
          {feedback("organization")}
        </details>
      </section>
      <section>
        {rolesSupported(board) ? (
          <BoardRoles key={id} project={id} board={board} sessions={input} mode={mode} changes={changes} />
        ) : (
          <p>{ROLES_NEED_RESTART}</p>
        )}
        <ProjectGuidelines project={id} read={guidelines} />
      </section>
    </div>
  );
}
