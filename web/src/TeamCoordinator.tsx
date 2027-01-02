// A project's coordinator in the Team page's overview (docs/adr/0012-project-coordinator-and-team-conversation.md):
// who it is, the authority the owner wrote for it, what it asks the owner, the project's turns, and what it did. The
// engine checks every act itself. This shows what the engine answered and sends the owner's own changes: appointing a
// coordinator, writing an authority with it or later (the desktop app's alone, as the engine says), withdrawing it,
// removing the coordinator, deciding what it asks, moving turns between runs and pausing the project's runs. Nothing
// here acts for the coordinator.
import { type RefObject, useRef, useState } from "react";
import type { CoordinationPower } from "../../src/api-types.ts";
import type { TeamAction, TeamPageData } from "./team-contract.ts";
import {
  type AuthorityDraft,
  actSaid,
  appointmentWrite,
  authorityAllows,
  authorityDraft,
  authorityMoved,
  authorityOver,
  authorityWrite,
  COORDINATION_FORM,
  coordinationStatus,
  escalationSaid,
  moveSaid,
  type Names,
  POWERS,
  requestSaid,
  requestsWaiting,
  spare,
  type TurnRun,
  wakeupsSaid,
} from "./team-coordinator-view.ts";
import { clock, sessionName, sessionOf, streamName } from "./team-view.ts";
import { MOVED } from "./team-pick.ts";
import { confirmSends, PressButton, pressSends, Said, type Shared, usePick } from "./TeamParts.tsx";
import { ExecutionSwitch } from "./TeamStreams.tsx";
import {
  Actions,
  Badge,
  Card,
  CardHelp,
  Checkbox,
  Confirm,
  Dialog,
  Disclosure,
  FieldMessage,
  GearIcon,
  Identity,
  Notice,
  NumberField,
  ProgressBar,
  RadioChoices,
  Select,
  TextArea,
} from "./ui/index.ts";

/** The project's open runs, each under its workstream's name: what turns move between and what a project pause covers. */
export function openRuns(data: TeamPageData): TurnRun[] {
  return (data.streams ?? []).flatMap(({ scope, run }) =>
    run && run.state !== "ended" ? [{ id: run.id, name: streamName(data, scope), turnLimit: run.turnLimit, turnsUsed: run.turnsUsed }] : [],
  );
}

/** How an act's ids are said: a session's name, a workstream's, and the workstream a run is in. */
export const namesOf = (data: TeamPageData): Names => ({
  session: (key) => sessionName(data, key),
  stream: (id) => streamName(data, id),
  run: (id) => {
    const row = data.streams?.find((s) => s.run?.id === id);
    const past = row ? null : data.history?.find((r) => r.id === id);
    return row ? streamName(data, row.scope) : past?.leaderScope ? streamName(data, past.leaderScope) : null;
  },
});

/** The open escalations: what the coordinator asks of the owner now. */
export const coordinatorAsks = (data: TeamPageData) => (data.coordination?.escalations ?? []).filter((e) => e.state === "open");

/**
 * What the coordinator asks, in "Needs you": each with the coordinator's own words and the owner's decision. Where its
 * requests couldn't be read that is said, since one may wait.
 */
