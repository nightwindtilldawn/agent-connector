// The Team page: one project's leader, its one conversation, its plan, its workstreams, tasks with their rubrics, what
// waits for the owner, and the run's status (docs/team.md, "The Team page"). It appears only where the owner turned
// Team on for the project, and it is not the default view.
//
// It reads the engine's owner routes through web/src/team-source.ts, joins them with what the workbench holds in
// web/src/team-compose.ts, and computes every sentence and count in web/src/team-view.ts. Controls are the shared
// components of web/src/ui/. An agent's words are always shown as inert text beside who wrote them.
import { Fragment, type ReactNode, type RefObject, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { TEAM_DEFAULTS, TEAM_LIMITS, TEAM_UPDATES_SHOWN } from "../../src/api-types.ts";
import { CHECKED_WHEN_NAMED, SESSION_KEY } from "./roles-view.ts";
import { composeTeam, rolesHeld, type TeamContext } from "./team-compose.ts";
import type { TeamAction, TeamPageData, TeamPermission, TeamTask, TeamWorkstream } from "./team-contract.ts";
import { arriveAt, onceOnSummary } from "./team-jump.ts";
import { MOVED } from "./team-pick.ts";
import { IDLE, oneAtATime, type Sending } from "./team-sending.ts";
import { act, loadTeam, SAMPLE_ONLY, sampleState, type TeamAsks, type TeamLoad } from "./team-source.ts";
import {
  aboutTask,
  absentParts,
  adriftAs,
  advised,
  asideAs,
  blockedAs,
  blockedForOwner,
  canReassign,
  changedAfterApproval,
  changedText,
  clock,
  confirmWaits,
  conversation,
  criterionClaims,
  criterionSaid,
  describeChange,
  DID,
  earlierVerdicts,
  type Filter,
  type FoundLine,
  foundOn,
  fromRun,
  heldAdrift,
  heldFirst,
  heldFor,
  inEarlier,
  lastTurn,
  leaderChange,
  leaderChanged,
  leaderChoices,
  leaderOthers,
  leaderKey,
  leaderLabel,
  leaderMode,
  leaderState,
  loopLines,
  markSaid,
  marksOf,
  messagingOff,
  missingText,
  type Need,
  needs,
  needsOwner,
  overwrites,
  notices,
  type PagePart,
  pageParts,
  pageState,
  partName,
  planBy,
  planTarget,
  runEvent,
  reviewSilent,
  runMeter,
  runOpen,
  sessionChoices,
  sessionName,
  sessionOf,
  SETTLING,
  startBilling,
  startLeaders,
  STOP_QUESTION,
  leaderUntold,
  stoppedAs,
  type StreamDraft,
  streamName,
  streamRows,
  type TaskAct,
  taskActs,
  taskState,
  taskNeeds,
  tasksIn,
  troubledTurns,
  turnEnding,
  turnsCounted,
  updateText,
  wakeFor,
  waitsAs,
  wakeRows,
  whyYours,
  workOf,
} from "./team-view.ts";
import { ReportView } from "./ReportView.tsx";
import { PickSelect, PressButton, quoted, RefusedHere, Said, type Shared, usePick, useUnsaved, Who } from "./TeamParts.tsx";
import { type PlanEdit, PlanView } from "./TeamPlan.tsx";
import {
  Actions,
  Badge,
  Card,
  CardHelp,
  Checkbox,
  ChoiceList,
  Confirm,
  Disclosure,
  EmptyState,
  FieldMessage,
  Notice,
  NumberField,
  Segmented,
  StatusItem,
  StatusList,
  TextArea,
  TextField,
} from "./ui/index.ts";
import { watchQuery } from "./watchQuery.ts";
import "./team.css";

type Props = {
  project: { id: string; name: string };
  /** What the workbench knows already: the board, the sessions, the owner's placements and the open requests. */
  context: Omit<TeamContext, "project">;
  /** Engine change events: the page reads its data again on each. */
  changes: EventTarget;
  /** Whether the board has this task, in this project or moved out of it, so the page can offer to open it there. */
  hasTask: (task: string) => boolean;
  openTask: (task: string) => void;
  openSession: (session: string) => void;
  /** Opens Settings at Messaging. The page never changes that setting itself. */
  openMessaging: () => void;
};

type Tab = "talk" | "plan" | "tasks";
const ALL = "";
const key = (filter: Filter) => filter ?? ALL;

/** The page's parts in the order they are shown at its width now, measured before anything is painted. */
function useParts(): [(body: HTMLElement | null) => void, readonly PagePart[]] {
  const [body, ref] = useState<HTMLElement | null>(null);
  const [parts, order] = useState(() => pageParts(Number.POSITIVE_INFINITY));
  useLayoutEffect(() => {
    if (!body) return;
    const measure = () => order(pageParts(body.getBoundingClientRect().width));
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(body);
    return () => watch.disconnect();
  }, [body]);
  return [ref, parts];
}

export function TeamPage({ project, context, changes, hasTask, openTask, openSession, openMessaging }: Props) {
  const [load, show] = useState<TeamLoad>();
  const [filter, setFilter] = useState<Filter>(null);
  // The plan's edit is the project's own, or the sample's. The page opens on one that isn't saved: it was taken away with it open.
  const [edit, keepEdit, savedEdit] = useUnsaved<PlanEdit>(`plan:${sampleState() === null ? project.id : "sample"}`);
  const [tab, setTab] = useState<Tab>(edit ? "plan" : "talk");
  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  const [sending, setSending] = useState<Sending>(IDLE);
  const [sender] = useState(() => oneAtATime(act, setSending));
  // Where the reasons of changes that weren't made are shown now. One whose control is gone is said at the top instead.
  const [placed, setPlaced] = useState<readonly string[]>([]);
  const [refresh] = useState(() => new EventTarget());
  const streamsLabel = useId();
  const leading = useRef<HTMLElement>(null);
  // Where a control that jumps takes the owner: the shown part's heading, or the task's own. A new object is a new jump.
  const heading = useRef<HTMLHeadingElement>(null);
  const jumpedTo = useRef<HTMLSpanElement>(null);
  const [jump, setJump] = useState<{ to: "plan" | "task" } | null>(null);
  useLayoutEffect(() => {
    if (jump) arriveAt((jump.to === "task" && jumpedTo.current?.closest("summary")) || heading.current);
  }, [jump]);
  const [body, parts] = useParts();
  // What each read asks for, as things stand when it is made. The workbench lists only the newest sessions, so those of
  // the run and of the project's roles that it doesn't have are looked up.
  const [updates, read] = useState(TEAM_UPDATES_SHOWN);
  const asks = useRef<TeamAsks>({});
  useEffect(() => {
    asks.current = { updates, listed: context.sessions.map((s) => s.key), also: rolesHeld(context.board, project.id) };
  });
  useEffect(() => {
    if (updates !== TEAM_UPDATES_SHOWN) refresh.dispatchEvent(new Event("change"));
  }, [updates, refresh]);

  useEffect(() => {
    const again = () => refresh.dispatchEvent(new Event("change"));
    changes.addEventListener("change", again);
    const stop = watchQuery(
      refresh,
      (signal) => loadTeam(project.id, signal, undefined, asks.current),
      // A read that fails keeps what the page last showed, the owner's unsaved text included, and says so.
      (next) => show((last) => (next.state === "failed" && last?.state === "ready" ? { ...last, stale: true } : next)),
      () => show((last) => (last?.state === "ready" ? { ...last, stale: true } : { state: "failed" })),
    );
    return () => {
      changes.removeEventListener("change", again);
      stop();
    };
  }, [changes, project.id, refresh]);

  /** Whatever the answer, the page reads its data again: it shows what is true now. */
  const send = useCallback(
    async (id: string, action: TeamAction) => {
      const done = await sender.press(id, action);
      refresh.dispatchEvent(new Event("change"));
      return done;
    },
    [refresh, sender],
  );
  const place = useCallback((id: string) => {
    setPlaced((ids) => [...ids, id]);
    return () => setPlaced((ids) => ids.toSpliced(ids.indexOf(id), 1));
  }, []);
  const again = (
    <PressButton subject="again" onPress={() => refresh.dispatchEvent(new Event("change"))}>
      Try again
    </PressButton>
  );

  if (!load)
    return (
      <div className="team">
        <Notice tone="neutral">Reading the team…</Notice>
      </div>
    );
  if (load.state === "unbuilt" || load.state === "failed")
    return (
      <div className="team">
        <h1>{project.name}</h1>
        {load.state === "unbuilt" ? (
          <Notice tone="info" title="Team isn't in this engine yet" live={false}>
            Team is turned on for this project, but the running engine has no Team records to show. Nothing is sent to any agent.
          </Notice>
        ) : (
          <Notice tone="danger" title="Team not updated" actions={again}>
            Agent Connector didn't answer. Nothing changed.
          </Notice>
        )}
      </div>
    );

  const sample = load.state === "sample";
  const data = load.state === "sample" ? load.data : composeTeam(load.answers, { ...context, project: project.id });
  const state = pageState(data);
  const rows = streamRows(data);
  const shown = rows.some((r) => r.id === filter) ? filter : null;
  const waiting = needs(data, shown);
  const shared: Shared = {
    data,
    send,
    control: (id) => ({ busy: sending.busy === id, disabled: sending.busy !== null && sending.busy !== id }),
    outcome: (id) =>
      sending.refused
        .filter((r) => r.id === id)
        .map((r) => (
          <RefusedHere key={r.id} id={id} info={r.message === SAMPLE_ONLY} place={place}>
            {r.message}
          </RefusedHere>
        )),
  };
  const unplaced = sending.refused.filter((r) => !placed.includes(r.id));
  const seeTask = (task: string) => {
    const t = [data, ...data.earlier].flatMap((of) => of.tasks).find((x) => x.id === task);
    if (t && shown !== null && t.workstream !== shown) setFilter(null);
    setOpenTaskId(task);
    setTab("tasks");
    setJump({ to: "task" });
  };
  const seePlan = () => {
    setTab("plan");
    setJump({ to: "plan" });
  };
  const inPlan = (task: string) => !sample && hasTask(task);
  const part: Record<PagePart, ReactNode> = {
    streams: (
      <nav className="team-streams" aria-label="Workstreams">
        <h2 id={streamsLabel}>Workstreams</h2>
        <ChoiceList
          value={key(shown)}
          labelledBy={streamsLabel}
          onChange={(v) => setFilter(v === ALL ? null : v)}
          options={rows.map((r) => [key(r.id), r.name, r.needs ? `${r.note} · ${r.needs} ${r.needs === 1 ? "needs" : "need"} you` : r.note] as const)}
        />
        <Leader {...shared} section={leading} openSession={sample ? undefined : openSession} />
        <WhatLeadersRead {...shared} />
      </nav>
    ),
    main: (
      <main className="team-main">
        <div className="team-main-head">
          <h2 ref={heading}>{tab === "plan" ? "The run's plan" : shown === null ? "All workstreams" : streamName(data, shown)}</h2>
          <Segmented
            label="What to show"
            value={tab}
            onChange={setTab}
            options={[
              ["talk", "Conversation"],
              ["plan", "Plan"],
              ["tasks", "Tasks and rubrics"],
            ]}
          />
        </div>
        {tab === "talk" && (
          <Conversation data={data} filter={shown} seeTask={seeTask} seeEarlier={sample ? undefined : () => read((n) => n + TEAM_UPDATES_SHOWN)} />
        )}
        {tab === "plan" && <PlanView {...shared} edit={edit ?? null} setEdit={(next) => keepEdit(next ?? undefined)} savedEdit={savedEdit} />}
        {tab === "tasks" && <Tasks {...shared} filter={shown} open={openTaskId} heading={jumpedTo} openTask={openTask} inPlan={inPlan} />}
        {tab === "talk" && data.leader && (
          <div className="team-reply">
            <Actions align="end">
              <PressButton
                subject={data.leader.session}
                disabled={sample || sessionOf(data, data.leader.session)?.open !== true}
                onPress={() => data.leader && openSession(data.leader.session)}
              >
                Reply in the leader's conversation
              </PressButton>
            </Actions>
          </div>
        )}
      </main>
    ),
    side: (
      <aside className="team-side" aria-label="Decisions and run status">
        <section aria-label="Needs you">
          <h2>{waiting.length ? `Needs you (${waiting.length})` : "Needs you"}</h2>
          {waiting.length === 0 ? (
            <EmptyState>{shown === null ? "Nothing needs you." : "Nothing needs you in this workstream."}</EmptyState>
          ) : (
            <div className="ui-stack">
              {waiting.map((n) => (
                <NeedCard
                  key={n.id}
                  {...shared}
                  data={"earlier" in n ? inEarlier(data, n.earlier) : data}
                  need={n}
                  seeTask={seeTask}
                  seePlan={seePlan}
                  seeLeader={() => arriveAt(leading.current?.querySelector("select"))}
                  openTask={openTask}
                  inPlan={inPlan}
                  openSession={sample ? undefined : openSession}
                  openMessaging={openMessaging}
                />
              ))}
            </div>
          )}
          {data.moreLoops && <FieldMessage tone="info">More sessions wait on each other than are listed here.</FieldMessage>}
        </section>
        <RunStatus {...shared} openMessaging={openMessaging} />
      </aside>
    ),
  };

  return (
    <div className="team" data-state={state} data-sample={sample || undefined}>
      <header className="team-head">
        <div className="team-title">
          <h1>{sample ? "Sample project" : project.name}</h1>
          {sample && (
            <Badge tone="warning" icon>
              Made-up data
            </Badge>
          )}
          <Badge tone={state === "running" ? "success" : state === "limit" ? "warning" : "neutral"} icon={state === "limit"}>
            {
              {
                "no-run": "No run",
                ended: "Run ended",
                "paused-all": "Everything paused",
                paused: "Run paused",
                limit: "Turn limit reached",
                nothing: "Nothing to do",
                running: "Running",
              }[state]
            }
          </Badge>
        </div>
        <Actions>
          <PressButton
            variant={data.pausedAll ? "primary" : "secondary"}
            aria-pressed={data.pausedAll}
            {...shared.control("pause-all")}
            subject={data.pausedAll ? "resume-all" : "pause-all"}
            onPress={() => send("pause-all", { to: "runs", change: { action: data.pausedAll ? "resume-all" : "pause-all" } })}
          >
            {data.pausedAll ? "Resume all" : "Pause all"}
          </PressButton>
        </Actions>
      </header>
      {shared.outcome("pause-all")}
      {unplaced.length > 0 && (
        <div className="team-refused">
          {unplaced.map((r) => {
            const task = aboutTask(data, r.action);
            return (
              <Notice
                key={r.id}
                tone={r.message === SAMPLE_ONLY ? "info" : "danger"}
                title={task ? `Not done, for “${task}”` : "Your last change wasn't made"}
                actions={
                  <PressButton size="sm" subject={r.id} onPress={() => sender.dismiss(r.id)}>
                    OK
                  </PressButton>
                }
              >
                {r.message}
              </Notice>
            );
          })}
        </div>
      )}
      {load.state === "sample" && (
        <Notice tone="warning" title="Nothing on this page is real" live={false}>
          It shows made-up data ({load.sample}), because its address asks for a sample. Your project isn't read, and nothing you press is sent.
        </Notice>
      )}
      {load.state === "ready" && load.stale && (
        <Notice tone="danger" title="Team not updated" actions={again}>
          Agent Connector didn't answer, so this may be out of date.
        </Notice>
      )}
      {/* Pause all is said at the top of every view (PausedNotice.tsx). A sample's isn't the app's, so it is said here. */}
      {notices(data)
        .filter((n) => sample || n.id !== "paused-all")
        .map((n) => (
          <Notice key={n.id} tone={n.tone} title={n.title} live={false}>
            {n.text}
          </Notice>
        ))}

      <div className="team-body" ref={body}>
        {parts.map((p) => (
          <Fragment key={p}>{part[p]}</Fragment>
        ))}
      </div>
    </div>
  );
}

// ---- the leader ----

export function Leader({
  data,
  send,
  control,
  outcome,
  openSession,
  section,
}: Shared & { openSession?: (session: string) => void; section: RefObject<HTMLElement | null> }) {
  const leader = leaderState(data);
  const current = data.leader ? sessionOf(data, data.leader.session) : undefined;
  const choices = leaderChoices(data);
  const others = leaderOthers(data);
  const named = { sessions: [...data.sessions, ...others.filter((o) => !sessionOf(data, o.session))] };
  // A choice made over one run and its leader is never applied to what came instead. Without one nobody is picked for
  // the owner: a run or a project that nobody leads waits for them to choose.
  const stands = data.leader?.session ?? "";
  const pick = usePick(
    `${runOpen(data) ? data.run?.id : ""}:${data.leader?.designation ?? ""}`,
    stands,
    data.candidates && [...choices, ...others.map((o) => o.session)],
  );
  const change = pick.value ? leaderChange(data, pick.value) : null;
  // One that no list has: its key, checked by the engine like any other.
  const [typed, type] = useState("");
  const entered = SESSION_KEY.test(typed.trim()) ? typed.trim() : "";
  const byKey = entered ? leaderChange(data, entered) : null;
  const why = [change, byKey].find((c) => c?.label === null);
  const lane = data.leader ? data.leader.scope : (data.runScope?.workstream ?? null);
  return (
    <section className="team-leader" aria-label="Leader" ref={section}>
      <h2>Leader</h2>
      <StatusList wrap>
        <StatusItem
          tone={leader.tone}
          label={data.leader ? <Who data={data} session={data.leader.session} /> : runOpen(data) ? "Nobody leads this run" : "Nobody leads this project"}
          value={leader.label}
          note={leader.note ?? (data.leader ? `${leaderMode(data.leader)}.` : undefined)}
        />
      </StatusList>
      {lane !== null && (
        <p className="team-meta">{data.leader ? `Leads ${partName(data, lane)} only.` : `This run is led for ${partName(data, lane)} only.`}</p>
      )}
      {choices.length + others.length > 0 && (
        <div className="ui-form-row">
          <PickSelect
            label={data.leader ? "Change leader" : "Choose a leader"}
            pick={pick}
            options={choices}
            others={{ label: "Other sessions (checked when you make one leader)", options: others.map((o) => o.session) }}
            name={(c) => sessionName(named, c)}
            none={pick.value || pick.dropped === "gone" ? undefined : "Choose a session"}
            disabled={control("choose-leader").busy}
          />
          <PressButton
            variant={["reappoint", "none", "planless"].includes(leader.state) ? "primary" : "secondary"}
            {...control("choose-leader")}
            disabled={control("choose-leader").disabled || !change || change.label === null}
            subject={JSON.stringify(change)}
            onPress={() => change && change.label !== null && send("choose-leader", change.action)}
          >
            {change?.label ?? "Make leader"}
          </PressButton>
        </div>
      )}
      <Disclosure summary="A session that isn't listed">
        <div className="ui-stack">
          <TextField
            label="Its key"
            placeholder="agent:session id"
            spellCheck={false}
            value={typed}
            disabled={control("choose-leader:key").busy}
            error={typed.trim() && !entered ? "Enter the key as agent:session id, for example claude:0a1b2c3d." : undefined}
            help={byKey === null && entered ? "It leads already." : undefined}
            onChange={(e) => type(e.target.value)}
          />
          <Actions>
            <PressButton
              {...control("choose-leader:key")}
              disabled={control("choose-leader:key").disabled || !byKey || byKey.label === null}
              subject={JSON.stringify(byKey)}
              onPress={async () => {
                if (byKey && byKey.label !== null && (await send("choose-leader:key", byKey.action))) type("");
              }}
            >
              Make it leader
            </PressButton>
          </Actions>
          {outcome("choose-leader:key")}
        </div>
      </Disclosure>
      {why?.label === null && <FieldMessage tone="info">{why.why}</FieldMessage>}
      {(entered || others.some((o) => o.session === pick.value)) && !why && (
        <FieldMessage tone="info">Agent Connector checks this session when you make it leader: {CHECKED_WHEN_NAMED}</FieldMessage>
      )}
      {outcome("choose-leader")}
      {(leader.state === "closed" || leader.state === "held") && current && openSession && (
        <Actions>
          <PressButton size="sm" subject={current.session} onPress={() => openSession(current.session)}>
            Open its conversation
          </PressButton>
        </Actions>
      )}
    </section>
  );
}

/** What a leader may read of the project's workstreams to plan: each name, with the owner's one line, unless hidden. */
function WhatLeadersRead(shared: Shared) {
  const streams = shared.data.workstreams.filter((w) => !w.archived);
  if (!streams.length) return null;
  const hidden = streams.filter((w) => w.hiddenFromAgents).length;
  return (
    <Disclosure summary="What leaders can read" meta={hidden ? `${hidden} hidden` : undefined} className="team-read">
      <p className="team-meta">To plan, a leader reads each workstream's name and one line from you. Nothing else of it.</p>
      {streams.map((w) => (
        <StreamNote key={w.id} {...shared} stream={w} />
      ))}
    </Disclosure>
  );
}

function StreamNote({ stream, send, control, outcome }: Shared & { stream: TeamWorkstream }) {
  // Only what the owner touches here: the rest shows, and stays, as it is stored, whoever changes it meanwhile.
  const [draft = {}, setDraft, saved] = useUnsaved<StreamDraft>(`stream:${stream.id}`);
  const change = describeChange(stream, draft);
  const id = `stream:${stream.id}`;
  // While it is being saved the fields wait: what is shown is what is sent.
  const { busy } = control(id);
  return (
    <Disclosure summary={stream.name} meta={stream.hiddenFromAgents ? "Hidden" : undefined}>
      <div className="ui-stack">
        <TextArea
          label="What it is for"
          rows={2}
          disabled={busy}
          maxLength={TEAM_LIMITS.workstreamPurposeChars}
          value={draft.purpose ?? stream.purpose}
          help={overwrites(stream, draft) ?? undefined}
          // One line, as the engine stores it.
          onChange={(e) => setDraft({ ...draft, purpose: e.target.value.replace(/[\r\n]+/g, " "), over: draft.over ?? stream.purpose })}
        />
        <Checkbox
          label="Hide from agents"
          help="No leader reads its name or this line."
          disabled={busy}
          checked={draft.hidden ?? stream.hiddenFromAgents}
          onChange={(e) => setDraft({ ...draft, hidden: e.target.checked })}
        />
        <Actions>
          <PressButton
            size="sm"
            aria-label={`Save what leaders read of ${stream.name}`}
            {...control(id)}
            disabled={control(id).disabled || !change}
            subject={JSON.stringify(change)}
            onPress={async () => {
              if (change && (await send(id, { to: "plans", change }))) saved(draft);
            }}
          >
            Save
          </PressButton>
        </Actions>
        {outcome(id)}
      </div>
    </Disclosure>
  );
}

// ---- the conversation ----

export function Conversation({
  data,
  filter,
  seeTask,
  seeEarlier,
}: {
  data: TeamPageData;
  filter: Filter;
  seeTask: (task: string) => void;
  /** Reads more of the run's updates than are shown. */
  seeEarlier?: () => void;
}) {
  const blocks = conversation(data, filter);
  if (!blocks.length) return <EmptyState>No run yet. Start one to give the leader a goal.</EmptyState>;
  return (
    <ol className="team-talk" aria-label="Conversation with the leader">
      {!!data.moreUpdates && (
        <li className="team-divider">
          <span>
            {data.moreUpdates === 1 ? "1 earlier update from an agent isn't shown." : `${data.moreUpdates} earlier updates from agents aren't shown.`}
          </span>
          <PressButton size="sm" variant="quiet" disabled={!seeEarlier} subject="earlier" onPress={() => seeEarlier?.()}>
            Show earlier updates
          </PressButton>
        </li>
      )}
      {blocks.map((b) => {
        if (b.kind === "updates")
          return (
            <li key={b.id} className="team-updates">
              <div className="team-updates-head">
                <span>Updates from agents</span>
                <time dateTime={new Date(b.at).toISOString()}>{clock(b.at)}</time>
              </div>
              {b.entries.map((e) => {
                const text = updateText(e);
                return (
                  <div key={e.id} className="team-update">
                    <div className="team-meta">
                      <Who data={data} session={e.session} /> · {DID[e.did]} · {streamName(data, e.workstream)}
                    </div>
                    <p className="team-agent-text">{text.summary}</p>
                    <Actions>
                      {e.task && (
                        <PressButton size="sm" variant="quiet" subject={e.task} onPress={() => e.task && seeTask(e.task)}>
                          View rubric
                        </PressButton>
                      )}
                    </Actions>
                    {(text.original || text.report) && (
                      <Disclosure summary={text.more}>
                        {text.original && <Said by={sessionName(data, e.session)}>{text.original}</Said>}
                        {text.report && <ReportView {...text.report} />}
                      </Disclosure>
                    )}
                  </div>
                );
              })}
            </li>
          );
        const e = b.entry;
        if (e.kind === "owner")
          return (
            <li key={e.id} className="team-line team-line--owner">
              <div className="team-meta">You · {clock(e.at)}</div>
              <p className="team-bubble">{e.text}</p>
            </li>
          );
        if (e.kind === "to-leader")
          return (
            <li key={e.id} className="team-line">
              <div className="team-meta">Message to the leader · {clock(e.at)}</div>
              <p className="team-agent-text">{e.text}</p>
            </li>
          );
        if (e.kind === "leader-said")
          return (
            <li key={e.id} className="team-line">
              <div className="team-meta">
                <b>Leader</b> · <Who data={data} session={e.session} /> · {clock(e.at)}
              </div>
              <p className="team-agent-text">{e.text}</p>
            </li>
          );
        return (
          <li key={e.id} className="team-divider">
            <span>
              {e.kind === "leader-changed" ? leaderChanged(data, e.to) : e.kind === "missing" ? missingText(data, e) : runEvent(e.event)} {clock(e.at)}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

// ---- tasks and rubrics ----

/**
 * What the owner can press for a task, with more beside it, and why the last press wasn't made. Each control belongs to
 * what it was drawn for: a newer proposal, mark, claim or revision gets a new one. `lead`: the first settles what the
 * owner is shown the task for, so it stands out. In a task's own row every one of them is only something they can do.
 */
function TaskActs({
  acts,
  at,
  lead,
  first,
  send,
  control,
  outcome,
  children,
}: Shared & { acts: TaskAct[]; at: string; lead?: boolean; first?: ReactNode; children?: ReactNode }) {
  const id = (a: TaskAct) => `${at}:${a.act}`;
  return (
    <>
      <Actions>
        {first}
        {acts.map((a, i) =>
          a.question ? (
            <Confirm
              key={a.act}
              label={a.label}
              question={a.question}
              danger={a.danger}
              size="sm"
              subject={a.subject}
              disabled={control(id(a)).disabled}
              onConfirm={() => send(id(a), a.action)}
            />
          ) : (
            <PressButton
              key={`${a.act}:${a.subject}`}
              size="sm"
              variant={lead && i === 0 ? "primary" : "secondary"}
              {...control(id(a))}
              subject={JSON.stringify(a.action)}
              onPress={() => send(id(a), a.action)}
            >
              {a.label}
            </PressButton>
          ),
        )}
        {children}
      </Actions>
      {acts.map(
        (a) =>
          a.leaves && (
            <p key={a.act} className="team-meta">
              “{a.label}”: {a.leaves}
            </p>
          ),
      )}
      {acts.map((a) => (
        <Fragment key={a.act}>{outcome(id(a))}</Fragment>
      ))}
    </>
  );
}

type TaskLinks = { openTask: (task: string) => void; inPlan: (task: string) => boolean };

/** `heading` is given the title of the task that is `open`: a control that shows a task moves the focus there. */
export function Tasks({
  filter,
  open,
  heading,
  ...rest
}: Shared & TaskLinks & { filter: Filter; open: string | null; heading?: RefObject<HTMLSpanElement | null> }) {
  const { data } = rest;
  const list = tasksIn(data, filter);
  const rows = (of: TeamPageData, tasks: TeamTask[]) =>
    tasks.map((t) => (
      <TaskRow key={t.id + (open === t.id ? ":open" : "")} {...rest} data={of} task={t} open={open === t.id} heading={open === t.id ? heading : undefined} />
    ));
  // Of a run that isn't shown, only what still waits for the owner.
  const earlier = data.earlier.flatMap(({ run }) => {
    const of = inEarlier(data, run.id);
    const waiting = tasksIn(of, filter).filter((t) => taskNeeds(of, t).length);
    return waiting.length ? [{ of, run, waiting }] : [];
  });
  return (
    <div className="team-tasks" onKeyDown={onceOnSummary}>
      {list.length ? (
        <>
          <p className="ui-group-help">Each task with how it will be judged: what its worker reports, and what its latest review that counts found.</p>
          {rows(data, list)}
        </>
      ) : (
        <EmptyState>{data.run ? "No tasks here yet. They are created when you approve a plan." : "No run yet, so no tasks."}</EmptyState>
      )}
      {earlier.map(({ of, run, waiting }) => (
        <section key={run.id} className="team-tasks" aria-label={fromRun(run)}>
          <h3>{fromRun(run)}</h3>
          <p className="ui-group-help">What still waits for you in it. The run shown now doesn't touch these tasks.</p>
          {rows(of, waiting)}
        </section>
      ))}
    </div>
  );
}

/** What was found about a task, in a list of why it is the owner's. A long list of files is folded away, with how many there are. */
const Found = ({ lines }: { lines: FoundLine[] }) =>
  lines.map(({ line, files }) => (
    <li key={JSON.stringify([line, files?.names])}>
      {line}
      {files && (
        <Disclosure summary={files.label}>
          <ul className="team-files">
            {files.names.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
          {files.rest && <p className="team-meta">{files.rest}</p>}
        </Disclosure>
      )}
    </li>
  ));

function TaskRow({
  task,
  open,
  heading,
  openTask,
  inPlan,
  ...shared
}: Shared & TaskLinks & { task: TeamTask; open: boolean; heading?: RefObject<HTMLSpanElement | null> }) {
  const { data } = shared;
  const state = taskState(data, task);
  const acts = taskActs(data, task);
  const turn = lastTurn(data, task);
  const stopped = stoppedAs(data, task);
  const aside = runOpen(data) ? asideAs(data, task) : null;
  const notTold = leaderUntold(data, task);
  const found = foundOn(data, task);
  const earlier = earlierVerdicts(data, task);
  const waits = waitsAs(data, task);
  const adrift = adriftAs(data, task);
  const silent = reviewSilent(data, task);
  // Where its latest work isn't from the session that has it now.
  const author = workOf(data, task)?.proposal?.by;
  // Its marks as they stand, then what else makes its proposed work the owner's.
  const marks = marksOf(data, task).map((r) => markSaid(data, task, r));
  const reasons = [
    ...marks,
    ...whyYours(data, task).filter((why) => !marks.includes(why)),
    ...(stopped ? [stopped.says] : []),
    ...(aside ? [aside.says] : []),
    ...(notTold ? [notTold] : []),
  ];
  return (
    <Disclosure
      className="team-task"
      section
      open={open}
      summary={
        <span className="team-task-summary">
          <span className="team-task-title" ref={heading}>
            {task.title}
          </span>
          <Badge tone={state.tone} icon={state.tone === "warning"}>
            {state.label}
          </Badge>
        </span>
      }
    >
      <p className="team-meta">
        {streamName(data, task.workstream)} · Worker: {task.agent ? <Who data={data} session={task.agent} /> : "nobody named"} · Reviewer:{" "}
        {task.reviewer ? <Who data={data} session={task.reviewer} /> : "nobody named"}
        {task.holder && task.holder !== task.agent && (
          <>
            {" "}
            · Held by <Who data={data} session={task.holder} />
          </>
        )}
        {author && author !== (task.holder ?? task.agent) && (
          <>
            {" "}
            · Its latest work is from <Who data={data} session={author} />
          </>
        )}
      </p>
      {earlier && <p className="team-meta">{earlier}</p>}
      {advised(data, task).map((said) => (
        <p key={said} className="team-meta">
          {said}
        </p>
      ))}
      {waits && <p className="team-meta">{waits}</p>}
      {task.objective && <p className="team-agent-text">{task.objective}</p>}
      {task.dependencies.length > 0 && (
        <p className="team-meta">
          After:{" "}
          {task.dependencies
            .map((d) => data.tasks.find((x) => x.id === d)?.title)
            .map((title) => (title === undefined ? "a task outside this run" : quoted([title])))
            .join(", ")}
        </p>
      )}
      <h3>Rubric</h3>
      {task.criteria.length ? (
        <ol className="team-rubric">
          {task.criteria.map((c, i) => {
            const claims = criterionClaims(c, silent);
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: a criterion is its position in the task's revision, and two may read the same
              <li key={i}>
                <span>{c.text}</span>
                <span className="team-meta">
                  Worker: {claims.worker}
                  {c.by && (
                    <>
                      , by <Who data={data} session={c.by} />
                    </>
                  )}{" "}
                  · Reviewer:{" "}
                  {claims.tone === "neutral" ? (
                    claims.reviewer
                  ) : (
                    <Badge tone={claims.tone} icon>
                      {claims.reviewer}
                    </Badge>
                  )}
                </span>
                {criterionSaid(data, task, i).map((s, n) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: what was said of one criterion is a fixed list, and two may read the same
                  <Said key={n} by={s.by}>
                    {s.text}
                  </Said>
                ))}
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="team-meta">No criteria.</p>
      )}
      {changedAfterApproval(task) && !aside && <FieldMessage tone="warning">{changedText(data, task)}</FieldMessage>}
      {adrift && !stopped && !aside && <FieldMessage tone="warning">{adrift}</FieldMessage>}
      {reasons.length > 0 && (
        <div>
          <h3>Yours to decide</h3>
          <ul className="team-reasons">
            {reasons.map((r) => (
              <li key={r}>{r}</li>
            ))}
            <Found lines={found} />
          </ul>
        </div>
      )}
      {task.blocker && task.holder && <Said by={sessionName(data, task.holder)}>{task.blocker}</Said>}
      {task.column === "blocked" && task.holder && <p className="team-meta">{blockedAs(data, task)}</p>}
      {turn && (
        <p className="team-meta">
          The last turn of <Who data={data} session={task.holder} /> {turnEnding(turn)}.
        </p>
      )}
      {task.settling && <FieldMessage tone="info">{SETTLING}</FieldMessage>}
      {acts.length > 0 && <TaskActs {...shared} acts={acts} at={`row:${task.id}`} />}
      {canReassign(data, task) && <Named {...shared} task={task} />}
      {inPlan(task.id) && (
        <Actions>
          <PressButton size="sm" subject={task.id} onPress={() => openTask(task.id)}>
            Open in Plan
          </PressButton>
        </Actions>
      )}
    </Disclosure>
  );
}

/** Who the owner names to do a task and to review it. Naming a worker has the engine offer it the task. It gives neither a role. */
function Named({ data, send, control, outcome, task }: Shared & { task: TeamTask }) {
  const sessions = sessionChoices(data, task.agent, task.reviewer);
  // Each choice is over the name that stands: one changed elsewhere meanwhile is shown, and a choice over it is dropped.
  const agent = usePick(`agent:${task.agent ?? ""}`, task.agent ?? "", data.candidates && sessions);
  const reviewer = usePick(`reviewer:${task.reviewer ?? ""}`, task.reviewer ?? "", data.candidates && sessions);
  const held = heldFirst(data, task);
  const row = (
    id: string,
    label: string,
    pick: typeof agent,
    now: string | null,
    change: (session: string | null) => Extract<TeamAction, { to: "runs" }>["change"],
  ) => (
    <>
      <div className="ui-form-row">
        <PickSelect label={label} pick={pick} options={sessions} name={(s) => sessionName(data, s)} none="Nobody" disabled={control(id).busy} />
        <PressButton
          size="sm"
          aria-label={`Save the ${label.toLowerCase()} of ${task.title}`}
          {...control(id)}
          disabled={control(id).disabled || pick.dropped === "gone" || pick.value === (now ?? "")}
          subject={JSON.stringify(change(pick.value || null))}
          onPress={() => send(id, { to: "runs", change: change(pick.value || null) })}
        >
          Save
        </PressButton>
      </div>
      {outcome(id)}
    </>
  );
  return (
    <Disclosure summary="Change who does or reviews it">
      <div className="ui-stack">
        {held ? (
          <FieldMessage tone="info">{held}</FieldMessage>
        ) : (
          row(`agent:${task.id}`, "Worker", agent, task.agent, (s) => ({ action: "set-agent", task: task.id, agent: s }))
        )}
        {row(`reviewer:${task.id}`, "Reviewer", reviewer, task.reviewer, (s) => ({ action: "set-reviewer", task: task.id, reviewer: s }))}
        {!held && <p className="team-meta">A worker you name is offered the task once it can start, and claims it at once by accepting.</p>}
        <p className="team-meta">
          Naming a reviewer gives it no role: a session reviews only with the reviewer's role for the part of this project the task is in.
        </p>
      </div>
    </Disclosure>
  );
}

// ---- what needs the owner ----

/** What a session asks, by the engine's word for it. */
const ASKS: Record<TeamPermission["kind"], { title: string; badge: string; about: (p: TeamPermission) => string }> = {
  permission: { title: "A session asks permission", badge: "Permission", about: (p) => `your answer about ${p.title}` },
  question: { title: "A session asks you something", badge: "Question", about: () => "your answer to its question" },
  plan: { title: "A session shows you its own plan", badge: "Its plan", about: () => "your decision on it" },
};

export function NeedCard({
  need,
  seeTask,
  seePlan,
  seeLeader,
  openTask,
  inPlan,
  openSession,
  openMessaging,
  ...shared
}: Shared &
  TaskLinks & {
    need: Need;
    openMessaging: () => void;
    seeTask: (task: string) => void;
    seePlan: () => void;
    seeLeader: () => void;
    openSession?: (session: string) => void;
  }) {
  const { data, send, control, outcome } = shared;
  const stream = need.workstream === null ? "All workstreams" : streamName(data, need.workstream);
  // The data is its own run's: which one that is, where it isn't the one shown.
  const where = "earlier" in need && need.earlier && data.run ? `${fromRun(data.run)} · ${stream}` : stream;
  if (need.kind === "messaging")
    return (
      <Card title="Agent messaging is off" status={<Badge tone="warning">Nothing is sent</Badge>}>
        <CardHelp>{messagingOff(data)}</CardHelp>
        <CardHelp>“Require first-contact approval” can stay on.</CardHelp>
        <Actions>
          <PressButton size="sm" variant="primary" subject="messaging" onPress={openMessaging}>
            Open Messaging settings
          </PressButton>
        </Actions>
      </Card>
    );
  if (need.kind === "hidden") {
    // Another reason, and one a later engine adds, is said in the engine's words alone.
    const hidden = data.planBlocked?.code === "workstream-hidden" ? need.workstream : null;
    return (
      <Card title="The leader can't propose a plan" status={<Badge tone="warning">{hidden === null ? "No plan" : "Hidden"}</Badge>}>
        <CardHelp>{data.planBlocked?.message}</CardHelp>
        {hidden !== null && (
          <Actions>
            <PressButton
              variant="primary"
              {...control(need.id)}
              subject={hidden}
              onPress={() => send(need.id, { to: "plans", change: { action: "describe-workstream", workstream: hidden, hideFromAgents: false } })}
            >
              Show {partName(data, hidden)} to agents
            </PressButton>
          </Actions>
        )}
        {outcome(need.id)}
      </Card>
    );
  }
  if (need.kind === "plan-stalled")
    return (
      <Card title="The leader stopped without a plan" status={<Badge tone="warning">No plan</Badge>}>
        <CardHelp>
          {sessionName(data, need.session)} was asked twice and ended its turns without one. Ask it in its own conversation, or choose another leader.
        </CardHelp>
        <Actions>
          {openSession && (
            <PressButton size="sm" variant="primary" subject={need.session} onPress={() => openSession(need.session)}>
              Open the leader's conversation
            </PressButton>
          )}
          <PressButton size="sm" subject="choose-leader" onPress={seeLeader}>
            Choose another leader
          </PressButton>
        </Actions>
      </Card>
    );
  if (need.kind === "leading") {
    const { code, message } = data.planBlocked ?? {};
    // Appointing it again would change nothing: its client isn't given the tool.
    const other = code === "run-leader-tool";
    const again = data.leader && !other ? leaderChange(data, data.leader.session) : null;
    const title = !data.leader ? "Choose who leads this run" : other ? "Choose another leader" : "Appoint the leader again";
    return (
      <Card title={title} status={<Badge tone="warning">{other ? "Can't plan" : leaderState(data).label}</Badge>}>
        <CardHelp>
          {data.leader && `${sessionName(data, data.leader.session)}. `}
          {other || code === "run-leader-role" ? message : leaderState(data).note}
        </CardHelp>
        {again && again.label === null && <CardHelp>{again.why}</CardHelp>}
        <Actions>
          {again && again.label !== null && (
            <PressButton variant="primary" {...control(need.id)} subject={JSON.stringify(again.action)} onPress={() => send(need.id, again.action)}>
              {again.label}
            </PressButton>
          )}
          {leaderChoices(data).length + leaderOthers(data).length > 0 && (
            <PressButton size="sm" variant={other ? "primary" : "secondary"} subject="choose-leader" onPress={seeLeader}>
              {data.leader ? "Choose another leader" : "Choose a leader"}
            </PressButton>
          )}
        </Actions>
        {outcome(need.id)}
      </Card>
    );
  }
  if (need.kind === "plan") {
    const plan = data.card?.plan;
    if (!plan || !data.card) return null;
    const n = plan.proposal.tasks.length;
    const mine = plan.proposal.tasks.filter((t) => t.ownerOnly).length;
    return (
      <Card title={plan.revision === 1 ? "Approve the plan?" : `Approve revision ${plan.revision} of the plan?`} status={<Badge tone="warning">Plan</Badge>}>
        <CardHelp>
          {planBy(data, plan)} · {n === 1 ? "1 task" : `${n} tasks`} · {planTarget(data, plan.proposal.workstream)}
          {mine > 0 && ` · ${mine} yours to confirm`}
        </CardHelp>
        {!data.card.approvable && <FieldMessage tone="warning">It can't be approved as it is. The plan says why.</FieldMessage>}
        <Actions>
          <PressButton variant="primary" subject="plan" onPress={seePlan}>
            Review the plan
          </PressButton>
        </Actions>
      </Card>
    );
  }
  if (need.kind === "permission") {
    const p = data.permissions.find((x) => x.id === need.permission);
    if (!p) return null;
    const { title, badge, about } = ASKS[p.kind] ?? ASKS.permission;
    return (
      <Card title={title} status={<Badge tone="warning">{badge}</Badge>}>
        <CardHelp>
          {where} · {sessionName(data, p.session)} waits for {about(p)}.
        </CardHelp>
        <CardHelp>Answer it in that session's own conversation, where you can see what it asks.</CardHelp>
        {openSession && (
          <Actions>
            <PressButton size="sm" subject={p.session} onPress={() => openSession(p.session)}>
              Open its conversation
            </PressButton>
          </Actions>
        )}
      </Card>
    );
  }
  if (need.kind === "session") {
    const w = (data.wakes ?? []).find((x) => x.id === need.wake);
    if (!w) return null;
    const { title, badge, says } = heldFor(data, w);
    const task = w.causes.find((c) => data.tasks.some((t) => t.id === c.task))?.task;
    return (
      <Card title={title} status={<Badge tone="warning">{badge}</Badge>}>
        <CardHelp>
          {where} · {says}
        </CardHelp>
        <Actions>
          {openSession && (
            <PressButton size="sm" variant="primary" subject={w.recipient} onPress={() => openSession(w.recipient)}>
              Open its conversation
            </PressButton>
          )}
          {w.recipient === data.leader?.session ? (
            <PressButton size="sm" subject="choose-leader" onPress={seeLeader}>
              Choose another leader
            </PressButton>
          ) : (
            task && (
              <PressButton size="sm" subject={task} onPress={() => seeTask(task)}>
                View task and rubric
              </PressButton>
            )
          )}
        </Actions>
      </Card>
    );
  }
  if (need.kind === "loop") {
    const loop = data.loops.find((l) => l.id === need.loop);
    if (!loop) return null;
    return (
      <Card title="Sessions wait on each other" status={<Badge tone="warning">Loop</Badge>}>
        <CardHelp>{where} · None of them can go on until you settle one of these.</CardHelp>
        <ul className="team-reasons">
          {loopLines(data, loop).map((l, i) => {
            const session = loop.steps[i]?.session;
            return (
              <li key={l}>
                {l}
                {session && openSession && (
                  <PressButton
                    size="sm"
                    variant="quiet"
                    subject={session}
                    aria-label={`Open its conversation: ${sessionName(data, session)}`}
                    onPress={() => openSession(session)}
                  >
                    Open its conversation
                  </PressButton>
                )}
              </li>
            );
          })}
        </ul>
        <CardHelp>
          This is what the sessions reported. Agent Connector changes nothing because of it. Tell one of them in its own conversation how to go on without the
          others.
        </CardHelp>
      </Card>
    );
  }
  if (need.kind === "wake") {
    const earlier = data.earlierWakes.find((x) => x.id === need.wake);
    const w = earlier ?? (data.wakes ?? []).find((x) => x.id === need.wake);
    if (!w) return null;
    return (
      <Card title="A wake-up may not have arrived" status={<Badge tone="warning">Uncertain</Badge>}>
        <CardHelp>
          {earlier ? (earlier.of ? fromRun(earlier.of) : "Another run") : where} · To {sessionName(data, w.recipient)}, {wakeFor(w)}
          {w.sentAt ? `, sent at ${clock(w.sentAt)}` : ""}.
        </CardHelp>
        <CardHelp>
          {earlier
            ? "It was for another run. Until that session reads its tasks, or you dismiss this one, later wake-ups to it wait."
            : "Its session may be working on it. Until that session reads its tasks, or you dismiss this one, later wake-ups to it wait. Dismissing it sends a new one for whatever still needs that session, and that counts as another turn."}
        </CardHelp>
        <Actions>
          <PressButton
            size="sm"
            variant="primary"
            {...control(need.id)}
            subject={`${w.id}:${earlier ? "earlier" : "now"}`}
            onPress={() => send(need.id, { to: "wakes", change: { action: "dismiss", wake: w.id } })}
          >
            {earlier ? "Dismiss it" : "Dismiss, and wake it again if needed"}
          </PressButton>
          {openSession && (
            <PressButton size="sm" subject={w.recipient} onPress={() => openSession(w.recipient)}>
              Open its conversation
            </PressButton>
          )}
        </Actions>
        {outcome(need.id)}
      </Card>
    );
  }
  const task = data.tasks.find((t) => t.id === need.task);
  if (!task) return null;
  const view = (
    <PressButton size="sm" subject={task.id} onPress={() => seeTask(task.id)}>
      View task and rubric
    </PressButton>
  );
  const plan = inPlan(task.id) && (
    <PressButton size="sm" subject={task.id} onPress={() => openTask(task.id)}>
      Open in Plan
    </PressButton>
  );
  const settling = task.settling && <FieldMessage tone="info">{SETTLING}</FieldMessage>;
  /** What settles this card's reason, of what the owner can do with the task now. The rest is in the task's own row. */
  const acts = (...settles: string[]) => taskActs(data, task).filter((a) => settles.includes(a.act));
  const talk = (session: string | null, lead?: true) =>
    session &&
    openSession && (
      <PressButton size="sm" variant={lead ? "primary" : "secondary"} subject={session} onPress={() => openSession(session)}>
        {session === task.reviewer && session !== task.holder ? "Open its reviewer's conversation" : "Open its worker's conversation"}
      </PressButton>
    );
  if (need.kind === "blocker")
    return (
      <Card title={task.title} status={<Badge tone="warning">Blocked</Badge>}>
        <CardHelp>
          {where} · {task.holder ? `${sessionName(data, task.holder)} is blocked. ${blockedAs(data, task)}` : "Its worker is blocked."}
        </CardHelp>
        {task.blocker && task.holder && <Said by={sessionName(data, task.holder)}>{task.blocker}</Said>}
        {settling}
        {/* Ending its claim is offered once nobody else will act: before that, its leader is asked. */}
        <TaskActs {...shared} first={talk(task.holder, true)} acts={blockedForOwner(data, task) ? acts("end-claim") : []} at={need.id}>
          {view}
          {plan}
        </TaskActs>
      </Card>
    );
  if (need.kind === "aside") {
    const said = asideAs(data, task);
    return (
      <Card title={task.title} status={<Badge tone="warning">{said?.label ?? "Set aside"}</Badge>}>
        <CardHelp>
          {where} · {said?.says}
        </CardHelp>
        {settling}
        <TaskActs
          {...shared}
          first={
            inPlan(task.id) && (
              <PressButton size="sm" variant="primary" subject={task.id} onPress={() => openTask(task.id)}>
                Open in Plan
              </PressButton>
            )
          }
          acts={acts("stop-run")}
          at={need.id}
        >
          {view}
        </TaskActs>
      </Card>
    );
  }
  const found = ["changed", "disagreement", "late", "confirm"].includes(need.kind) ? foundOn(data, task) : [];
  if (need.kind === "changed")
    return (
      <Card title={task.title} status={<Badge tone="warning">Changed after approval</Badge>}>
        <CardHelp>
          {where} · {changedText(data, task)}
        </CardHelp>
        {/* Done with no confirmation of its work, so nothing else here asks the owner about what was found: this approval may end the run. */}
        {task.column === "done" && workOf(data, task)?.proposal?.state !== "confirmed" && found.length > 0 && (
          <ul className="team-reasons">
            <Found lines={found} />
          </ul>
        )}
        {adriftAs(data, task) && <CardHelp>{adriftAs(data, task)}</CardHelp>}
        {settling}
        {/* An approval before the task is delegated again is over with the next revision, so it isn't offered first. */}
        <TaskActs {...shared} lead acts={heldAdrift(data, task) ? acts("end-claim") : acts("delegate-task", "approve-task")} at={need.id}>
          {view}
        </TaskActs>
      </Card>
    );
  if (need.kind === "asks")
    return (
      <Card title={task.title} status={<Badge tone="warning">Asks you</Badge>}>
        <CardHelp>
          {where} · {task.asks === 1 ? "A claim or an offer" : `${task.asks} claims or offers`} on it {task.asks === 1 ? "waits" : "wait"} for your answer in
          Plan.
        </CardHelp>
        <Actions>{plan || view}</Actions>
      </Card>
    );
  const stopped = need.kind === "stopped" ? stoppedAs(data, task) : null;
  // Where a session stopped, asking it comes before what the owner can do instead.
  const ask = talk(stopped?.talk ?? null, true);
  const held = need.kind === "confirm" ? confirmWaits(data, task) : null;
  // Said where what the leader would hear of is: work the owner confirms is theirs whoever knows of it.
  const notTold = need.kind === "confirm" ? null : leaderUntold(data, task);
  const said = {
    disagreement: {
      badge: "Disagreement",
      text: needsOwner("disagreement"),
      reasons: [],
      settles: ["clear-mark:disagreement"],
      more: talk(task.holder),
    },
    unassignable: { badge: "Not offered", text: needsOwner("unassignable"), reasons: [], settles: ["offer-again"], more: null },
    stopped: { badge: "Stopped", text: stopped?.says ?? "", reasons: [], settles: stopped?.settles ?? [], more: null },
    late: { badge: "Changed late", text: needsOwner("late-change"), reasons: [], settles: ["clear-mark:late-change"], more: null },
    confirm: {
      badge: "Yours to confirm",
      text: task.proposal?.verdict === "approved" ? "A reviewer approved it." : "Its work is proposed as done.",
      reasons: [...whyYours(data, task), ...advised(data, task)],
      settles: ["give-role", "confirm", ...["plan", "owner", "sensitive-change", "unassessed"].map((r) => `clear-mark:${r}`), "decline"],
      more: null,
    },
  }[need.kind];
  return (
    <Card title={task.title} status={<Badge tone="warning">{said.badge}</Badge>}>
      <CardHelp>
        {where} · {said.text}
      </CardHelp>
      {said.reasons.length + found.length > 0 && (
        <ul className="team-reasons">
          {said.reasons.map((r) => (
            <li key={r}>{r}</li>
          ))}
          <Found lines={found} />
        </ul>
      )}
      {held && <FieldMessage tone="info">{held}</FieldMessage>}
      {notTold && <FieldMessage tone="info">{notTold}</FieldMessage>}
      {settling}
      <TaskActs {...shared} lead={!ask} first={ask} acts={acts(...said.settles)} at={need.id}>
        {said.more}
        {view}
        {plan}
      </TaskActs>
    </Card>
  );
}

// ---- the run ----

const LIMIT_MAX = 1000;

export function RunStatus({ openMessaging, ...shared }: Shared & { openMessaging: () => void }) {
  const { data, send, control, outcome } = shared;
  const run = data.run;
  const meter = runMeter(data);
  const live = runOpen(data);
  // A limit typed for one run, over the limit it had, is never set on another or over a newer one.
  const limit = usePick(`${run?.id}:${run?.turnLimit}`, String(run?.turnLimit ?? ""), null);
  const { turns, more } = troubledTurns(data);
  const wakes = wakeRows(data);
  const absent = absentParts(data);
  const wanted = Number(limit.value);
  const least = Math.max(1, run?.turnsUsed ?? 1);
  return (
    <section className="team-run" aria-label="Run status">
      <h2>Run status</h2>
      {run && meter && (
        <>
          <div className="team-meter">
            <span>Agent turns used</span>
            <span>{meter.text}</span>
          </div>
          <progress value={Math.min(meter.used, meter.limit)} max={meter.limit} aria-label={`Agent turns used: ${meter.text}`} />
          <p className="team-meta">{turnsCounted(data)}</p>
        </>
      )}
      {run && live && (
        <>
          <div className="ui-form-row">
            <NumberField
              label="Turn limit"
              unit="turns"
              min={least}
              max={LIMIT_MAX}
              value={limit.value}
              help={limit.dropped ? MOVED : undefined}
              disabled={control("limit").busy}
              onChange={(e) => limit.choose(e.target.value)}
            />
            <PressButton
              {...control("limit")}
              disabled={control("limit").disabled || !Number.isInteger(wanted) || wanted < least || wanted > LIMIT_MAX || wanted === run.turnLimit}
              subject={`${run.id}:${wanted}`}
              onPress={() => {
                // As the engine will hold it, so that the new limit is known for the one that was set here.
                limit.choose(String(wanted));
                send("limit", { to: "runs", change: { action: "limit", run: run.id, turnLimit: wanted } });
              }}
            >
              Set limit
            </PressButton>
          </div>
          {outcome("limit")}
          <Actions>
            <PressButton
              {...control("run")}
              subject={`${run.id}:${run.state}`}
              onPress={() => send("run", { to: "runs", change: { action: run.state === "paused" ? "resume" : "pause", run: run.id } })}
              variant={run.state === "paused" ? "primary" : "secondary"}
            >
              {run.state === "paused" ? "Resume this run" : "Pause this run"}
            </PressButton>
            <Confirm
              label="Stop run"
              subject={run.id}
              danger
              question={STOP_QUESTION}
              disabled={control("run:stop").disabled}
              onConfirm={() => send("run:stop", { to: "runs", change: { action: "stop", run: run.id } })}
            />
          </Actions>
          {outcome("run")}
          {outcome("run:stop")}
        </>
      )}
      {!live && <StartRun {...shared} openMessaging={openMessaging} />}
      {wakes.length > 0 && (
        <Disclosure summary="Wake-ups" meta={String(wakes.length)} open={wakes.some((w) => w.tone === "warning")}>
          <StatusList wrap>
            {wakes.map((w) => (
              <StatusItem key={w.id} tone={w.tone} label={w.label} value={w.value} note={w.note} />
            ))}
          </StatusList>
        </Disclosure>
      )}
      {turns.length > 0 && (
        <Disclosure summary="Turns that didn't finish" meta={String(turns.length + more)} open>
          <StatusList wrap>
            {turns.map((t) => (
              <StatusItem
                key={t.id}
                tone={t.ended === "unknown" ? "neutral" : "warning"}
                label={sessionName(data, t.session)}
                value={turnEnding(t.ended)}
                note={`Started at ${clock(t.startedAt)}${t.branch ? ` on ${t.branch}` : ""}${t.commit ? ` at ${t.commit}` : ""}.`}
              />
            ))}
          </StatusList>
          {more > 0 && <p className="team-meta">{more === 1 ? "1 earlier one isn't listed." : `${more} earlier ones aren't listed.`}</p>}
        </Disclosure>
      )}
      {absent.length > 0 && (
        <Disclosure summary="Not in this version yet">
          <ul className="team-reasons">
            {absent.map((a) => (
              <li key={a}>{a}</li>
            ))}
          </ul>
        </Disclosure>
      )}
    </section>
  );
}

function StartRun({ data, send, control, outcome, openMessaging }: Shared & { openMessaging: () => void }) {
  const off = messagingOff(data);
  const { leaders, why, without } = startLeaders(data);
  const [goal = "", setGoal, savedGoal] = useUnsaved<string>(`goal:${data.project}`);
  const [limit, setLimit] = useState(String(TEAM_DEFAULTS.turnLimit));
  const keys = [...new Set(leaders.map(leaderKey))];
  const pick = usePick(data.project, "", keys);
  // The first one shown is a choice as well: it isn't swapped for another behind the owner's back.
  if (!pick.value && !pick.dropped && keys.length) pick.choose(keys[0]);
  const leader = leaders.find((l) => leaderKey(l) === pick.value);
  const { busy } = control("start");
  const wanted = Number(limit);
  const valid = Number.isInteger(wanted) && wanted >= 1 && wanted <= LIMIT_MAX;
  const closed = leader && sessionOf(data, leader.session)?.open !== true;
  return (
    <div className="ui-stack">
      <TextArea
        label={data.run ? "Start another run" : "Start a run"}
        help="The goal, in your words. The leader reads it."
        rows={3}
        disabled={busy}
        maxLength={TEAM_LIMITS.goalChars}
        value={goal}
        onChange={(e) => setGoal(e.target.value)}
      />
      {leaders.length > 0 && (
        <PickSelect label="Leader" pick={pick} options={keys} name={(k) => leaderLabel(data, leaders.find((l) => leaderKey(l) === k)!)} disabled={busy} />
      )}
      {off && (
        <Notice
          tone="warning"
          live={false}
          actions={
            <PressButton size="sm" subject="messaging" onPress={openMessaging}>
              Open Messaging settings
            </PressButton>
          }
        >
          {off}
        </Notice>
      )}
      <div className="ui-form-row">
        <NumberField label="Turn limit" unit="turns" min={1} max={LIMIT_MAX} value={limit} disabled={busy} onChange={(e) => setLimit(e.target.value)} />
        <PressButton
          variant="primary"
          {...control("start")}
          disabled={control("start").disabled || !goal.trim() || !valid || !leader || why !== null}
          subject={JSON.stringify([goal, leader?.designation, wanted])}
          onPress={async () => {
            if (
              leader &&
              (await send("start", {
                to: "runs",
                change: { action: "start", project: data.project, goal: goal.trim(), leader: leader.designation, turnLimit: wanted },
              }))
            )
              savedGoal(goal);
          }}
        >
          Start run
        </PressButton>
      </div>
      {why && <FieldMessage tone="info">{why}</FieldMessage>}
      {without && <FieldMessage tone="info">{without}</FieldMessage>}
      {!why && closed && (
        <FieldMessage tone="info">This leader's session isn't open. Agent Connector doesn't open it: the run waits until you do.</FieldMessage>
      )}
      {startBilling(data, leader).map((b) => (
        <FieldMessage key={b.text} tone={b.tone}>
          {b.text}
        </FieldMessage>
      ))}
      {outcome("start")}
    </div>
  );
}
