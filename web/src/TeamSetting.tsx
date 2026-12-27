// Team for one project, in Project details under Edit policies: Off or Ask. Choosing one changes nothing: it says what
// the change does, with the button that makes it, as the agent claims setting beside it does. Ask is the most Team can
// be set to now: the engine keeps a word for plans that start without the owner's approval, and refuses to set it.
import { useEffect, useState } from "react";
import type { AgentWriteMode, Board, ProjectWorkSettings, TeamMode } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { CLAIMS_IN_A_RUN, expectedRuns, MODES, modeEffects, type OpenRun, openRunOf, TEAM_CHOICES, TEAM_SETTING, teamEffects } from "./project-settings.ts";
import { Actions, Button, Notice, Select } from "./ui/index.ts";
import { watchQuery } from "./watchQuery.ts";
import { useDraft } from "./Workstreams.tsx";

/**
 * Whether the running engine keeps the Team setting. A page newer than a still-running engine gets projects without
 * it, and must neither draw the control nor send that engine a setting it doesn't know.
 */
export function teamSupported(board: unknown): boolean {
  const b = board as { projects?: Array<{ team?: unknown }> } | null;
  return !!b && (b.projects ?? []).some((p) => typeof p.team === "string");
}

/** The project's open team run, read only while `asked`: a change that ends it names it first. */
export function useOpenRun(project: string, asked: boolean, changes: EventTarget): OpenRun {
  const [run, show] = useState<OpenRun>("unread");
  useEffect(() => {
    if (!asked) return;
    show("unread");
    return watchQuery(
      changes,
      (signal) => api.teamRuns(project, signal),
      (answer) => show(openRunOf(answer)),
      () => show("unread"),
    );
  }, [project, asked, changes]);
  return run;
}

/**
 * What a change of the Team setting would do, before it is made: the button that makes it, and the one that keeps
 * what is saved. Project details and the Team destination's setup both confirm the change with it. `setting` names
 * the setting in the title, where the note doesn't stand under its own control.
 */
export function TeamChange({
  project,
  team,
  next,
  mode,
  run,
  setting,
  busy,
  change,
  keep,
}: {
  project: string;
  team: TeamMode;
  next: TeamMode;
  mode: AgentWriteMode;
  run: OpenRun;
  setting?: string;
  busy?: boolean;
  change: () => void;
  keep: () => void;
}) {
  return (
    <Notice
      tone={next === "off" ? "warning" : "info"}
      title={`Not changed yet · ${setting ? `${setting}: ` : ""}${TEAM_SETTING[team].label} to ${TEAM_SETTING[next].label}`}
      actions={
        <Actions>
          <Button
            variant="primary"
            busy={busy}
            disabled={next === "off" && run === "unread"}
            subject={JSON.stringify([project, team, next, run])}
            onClick={change}
          >
            Change to {TEAM_SETTING[next].label}
          </Button>
          <Button subject={`${project}:${team}`} disabled={busy} onClick={keep}>
            Keep {TEAM_SETTING[team].label}
          </Button>
        </Actions>
      }
    >
      {teamEffects(next, mode, run).join(" ")}
    </Notice>
  );
}

/**
 * What setting a project's agent claims from Off to Ask would do, before it is done: the confirmation of the Team
 * destination, in a project's setup and in its room, with the words Project details uses under "Edit policies".
 * `team`: Team is on there, so what Ask doesn't ask about in a run is said too. `on`: what a press on each button is a
 * press on, where the room says more than the project (the open run and the request, `pressOn`).
 */
export function ClaimsChange({
  project,
  board,
  team,
  on,
  busy,
  disabled,
  change,
  keep,
}: {
  project: string;
  board: Board;
  team: boolean;
  on?: { change: string; keep: string };
  busy?: boolean;
  disabled?: boolean;
  change: () => void;
  keep: () => void;
}) {
  return (
    <Notice
      title={`Not changed yet · Agent claims: ${MODES.off.label} to ${MODES.ask.label}`}
      actions={
        <Actions>
          <Button variant="primary" busy={busy} disabled={disabled} subject={on?.change ?? `${project}:claims:ask`} onClick={change}>
            Change to {MODES.ask.label}
          </Button>
          <Button subject={on?.keep ?? `${project}:claims:off`} disabled={busy || disabled} onClick={keep}>
            Keep {MODES.off.label}
          </Button>
        </Actions>
      }
    >
      {[MODES.ask.says, ...(team ? [CLAIMS_IN_A_RUN] : []), ...modeEffects(board, project, "ask")].join(" ")}
    </Notice>
  );
}

export function TeamSetting({
  project,
  settings,
  changes,
  act,
}: {
  project: string;
  settings: ProjectWorkSettings | undefined;
  changes: EventTarget;
  act: (run: () => Promise<unknown>) => void;
}) {
  const team = settings?.team ?? "off";
  const [draft, choose] = useDraft(team);
  const next = draft as TeamMode;
  const run = useOpenRun(project, next === "off" && team !== "off", changes);
  return (
    <>
      <Select label="Team" value={next} help={next === team ? TEAM_SETTING[team].says : undefined} onChange={(e) => choose(e.target.value)}>
        {[...new Set([...TEAM_CHOICES, team])].map((m) => (
          <option key={m} value={m}>
            {TEAM_SETTING[m].label}
          </option>
        ))}
      </Select>
      {next !== team && (
        <TeamChange
          project={project}
          team={team}
          next={next}
          mode={settings?.mode ?? "off"}
          run={run}
          change={() => act(() => api.setProjectTeam(project, next, team, next === "off" ? expectedRuns(run) : undefined))}
          keep={() => choose(team)}
        />
      )}
    </>
  );
}
