// The Team destination for a project that has Team off: what Team is, what is saved now, and the two settings a team
// run needs, each changed here on the owner's confirmation and not before (docs/team.md, "Setting Team up"). Opening
// this screen writes nothing, and reads nothing of Team but, where no project's settings were ever saved, whether the
// engine keeps Team (a read of its pause route). The confirmations are the ones Project details uses under
// Edit policies: the same words, the same effects, the same routes. Everything else about a project's policies stays
// there, and stays as it is.
import { useEffect, useId, useRef, useState } from "react";
import type { Board } from "../../src/api-types.ts";
import { ApiReadError, api } from "./api.ts";
import { MODES, TEAM_SETTING } from "./project-settings.ts";
import { ClaimsChange, TeamChange } from "./TeamSetting.tsx";
import { CLAIMS_NEEDED, type SetupState, saveIfStill, setupState, type TeamProject, teamKept } from "./team-setup.ts";
import { Actions, Button, EmptyState, Notice, Select, StatusItem, StatusList } from "./ui/index.ts";
import { watchQuery } from "./watchQuery.ts";
import "./team.css";

export const SETUP_TITLE = "Set up Team for this project";
export const SETUP_SAYS = "Choose a leader, follow agent updates and manage workstreams in one conversation. You decide when to start work.";
export const TEAM_NEEDS_RESTART = "Team isn't available yet: this page is newer than the running Agent Connector. Restart Agent Connector to set Team up.";

type Step = "claims" | "team";

/** What a save that wasn't made found saved instead, in words. */
const changedSince = (step: Step, now: SetupState): string =>
  step === "claims"
    ? `Agent claims are ${MODES[now.mode].label} now: they were changed elsewhere while this was open. Nothing was changed here.`
    : `Team is ${now.team ? TEAM_SETTING[now.team].label : "not kept by the running Agent Connector"} now: it was changed elsewhere while this was open. Nothing was changed here.`;

export function TeamSetup({
  project,
  projects,
  onProject,
  onEnabled,
  board,
  changes,
  addProject,
  arrived = false,
}: {
  /** The project shown, with Team off. None where there is no project at all. */
  project: TeamProject | undefined;
  /** Every project Team can be opened or set up in. */
  projects: ReadonlyArray<TeamProject>;
  onProject: (id: string) => void;
  /** Told once Team was saved on for a project, before the board that shows it is read. */
  onEnabled?: (id: string) => void;
  board: Board;
  /** Told after each save, so that everything that shows the board reads it again. */
  changes: EventTarget;
  /** Opens where a project folder is added. */
  addProject: () => void;
  /** The owner came here by choosing this project in the room: the keyboard goes to the same choice. */
  arrived?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: once, on arriving
  useEffect(() => {
    if (arrived) root.current?.querySelector<HTMLSelectElement>(".team-setup-project select")?.focus();
  }, []);
  return (
    <div ref={root} className="team team--plain team-setup" data-team-setup={project?.id ?? ""}>
      <h1>Team</h1>
      {!project ? (
        <EmptyState
          action={
            <Button variant="primary" onClick={addProject}>
              Add a project
            </Button>
          }
        >
          There is no project yet. Team works inside one project: add a project folder, and set Team up for it here.
        </EmptyState>
      ) : (
        <div className="team-setup-body">
          {projects.length > 1 ? (
            <Select label="Project" className="team-setup-project" value={project.id} onChange={(e) => onProject(e.target.value)}>
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.on ? p.name : `${p.name} · Team off`}
                </option>
              ))}
            </Select>
          ) : (
            <div className="team-rail-project">
              <span className="team-rail-label">Project</span>
              <b>{project.name}</b>
            </div>
          )}
          <p className="team-meta team-setup-path" dir="ltr" title={project.id}>
            {project.id}
          </p>
          {/* A project's steps are its own: what was pressed for one is never shown or saved for another. */}
          <SetupSteps key={project.id} project={project} board={board} changes={changes} onEnabled={onEnabled} />
        </div>
      )}
    </div>
  );
}

/**
 * Whether the running engine keeps the Team setting (teamKept). Where no project's settings were ever saved the board
 * can't say, and a Team route of the engine's own is asked: an answer says yes, no such route says no. Anything else
 * (the engine not reached) leaves it unknown, and it is asked again when something changes.
 */
function useTeamKept(board: Board, changes: EventTarget): boolean | null {
  const said = teamKept(board, null);
  const [engine, heard] = useState<boolean | null>(null);
  const ask = said === null;
  useEffect(() => {
    if (!ask) return;
    return watchQuery(
      changes,
      (signal) => api.teamPause(signal),
      () => heard(true),
      (error) => heard(error instanceof ApiReadError && error.status === 404 ? false : null),
    );
  }, [ask, changes]);
  return said ?? engine;
}