export function CoordinatorRequests(shared: Shared) {
  const { data, control, outcome } = shared;
  const names = namesOf(data);
  const runs = openRuns(data);
  const total = data.turnsTotal ?? null;
  return (
    <>
      {data.coordinationUnread && (
        <Notice tone="warning" title="The coordinator's requests couldn't be read" live={false}>
          It may wait for a decision of yours. They are read again by themselves.
        </Notice>
      )}
      {coordinatorAsks(data).map((e) => {
        const id = `escalation:${e.id}`;
        const run = runs.find((r) => r.id === e.run) ?? null;
        const said = escalationSaid(e, names, run?.turnLimit ?? null, total?.authorized ?? null);
        const decide = (decision: "accept" | "decline" | "close"): TeamAction => ({
          to: "coordination",
          change: {
            action: "decide",
            project: data.project,
            escalation: e.id,
            decision,
            ...(decision === "accept" && run && total && { seen: { limit: run.turnLimit, revision: total.revision } }),
          },
        });
        return (
          <div key={e.id} className="team-need" data-need={id}>
            <Card title={said.title} status={<Badge tone="warning">Your decision</Badge>}>
              <Said by={sessionName(data, e.session)}>{e.words}</Said>
              {said.consequence && <CardHelp>{said.consequence}</CardHelp>}
              <Actions>
                {e.kind === "turns" ? (
                  <>
                    <PressButton size="sm" {...control(id)} {...pressSends(shared, id, decide("decline"), e)}>
                      Decline
                    </PressButton>
                    {said.accept && (
                      <Confirm
                        size="sm"
                        label={said.accept}
                        question={said.consequence ?? ""}
                        disabled={control(id).disabled}
                        {...confirmSends(shared, id, decide("accept"), [e, run?.turnLimit, total?.revision])}
                      />
                    )}
                  </>
                ) : (
                  <PressButton size="sm" {...control(id)} {...pressSends(shared, id, decide("close"), e)}>
                    Mark as read
                  </PressButton>
                )}
              </Actions>
              {outcome(id)}
            </Card>
          </div>
        );
      })}
    </>
  );
}

/** Said where the engine didn't answer who coordinates: never that nobody does. */
const UNREAD = "Agent Connector couldn't read who coordinates this project.";

/**
 * The coordinator's place outside the overview of all workstreams, where nobody is appointed. In a workstream it says
 * who coordinates and leads to where that is decided. In a project that runs one run at a time there is nothing to
 * coordinate yet: it says what a coordinator is for, with the switch that comes first.
 */
export function CoordinatorNote({ seeAll, ...shared }: Shared & { seeAll: () => void }) {
  const { data } = shared;
  if (!data.execution) return null;
  const who = data.coordination?.coordinator;
  return (
    <section aria-label="Project coordinator">
      <h2>Coordinator</h2>
      {data.execution.mode === "workstreams" ? (
        <>
          <p className="team-meta">
            {!data.coordination
              ? UNREAD
              : who
                ? `${sessionName(data, who.session)} coordinates this project's workstreams.`
                : "Nobody coordinates this project's workstreams."}
          </p>
          <Actions>
            <PressButton size="sm" subject="all" onPress={seeAll}>
              See all workstreams
            </PressButton>
          </Actions>
        </>
      ) : (
        <>
          <p className="team-meta">A coordinator works across workstreams that run at the same time. This project has one run at a time.</p>
          <ExecutionSwitch {...shared} />
        </>
      )}
    </section>
  );
}

/** Who coordinates the project and how its authority stands, first in the overview of all workstreams. */
export function CoordinatorWho({ openSession, ...shared }: Shared & { openSession?: (session: string) => void }) {
  const { data, outcome } = shared;
  const view = data.coordination ?? null;
  const [sheet, setSheet] = useState<"authority" | "appoint" | null>(null);
  const manage = useRef<HTMLButtonElement>(null);
  if (!view)
    return (
      <section aria-label="Project coordinator">
        <h2>Coordinator</h2>
        <p className="team-meta">{UNREAD}</p>
      </section>
    );
  const who = view.coordinator;
  const session = who ? sessionOf(data, who.session) : undefined;
  const status = coordinationStatus(view, clock);
  return (
    <>
      <section aria-label="Project coordinator">
        <h2>Coordinator</h2>
        {who ? (
          <>
            <div className="team-coordinator">
              <Identity
                agent={session?.agent ?? who.session.split(":")[0]}
                title={sessionName(data, who.session)}
                meta={`${session?.agentName ?? "Session"} · Whole project`}
                missing={session?.open === false}
              />
              <Badge tone={status.tone}>{status.label}</Badge>
            </div>
            <p className="team-meta">{status.text}</p>
            <Actions peers={!!openSession}>
              <PressButton ref={manage} size="sm" icon={<GearIcon />} subject={`${who.designation}:${view.version}`} onPress={() => setSheet("authority")}>
                Manage authority
              </PressButton>
              {openSession && (
                <PressButton size="sm" subject={who.session} onPress={() => openSession(who.session)}>
                  Open session
                </PressButton>
              )}
            </Actions>
          </>
        ) : (
          <>
            <p className="team-meta">Workstreams run independently.</p>
            <Actions>
              <PressButton ref={manage} size="sm" subject="appoint" onPress={() => setSheet("appoint")}>
                Appoint coordinator
              </PressButton>
            </Actions>
          </>
        )}
        {outcome(APPOINTMENT)}
      </section>
      {sheet === "authority" && who && <AuthorityDialog {...shared} close={() => setSheet(null)} opener={manage} />}
      {sheet === "appoint" && !who && <AppointDialog {...shared} close={() => setSheet(null)} opener={manage} />}
    </>
  );
}

