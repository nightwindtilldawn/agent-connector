// Team for one project, in Project details under Edit policies: Off or Ask. Choosing one changes nothing: it says what
// the change does, with the button that makes it, as the agent claims setting beside it does. Ask is the most Team can
// be set to now: the engine keeps a word for plans that start without the owner's approval, and refuses to set it.
import { useEffect, useState } from "react";
import type { ProjectWorkSettings, TeamMode } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { type OpenRun, openRunOf, TEAM_CHOICES, TEAM_SETTING, teamEffects } from "./project-settings.ts";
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
        <Notice
          tone={next === "off" ? "warning" : "info"}
          title={`Not changed yet · ${TEAM_SETTING[team].label} to ${TEAM_SETTING[next].label}`}
          actions={
            <Actions>
              <Button variant="primary" subject={`${project}:${next}`} onClick={() => act(() => api.setProjectTeam(project, next))}>
                Change to {TEAM_SETTING[next].label}
              </Button>
              <Button subject={`${project}:${team}`} onClick={() => choose(team)}>
                Keep {TEAM_SETTING[team].label}
              </Button>
            </Actions>
          }
        >
          {teamEffects(next, settings?.mode ?? "off", run).join(" ")}
        </Notice>
      )}
    </>
  );
}