function SetupSteps({ project, board, changes, onEnabled }: { project: TeamProject; board: Board; changes: EventTarget; onEnabled?: (id: string) => void }) {
  const kept = useTeamKept(board, changes);
  const { mode, team } = setupState(board, project.id, kept);
  // The step the owner pressed, shown with what it would do. Nothing is saved until they confirm it.
  const [asked, ask] = useState<Step | null>(null);
  const [busy, setBusy] = useState<Step | null>(null);
  const [problem, tell] = useState<{ tone: "danger" | "warning"; says: string } | null>(null);
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  const title = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const claimsButton = useRef<HTMLButtonElement>(null);
  // Where the keyboard goes once a confirmation leaves the screen: to the step it was opened from, or the next one.
  const back = useRef<Step | null>(null);
  // A step whose setting is no longer what it would change has nothing to confirm.
  const step = asked === "claims" && mode !== "off" ? null : asked === "team" && team !== "off" ? null : asked;
  useEffect(() => {
    if (step !== null || back.current === null) return;
    (back.current === "claims" && claimsButton.current ? claimsButton : opener).current?.focus();
    back.current = null;
  }, [step, mode]);

  // Not known yet whether the engine keeps Team: nothing is offered that it might not save, and nothing is said of it.
  if (kept === null)
    return (
      <p className="team-meta" role="status">
        Reading what is saved…
      </p>
    );
  if (!kept || team === undefined) return <Notice tone="warning">{TEAM_NEEDS_RESTART}</Notice>;

  /** Saves one step if what is saved is still what this screen shows, and has the board read again either way. */
  async function save(which: Step) {
    if (busy || team === undefined) return;
    setBusy(which);
    tell(null);
    try {
      const read = () => api.workspace();
      const done =
        which === "claims"
          ? await saveIfStill(read, project.id, { mode }, () => api.setProjectMode(project.id, "ask", { expectedMode: mode }), kept)
          : await saveIfStill(read, project.id, { team }, () => api.setProjectTeam(project.id, "ask", team), kept);
      if (done.saved && which === "team") onEnabled?.(project.id);
      if (!here.current) return;
      if (!done.saved) tell({ tone: "warning", says: changedSince(which, done.now) });
      // Enable Team is there whatever was saved; the step that set the claims leaves once they are on.
      back.current = "team";
      ask(null);
    } catch (error) {
      if (here.current)
        tell({
          tone: "danger",
          says: `${error instanceof Error && error.message ? error.message : "Agent Connector didn't answer."} What is saved now is shown above.`,
        });
    } finally {
      // Whatever happened, what is shown next is what the engine has saved.
      changes.dispatchEvent(new Event("change"));
      if (here.current) setBusy(null);
    }
  }
  const keep = (which: Step) => {
    back.current = which;
    ask(null);
  };

  return (
    <section className="team-setup-steps" aria-labelledby={title}>
      <h2 id={title}>{SETUP_TITLE}</h2>
      <p>{SETUP_SAYS}</p>
      <StatusList>
        <StatusItem
          tone={mode === "off" ? "off" : "success"}
          label="Agent claims"
          value={MODES[mode].label}
          note={mode === "off" ? CLAIMS_NEEDED : MODES[mode].says}
        />
        <StatusItem
          tone="off"
          label="Team"
          value={TEAM_SETTING[team].label}
          note="Off until you turn it on here. Turning it on starts nothing and sends nothing."
        />
      </StatusList>
      {step === null && (
        <Actions>
          {mode === "off" && (
            <Button ref={claimsButton} variant="primary" subject={`${project.id}:claims`} onClick={() => ask("claims")}>
              Set agent claims to Ask
            </Button>
          )}
          <Button ref={opener} variant={mode === "off" ? "secondary" : "primary"} subject={`${project.id}:team`} onClick={() => ask("team")}>
            Enable Team
          </Button>
        </Actions>
      )}
      {step === "claims" && (
        <ClaimsChange
          project={project.id}
          board={board}
          team={false}
          busy={busy === "claims"}
          disabled={busy !== null && busy !== "claims"}
          change={() => void save("claims")}
          keep={() => keep("claims")}
        />
      )}
      {step === "team" && (
        <TeamChange
          project={project.id}
          team={team}
          next="ask"
          mode={mode}
          run={null}
          setting="Team"
          busy={busy === "team"}
          change={() => void save("team")}
          keep={() => keep("team")}
        />
      )}
      {problem && <Notice tone={problem.tone}>{problem.says}</Notice>}
      <p className="team-meta">
        Your other policies and session organization stay as they are. The rest of this project's policies are in the task workspace, in the project's details
        under “Edit policies”.
      </p>
    </section>
  );
}