/**
 * The project's turns across its open runs, with the owner's own move between two of them and the pause that covers
 * this project's runs and no other project's. Then what the coordinator did, newest first.
 */
export function ProjectTurns(shared: Shared) {
  const { data, control, outcome } = shared;
  const view = data.coordination ?? null;
  const [moving, setMoving] = useState(false);
  const move = useRef<HTMLButtonElement>(null);
  const runs = openRuns(data);
  const total = data.turnsTotal ?? null;
  const used = runs.reduce((sum, r) => sum + r.turnsUsed, 0);
  const paused = (data.streams ?? []).filter((s) => s.run && s.run.state === "paused").length;
  const running = (data.streams ?? []).filter((s) => s.run && s.run.state === "running").length;
  const pause: TeamAction = {
    to: "runs",
    change: { action: running ? "pause-project" : "resume-project", project: data.project, runs: runs.map((r) => r.id) },
  };
  const acts = view?.acts ?? [];
  const asked = view?.requests ?? [];
  const names = namesOf(data);
  const woken = view && wakeupsSaid(view.wakeups, names);
  return (
    <>
      {total && runs.length > 0 && (
        <section aria-label="Project turns">
          <h2>Project turns</h2>
          <div className="team-turns">
            <div className="team-turns-count">
              <span>
                <strong>{used}</strong> / {total.authorized} used
              </span>
              <span>{Math.max(0, total.authorized - used)} left</span>
            </div>
            <ProgressBar value={used} max={total.authorized} label={`Project turns used: ${used} of ${total.authorized}`} />
          </div>
          <Actions peers>
            <PressButton ref={move} size="sm" subject={`move:${total.revision}`} disabled={runs.length < 2} onPress={() => setMoving(true)}>
              Move turns
            </PressButton>
            <Confirm
              size="sm"
              label={running ? "Pause this project" : "Resume this project"}
              question={
                running
                  ? `Pause every running workstream of this project: ${runs.map((r) => r.name).join(", ")}. Agent work pauses and no running turn is cut. Other projects go on. You can still write to any session.`
                  : `Resume the ${paused} paused ${paused === 1 ? "workstream" : "workstreams"} of this project. Each goes on within its own turn limit.`
              }
              disabled={control("pause-project").disabled || (!running && !paused)}
              {...confirmSends(shared, "pause-project", pause)}
            />
          </Actions>
          {runs.length < 2 && <p className="team-meta">Turns move between two open runs.</p>}
          {outcome("pause-project")}
        </section>
      )}
      {view && acts.length > 0 && (
        <Disclosure section summary="Coordinator activity" meta={String(acts.length + view.moreActs)}>
          <ul className="team-coordinator-acts">
            {acts.map((a) => (
              <li key={a.seq}>
                <p>{actSaid(a, names)}</p>
                <p className="team-meta">
                  {clock(a.at)} · {sessionName(data, a.session)}
                </p>
                <Said by={sessionName(data, a.session)}>{a.reason}</Said>
              </li>
            ))}
          </ul>
          {view.moreActs > 0 && (
            <CardHelp>
              {view.moreActs} earlier {view.moreActs === 1 ? "act isn't" : "acts aren't"} listed here.
            </CardHelp>
          )}
        </Disclosure>
      )}
      {view && asked.length > 0 && (
        <Disclosure section summary="Asked by leaders" meta={requestsWaiting(asked)}>
          <ul className="team-coordinator-acts">
            {asked.map((r) => {
              const said = requestSaid(r, names);
              return (
                <li key={r.id}>
                  <p>{said.title}</p>
                  <p className="team-meta">
                    {clock(r.createdAt)} · {said.state}
                  </p>
                  <Said by={sessionName(data, r.session)}>{r.words}</Said>
                  {said.answer && <Said by={sessionName(data, said.answer.by)}>{said.answer.words}</Said>}
                </li>
              );
            })}
          </ul>
        </Disclosure>
      )}
      {woken && (
        <Disclosure section summary="Coordinator wake-ups" meta={woken.meta}>
          {woken.runs.map((r) => (
            <CardHelp key={r.run}>
              {r.says} {r.waits}
            </CardHelp>
          ))}
          {woken.lines.map((line) => (
            <CardHelp key={line}>{line}</CardHelp>
          ))}
          {woken.recent.length > 0 && (
            <ul className="team-coordinator-acts">
              {woken.recent.map((r) => (
                <li key={r.id}>
                  <p>{r.says}</p>
                  <p className="team-meta">
                    {clock(r.at)} · {r.used}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </Disclosure>
      )}
      {moving && total && (
        <MoveTurnsDialog {...shared} runs={runs} revision={total.revision} authorized={total.authorized} close={() => setMoving(false)} opener={move} />
      )}
    </>
  );
}

type Sheet = Shared & { close: () => void; opener: RefObject<HTMLButtonElement | null> };

/** The one control for who coordinates and by what authority: its presses share one outcome line, under the coordinator. */
const APPOINTMENT = "appointment";

/** A primary button whose form can't be sent yet: it is disabled, and a press on it sends nothing. */
const NOTHING = { subject: "nothing", onPress: () => {} };

/** What no authority changes, said wherever one is written. */
const ONLY_YOU =
  "Only you raise a turn limit, change the goal or allow spending. A coordinator that approves a workstream's plan can't lead, work, review or arbitrate in that workstream.";

/** What an authority says, as the owner writes it: the same fields for the coordinator there is, and for one being appointed. */
function AuthorityFields({
  data,
  form,
  change,
  coordinator,
}: {
  data: TeamPageData;
  form: AuthorityDraft;
  change: (part: Partial<AuthorityDraft>) => void;
  /** Who would decide by it: never offered as a leader it may name. */
  coordinator: string;
}) {
  const tick = <K extends "scope" | "powers" | "leaders">(list: K, value: AuthorityDraft[K][number], on: boolean) =>
    change({ [list]: on ? [...form[list], value] : (form[list] as string[]).filter((v) => v !== value) } as Partial<AuthorityDraft>);
  const streams = data.workstreams.filter((w) => !w.archived);
  const nameable = (data.candidates ?? data.sessions.map((s) => s.session)).filter((s) => s !== coordinator);
  const listed = [...nameable, ...form.leaders.filter((s) => !nameable.includes(s))];
  return (
    <>
      <TextArea
        label="Objective"
        help="What the coordinator works toward. It is shown to the coordinator as your words."
        rows={3}
        maxLength={COORDINATION_FORM.objective}
        value={form.objective}
        onChange={(e) => change({ objective: e.target.value })}
      />
      <fieldset className="ui-fieldset ui-stack">
        <legend className="ui-legend">Workstreams it covers</legend>
        {streams.length === 0 && <CardHelp>No workstream yet. One the coordinator creates is covered.</CardHelp>}
        {streams.map((w) => (
          <Checkbox key={w.id} label={w.name} checked={form.scope.includes(w.id)} onChange={(e) => tick("scope", w.id, e.target.checked)} />
        ))}
      </fieldset>
      <fieldset className="ui-fieldset ui-stack">
        <legend className="ui-legend">It may</legend>
        {POWERS.map((p) => (
          <Checkbox
            key={p.id}
            label={p.label}
            help={p.help}
            checked={form.powers.includes(p.id)}
            onChange={(e) => tick("powers", p.id as CoordinationPower, e.target.checked)}
          />
        ))}
      </fieldset>
      {form.powers.includes("leaders") && (
        <fieldset className="ui-fieldset ui-stack">
          <legend className="ui-legend">Sessions it may name as leaders</legend>
          {listed.map((s) => (
            <Checkbox key={s} label={sessionName(data, s)} checked={form.leaders.includes(s)} onChange={(e) => tick("leaders", s, e.target.checked)} />
          ))}
          <Checkbox
            label="A replacement may end the open offers and reviews of the leader it replaces"
            help="Off, a leader with open offers or undecided reviews is replaced only by you."
            checked={form.endOpen}
            onChange={(e) => change({ endOpen: e.target.checked })}
          />
        </fieldset>
      )}
      <div className="team-coordinator-pair">
        <NumberField
          label="For"
          unit="hours"
          min={COORDINATION_FORM.hours.min}
          max={COORDINATION_FORM.hours.max}
          value={form.hours}
          onChange={(e) => change({ hours: e.target.value })}
        />
        <NumberField
          label="Acts, at most"
          unit="acts"
          min={COORDINATION_FORM.acts.min}
          max={COORDINATION_FORM.acts.max}
          value={form.acts}
          onChange={(e) => change({ acts: e.target.value })}
        />
      </div>
    </>
  );
}

function AppointDialog({ close, opener, ...shared }: Sheet) {
  const { data, control, outcome } = shared;
  const view = data.coordination;
  const roles = { direct: data.roles.direct?.id ?? null, lead: data.roles.lead?.id ?? null };
  // Whoever leads a workstream or the project can't coordinate too: the engine refuses it, so it isn't offered.
  const leading = new Set([...(data.execution?.targets ?? []).flatMap((t) => t.session ?? []), ...data.leaders.map((l) => l.session)]);
  const offered = (data.candidates ?? []).filter((s) => !leading.has(s));
  // As for an authority: a form opened over one version is never sent over another.
  const [opened] = useState(view?.version ?? 0);
  const [chosen, choose] = useState("");
  const [deciding, decide] = useState<boolean>();
  const [edited, edit] = useState<AuthorityDraft>();
  if (!view) return null;
  const session = offered.includes(chosen) ? chosen : "";
  const moved = view.version !== opened;
  const decides = view.canGrant === true && (deciding ?? true);
  const form = edited ?? authorityDraft(null);
  const change = (part: Partial<AuthorityDraft>) => edit({ ...form, ...part });
  const write = appointmentWrite({ session, decides, authority: form }, view, roles);
  const state = control(APPOINTMENT);
  return (
    <Dialog
      open
      wide
      title="Appoint a coordinator"
      onClose={close}
      returnFocus={opener}
      footer={
        <>
          <PressButton subject="cancel" disabled={state.busy} onPress={close}>
            Cancel
          </PressButton>
          <PressButton
            variant="primary"
            busy={state.busy}
            disabled={state.disabled || moved || "error" in write}
            {...("action" in write ? pressSends(shared, APPOINTMENT, write.action, opened, close) : NOTHING)}
          >
            Appoint
          </PressButton>
        </>
      }
    >
      <p>A coordinator works across this project's workstreams. Appointing one changes no run, leader or turn limit.</p>
      {!roles.direct ? (
        <FieldMessage tone="warning">This engine offers no coordinator role here.</FieldMessage>
      ) : offered.length === 0 ? (
        <FieldMessage tone="info">No session in this project is free to coordinate. A session that leads can't coordinate too.</FieldMessage>
      ) : (
        <>
          <Select
            label="Session"
            value={session}
            onChange={(e) => {
              const next = e.target.value;
              choose(next);
              // Who coordinates can't be among the leaders it may name.
              if (form.leaders.includes(next)) change({ leaders: form.leaders.filter((s) => s !== next) });
            }}
          >
            <option value="">Choose a session</option>
            {offered.map((s) => (
              <option key={s} value={s}>
                {sessionName(data, s)}
              </option>
            ))}
          </Select>
          <fieldset className="ui-fieldset ui-stack">
            <legend className="ui-legend">What it may decide</legend>
            <RadioChoices
              stacked
              label="What it may decide"
              value={decides ? "decides" : "reads"}
              onChoose={(v) => decide(v === "decides")}
              options={[
                {
                  value: "decides",
                  label: "What you allow below",
                  description: "You write its authority: its objective, its workstreams and each thing it may do.",
                  disabled: !view.canGrant,
                },
                { value: "reads", label: "Nothing: it reads and reports", description: "You can write an authority for it later." },
              ]}
            />
            {!view.canGrant && (
              <FieldMessage tone="info">
                An authority is written in the Agent Connector desktop app. Here you can appoint a coordinator that reads and reports.
              </FieldMessage>
            )}
          </fieldset>
          {decides && <AuthorityFields data={data} form={form} change={change} coordinator={session} />}
          {/* Said once anything was chosen: an empty form has nothing wrong in it yet. */}
          {"error" in write && (edited || session) && <FieldMessage tone={edited ? "warning" : "info"}>{write.error}</FieldMessage>}
          {decides && <CardHelp>{ONLY_YOU} You can withdraw the authority at any time.</CardHelp>}
        </>
      )}
      {moved && <FieldMessage tone="warning">The coordinator changed since you opened this. Close this window and open it again.</FieldMessage>}
      {outcome(APPOINTMENT)}
    </Dialog>
  );
}

function AuthorityDialog({ close, opener, ...shared }: Sheet) {
  const { data, control, outcome } = shared;
  const view = data.coordination;
  const who = view?.coordinator ?? null;
  // A form opened over one coordinator and one revision is never saved for another coordinator, or over another
  // revision: the engine refuses it, and the form says so first.
  const [opened] = useState(() => authorityOver(view));
  const [edited, edit] = useState<AuthorityDraft>();
  if (!view || !who) return null;
  const moved = authorityMoved(opened, view);
  const form = edited ?? authorityDraft(view);
  const change = (part: Partial<AuthorityDraft>) => edit({ ...form, ...part });
  const write = authorityWrite(form, view, data.roles.lead?.id ?? null, opened);
  const status = coordinationStatus(view, clock);
  const state = control(APPOINTMENT);
  const saved = () => {
    edit(undefined);
    close();
  };
  return (
    <Dialog
      open
      wide
      title="Project coordinator"
      onClose={close}
      returnFocus={opener}
      footer={
        <>
          <PressButton subject="cancel" disabled={state.busy} onPress={close}>
            {edited ? "Cancel" : "Close"}
          </PressButton>
          <PressButton
            variant="primary"
            busy={state.busy}
            disabled={state.disabled || moved !== null || !who.directs || "error" in write || !edited}
            {...("body" in write ? pressSends(shared, APPOINTMENT, { to: "coordination", change: write.body }, opened, saved) : NOTHING)}
          >
            {view.stands ? "Save authority" : "Write authority"}
          </PressButton>
        </>
      }
    >
      <div className="team-coordinator">
        <Identity
          agent={sessionOf(data, who.session)?.agent ?? who.session.split(":")[0]}
          title={sessionName(data, who.session)}
          // What it may decide is the badge's to say: the role's own name ("… with authority") beside "No authority" reads as both.
          meta="Coordinator · Whole project"
        />
        <Badge tone={status.tone}>{status.label}</Badge>
      </div>
      <p className="team-meta">{status.text}</p>
      {view.stands && view.authority && (
        <ul className="team-coordinator-allows">
          {authorityAllows(
            view.authority,
            (s) => sessionName(data, s),
            (id) => streamName(data, id),
          ).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
      {moved && <FieldMessage tone="warning">{moved}</FieldMessage>}
      {!who.directs ? (
        <FieldMessage tone="info">
          This coordinator's role reads and reports only. To let a coordinator decide, remove it and appoint one as{" "}
          {data.roles.direct?.label ?? "a coordinator with authority"}.
        </FieldMessage>
      ) : (
        <Disclosure summary={view.stands ? "Change what it may decide" : "Write an authority"} open={!view.stands || undefined}>
          <AuthorityFields data={data} form={form} change={change} coordinator={who.session} />
          {"error" in write && edited && <FieldMessage tone="warning">{write.error}</FieldMessage>}
        </Disclosure>
      )}
      <CardHelp>{ONLY_YOU} Writing an authority is done in the Agent Connector desktop app.</CardHelp>
      {outcome(APPOINTMENT)}
      <Actions>
        {view.authority && view.authority.withdrawnAt === null && view.why !== "designation-ended" && (
          <Confirm
            size="sm"
            label="Withdraw authority"
            confirmLabel="Withdraw"
            question="Withdraw what the coordinator may decide? It stays the coordinator and can still read and report. No run, leader, task or turn limit changes."
            disabled={state.disabled}
            {...confirmSends(shared, APPOINTMENT, {
              to: "coordination",
              change: { action: "withdraw", project: data.project, expected: view.version },
            })}
          />
        )}
        <Confirm
          size="sm"
          danger
          label="Remove coordinator…"
          confirmLabel="Remove"
          question="Remove the coordinator? Its authority ends. Workstream leaders, tasks and turn limits stay in place, and no message is addressed to a coordinator until you appoint one."
          disabled={state.disabled}
          {...confirmSends(shared, APPOINTMENT, { to: "coordination", change: { action: "remove", designation: who.designation } })}
        />
      </Actions>
    </Dialog>
  );
}

function MoveTurnsDialog({ runs, revision, authorized, close, opener, ...shared }: Sheet & { runs: TurnRun[]; revision: number; authorized: number }) {
  const { control, outcome, data } = shared;
  // The run with the most to give, and the first other one: a start the owner changes.
  const richest = [...runs].sort((a, b) => spare(b) - spare(a))[0];
  const [from, setFrom] = useState(richest?.id ?? "");
  const [to, setTo] = useState(runs.find((r) => r.id !== richest?.id)?.id ?? "");
  // The amount is typed over the limits as they were shown: when any of the project's limits changed since, it is
  // dropped and said to be, so a move is never sent with a version of the turns the owner didn't type it over.
  const amount = usePick(`move:${revision}`, "", null);
  const typed = amount.value;
  const said = moveSaid(runs, from, to, typed);
  const state = control("move-turns");
  const option = (r: TurnRun) => (
    <option key={r.id} value={r.id}>
      {r.name} · {Math.max(0, r.turnLimit - r.turnsUsed)} left
    </option>
  );
  return (
    <Dialog
      open
      title="Move turns"
      onClose={close}
      returnFocus={opener}
      footer={
        <>
          <PressButton subject="cancel" disabled={state.busy} onPress={close}>
            Cancel
          </PressButton>
          <PressButton
            variant="primary"
            busy={state.busy}
            disabled={state.disabled || "error" in said}
            {...("turns" in said
              ? pressSends(
                  shared,
                  "move-turns",
                  { to: "runs", change: { action: "move-turns", project: data.project, from, to, turns: said.turns, revision } },
                  runs,
                  close,
                )
              : NOTHING)}
          >
            Move turns
          </PressButton>
        </>
      }
    >
      <p>You · The project's total stays at {authorized} turns.</p>
      <div className="team-coordinator-pair">
        <Select label="From" value={from} onChange={(e) => setFrom(e.target.value)}>
          {runs.map(option)}
        </Select>
        <Select label="To" value={to} onChange={(e) => setTo(e.target.value)}>
          {runs.map(option)}
        </Select>
      </div>
      <NumberField
        label="Turns to move"
        unit="turns"
        min={1}
        max={Math.max(1, spare(runs.find((r) => r.id === from) ?? runs[0]))}
        value={typed}
        help={amount.dropped ? MOVED : undefined}
        onChange={(e) => amount.choose(e.target.value)}
      />
      <p className="team-limit-says" role="status">
        {"text" in said ? said.text : typed ? said.error : ""}
      </p>
      {outcome("move-turns")}
    </Dialog>
  );
}
