import type { ReactNode } from "react";
import { AGENT_WRITE_MODES, type Board, type OrganizeMode, type TeamMode } from "../../src/api-types.ts";
import { api, type Session } from "./api.ts";
import { ProjectGuidelines } from "./BoardGuidelines.tsx";
import { OffersSetting, offersSupported } from "./BoardOffers.tsx";
import { ReviewSettings, reviewsSupported } from "./BoardReviews.tsx";
import { BoardRoles } from "./BoardRoles.tsx";
import type { GuidelinesListState } from "./guidelines-view.ts";
import { CLAIMS_IN_A_RUN, modePreview, MODES, modeEffects, expectedRuns, teamEffects, TEAM_CHOICES, TEAM_SETTING } from "./project-settings.ts";
import { ROLES_NEED_RESTART, rolesSupported } from "./roles-view.ts";
import { ORGANIZE_SETTING, organizeEffects } from "./session-places.ts";
import { teamSupported, useOpenRun } from "./TeamSetting.tsx";
import { DetailRow, type PolicyAction, PolicyRow, policyOptions } from "./PolicyRow.tsx";
import { InfoHelp, TextField } from "./ui/index.ts";
import "./project-details.css";
import { useState } from "react";

function paragraphs(lines: string[]) {
  return lines.map((line) => <p key={line}>{line}</p>);
}

export function ProjectSettings({
  id,
  name,
  board,
  input,
  changes,
  guidelines,
  act,
  openSession,
  children,
}: {
  id: string;
  name: string;
  board: Board;
  input: Session[];
  changes: EventTarget;
  guidelines: GuidelinesListState;
  act: PolicyAction;
  openSession?: (key: string) => void;
  children?: ReactNode;
}) {
  const settings = board.projects.find((p) => p.project === id);
  const mode = settings?.mode ?? "off";
  const team = settings?.team ?? "off";
  const [checking, check] = useState(false);
  const run = useOpenRun(id, checking && team !== "off", changes);
  if (!id) return <p>Tasks without a project have no project roles or guidelines.</p>;
  const shortPath = id.replace(/^.+([\\/][^\\/]+[\\/][^\\/]+)$/, "…$1");
  const common = { project: id, act };
  const review = reviewsSupported(board);
  const exception =
    team !== "off" ? "In a team run, approval by the reviewer named in the plan completes a task unless something still needs your decision." : undefined;
  return (
    <div className="projectDetails">
      <h2>{name}</h2>
      <details className="projectPath">
        <summary title={id}>
          <span dir="ltr">{shortPath}</span>
        </summary>
        <TextField aria-label="Full project directory" readOnly value={id} onFocus={(event) => event.currentTarget.select()} />
      </details>
      <section>
        <h3>Collaboration</h3>
        {teamSupported(board) && (
          <PolicyRow<TeamMode>
            {...common}
            label="Team"
            value={team}
            options={policyOptions([...new Set([...TEAM_CHOICES, team])], TEAM_SETTING)}
            checking={check}
            preview={(next) => ({
              effects: paragraphs(teamEffects(next, mode, run, settings?.organize)),
              blocked: next === "off" && run === "unread",
              expected: [mode, run, settings?.organize],
            })}
            save={(next) => api.setProjectTeam(id, next, team, next === "off" ? expectedRuns(run) : undefined)}
          />
        )}
        <PolicyRow
          {...common}
          label="Agent claims"
          value={mode}
          options={policyOptions(AGENT_WRITE_MODES, MODES)}
          checking={check}
          preview={(next) => ({
            expected: [modePreview(board, id, next, run), settings?.organize],
            blocked: next === "off" && team !== "off" && run === "unread",
            effects: paragraphs([...(team !== "off" && next === "ask" ? [CLAIMS_IN_A_RUN] : []), ...modeEffects(board, id, next, team !== "off" ? run : null)]),
          })}
          save={(next) => api.setProjectMode(id, next, modePreview(board, id, next, run))}
        />
        {team !== "off" && mode === "ask" && <small>{CLAIMS_IN_A_RUN}</small>}
        {mode === "off" && <small>Agent claims are Off. Set Ask or Allow to change offers, assign roles or edit review policies.</small>}
        {offersSupported(board) ? <OffersSetting {...common} settings={settings} board={board} /> : <DetailRow label="Task offers" value="Unavailable" />}
        {rolesSupported(board) ? (
          <BoardRoles project={id} board={board} sessions={input} mode={mode} changes={changes} openSession={openSession} />
        ) : (
          <p>{ROLES_NEED_RESTART}</p>
        )}
        <ProjectGuidelines project={id} read={guidelines} />
      </section>
      <section>
        <h3 className="ui-topic">
          Review &amp; completion
          <InfoHelp label="About review and completion">
            {exception ?? "Reviews advise you. Only you confirm completion."} Reviewers must be independent of the sessions that held the task.
          </InfoHelp>
        </h3>
        {review ? <ReviewSettings {...common} settings={settings} exception={exception} /> : <DetailRow label="Review settings" value="Unavailable" />}
      </section>
      {(children || (settings?.organize !== undefined && team !== "off")) && (
        <section className="projectOrganization">
          <h3 className="ui-topic">
            Organization<InfoHelp label="About session placement">Placement changes no permissions. History includes past and undone placements.</InfoHelp>
          </h3>
          {settings?.organize !== undefined && team !== "off" && (
            <PolicyRow
              {...common}
              label="Session placement"
              value={settings.organize}
              options={policyOptions(Object.keys(ORGANIZE_SETTING) as OrganizeMode[], ORGANIZE_SETTING)}
              preview={(next) => ({ effects: paragraphs(organizeEffects(next, mode)), expected: [mode, team] })}
              save={(next) => api.setProjectOrganize(id, next)}
            />
          )}
          {children}
        </section>
      )}
    </div>
  );
}
