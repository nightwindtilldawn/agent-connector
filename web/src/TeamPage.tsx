// The Team page: one project's leader, its one conversation, its workstreams, tasks with their rubrics, what waits
// for the owner, and the run's status (docs/team.md, "The Team page"). It appears only where the owner turned Team
// on for the project, and it is not the default view.
//
// Everything it shows comes as one TeamPageData (web/src/team-contract.ts) through web/src/team-source.ts, and every
// sentence and count is computed in web/src/team-view.ts. Controls are the shared components of web/src/ui/.
// An agent's words are always shown as inert text beside who wrote them.
import { useCallback, useEffect, useId, useState, type ReactNode } from "react";
import { TEAM_DEFAULTS, TEAM_LIMITS } from "../../src/api-types.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import type { TeamAction, TeamPageData, TeamTask } from "./team-contract.ts";
import { act, loadTeam, type TeamLoad, type TeamResult, unavailable } from "./team-source.ts";
import {
  changedAfterApproval,
  clock,
  conversation,
  criterionClaims,
  type Filter,
  heldWakes,
  leaderMode,
  leaderState,
  type Need,
  NEEDS_OWNER,
  needs,
  notices,
  pageState,
  planWarning,
  runEvent,
  runMeter,
  sessionName,
  sessionOf,
  streamName,
  streamRows,
  taskState,
  tasksIn,
  troubledTurns,
  turnEnding,
  updateText,
  WAKE_HOLD,
  wakeFor,
} from "./team-view.ts";
import {
  Actions,
  Badge,
  Button,
  Card,
  CardHelp,
  CardSection,
  ChoiceList,
  Confirm,
  Disclosure,
  EmptyState,
  FieldMessage,
  Notice,
  NumberField,
  Segmented,
  Select,
  StatusItem,
  StatusList,
  TextArea,
} from "./ui/index.ts";
import { watchQuery } from "./watchQuery.ts";
import "./team.css";

type Props = {
  project: { id: string; name: string };
  /** Engine change events: the page reads its data again on each. */
  changes: EventTarget;
  /** Whether the board has this task, so the page can offer to open it there. */
  hasTask: (task: string) => boolean;
  openTask: (task: string) => void;
  openSession: (session: string) => void;
};

const ALL = "";
const key = (filter: Filter) => filter ?? ALL;

export function TeamPage({ project, changes, hasTask, openTask, openSession }: Props) {
  const [load, show] = useState<TeamLoad>();
  const [filter, setFilter] = useState<Filter>(null);
  const [tab, setTab] = useState<"talk" | "tasks">("talk");
  const [openTaskId, setOpenTaskId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ id: string; outcome: TeamResult } | null>(null);
  const [refresh] = useState(() => new EventTarget());
  const streamsLabel = useId();

  useEffect(() => {
    const again = () => refresh.dispatchEvent(new Event("change"));
    changes.addEventListener("change", again);
    const stop = watchQuery(
      refresh,
      (signal) => loadTeam(project.id, signal),
      show,
      () => show({ state: "failed" }),
    );
    return () => {
      changes.removeEventListener("change", again);
      stop();
    };
  }, [changes, project.id, refresh]);

  /** One change at a time. Whatever the answer, the page reads its data again: it shows what is true now. */
  const send = useCallback(
    async (id: string, action: TeamAction) => {
      setBusy(id);
      setResult(null);
      const outcome = await act(action);
      setBusy(null);
      setResult({ id, outcome });
      refresh.dispatchEvent(new Event("change"));
    },
    [refresh],
  );

  if (!load)
    return (
      <div className="team">
        <Notice tone="neutral">Reading the team…</Notice>
      </div>
    );
  if (load.state !== "ready")
    return (
      <div className="team">
        <h1>{project.name}</h1>
        {load.state === "unbuilt" ? (
          <Notice tone="info" title="Team isn't in this engine yet" live={false}>
            Team is turned on for this project, but the running engine has no Team records to show. Nothing is sent to any agent.
          </Notice>
        ) : (
          <Notice tone="danger" title="Team not updated" actions={<Button onClick={() => refresh.dispatchEvent(new Event("change"))}>Try again</Button>}>
            Agent Connector didn't answer. Nothing changed.
          </Notice>
        )}
      </div>
    );

  const data = load.data;
  const state = pageState(data);
  const rows = streamRows(data);
  const shown = rows.some((r) => r.id === filter) ? filter : null;
  const waiting = needs(data, shown);
  const control = (id: string, action: TeamAction["action"]) => ({
    busy: busy === id,
    disabled: (busy !== null && busy !== id) || unavailable(action) !== null,
  });
  const reason = (action: TeamAction["action"]) => {
    const why = unavailable(action);
    return why && <FieldMessage tone="info">{why}</FieldMessage>;
  };
  const outcome = (id: string) =>
    result?.id === id &&
    !result.outcome.ok && (
      <FieldMessage tone={result.outcome.message.startsWith("This is sample data") ? "info" : "danger"} urgent>
        {result.outcome.message}
      </FieldMessage>
    );
  const seeTask = (task: string) => {
    const t = data.tasks.find((x) => x.id === task);
    if (t && shown !== null && t.workstream !== shown) setFilter(null);
    setOpenTaskId(task);
    setTab("tasks");
  };
  const taskTitle = (id: string | null) => data.tasks.find((t) => t.id === id)?.title ?? "a task";

  return (
    <div className="team" data-state={state}>
      <header className="team-head">
        <div className="team-title">
          <h1>{project.name}</h1>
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
          <Button
            variant={data.pausedAll ? "primary" : "secondary"}
            aria-pressed={data.pausedAll}
            {...control("pause-all", "pause-all")}
            onClick={() => send("pause-all", { action: "pause-all", paused: !data.pausedAll })}
          >
            {data.pausedAll ? "Resume all" : "Pause all"}
          </Button>
        </Actions>
      </header>
      {reason("pause-all")}
      {outcome("pause-all")}
      {load.sample !== null && (
        <Notice tone="info" title="Sample data" live={false}>
          This page shows made-up data ({load.sample}). No agent, task or run here is real, and nothing you press is sent.
        </Notice>
      )}
      {notices(data).map((n) => (
        <Notice key={n.id} tone={n.tone} title={n.title} live={false}>
          {n.text}
        </Notice>
      ))}

      <div className="team-body">
        <nav className="team-streams" aria-label="Workstreams">
          <h2 id={streamsLabel}>Workstreams</h2>
          <ChoiceList
            value={key(shown)}
            labelledBy={streamsLabel}
            onChange={(v) => setFilter(v === ALL ? null : v)}
            options={rows.map((r) => [key(r.id), r.name, r.needs ? `${r.note} · ${r.needs} ${r.needs === 1 ? "needs" : "need"} you` : r.note] as const)}
          />
          <Leader
            data={data}
            project={project.id}
            send={send}
            control={control}
            reason={reason}
            outcome={outcome}
            openSession={load.sample === null ? openSession : undefined}
          />
        </nav>

        <main className="team-main">
          <div className="team-main-head">
            <h2>{shown === null ? "All workstreams" : streamName(data, shown)}</h2>
            <Segmented
              label="What to show"
              value={tab}
              onChange={setTab}
              options={[
                ["talk", "Conversation"],
                ["tasks", "Tasks and rubrics"],
              ]}
            />
          </div>
          {tab === "talk" ? (
            <Conversation data={data} filter={shown} seeTask={seeTask} />
          ) : (
            <Tasks
              data={data}
              filter={shown}
              open={openTaskId}
              onOpenBoard={load.sample === null ? (id) => hasTask(id) && openTask(id) : undefined}
              canOpen={(id) => load.sample === null && hasTask(id)}
            />
          )}
          {tab === "talk" && data.leader && (
            <div className="team-reply">
              <Actions align="end">
                <Button
                  disabled={load.sample !== null || !sessionOf(data, data.leader.session)}
                  onClick={() => data.leader && openSession(data.leader.session)}
                >
                  Reply in the leader's conversation
                </Button>
              </Actions>
            </div>
          )}
        </main>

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
                    need={n}
                    data={data}
                    send={send}
                    control={control}
                    reason={reason}
                    outcome={outcome}
                    seeTask={seeTask}
                    taskTitle={taskTitle}
                  />
                ))}
              </div>
            )}
          </section>
          <RunStatus data={data} project={project.id} send={send} control={control} reason={reason} outcome={outcome} />
        </aside>
      </div>
    </div>
  );
}

type Shared = {
  data: TeamPageData;
  send: (id: string, action: TeamAction) => Promise<void>;
  control: (id: string, action: TeamAction["action"]) => { busy: boolean; disabled: boolean };
  reason: (action: TeamAction["action"]) => ReactNode;
  outcome: (id: string) => ReactNode;
};

/** An agent's own words: inert text, with who wrote it. Never rendered as markup, and nothing is decided from it. */
function Said({ by, children }: { by: string; children: string }) {
  return (
    <figure className="team-said">
      <figcaption>{by} wrote</figcaption>
      <blockquote>{children}</blockquote>
    </figure>
  );
}

function Who({ data, session }: { data: TeamPageData; session: string | null }) {
  const s = sessionOf(data, session);
  return (
    <span className="team-who">
      {s && <AgentLogo agent={s.agent} size={14} />}
      {sessionName(data, session)}
    </span>
  );
}

// ---- the leader ----

function Leader({ data, project, send, control, reason, outcome, openSession }: Shared & { project: string; openSession?: (session: string) => void }) {
  const leader = leaderState(data);
  const current = data.leader ? sessionOf(data, data.leader.session) : undefined;
  const [chosen, choose] = useState(data.leader?.session ?? data.candidates[0] ?? "");
  const pick = data.candidates.includes(chosen) ? chosen : (data.candidates[0] ?? "");
  // Choosing the same session again appoints it with today's role: that is how an earlier leader gets the newer actions.
  const same = pick === data.leader?.session && leader.state !== "reappoint";
  return (
    <section className="team-leader" aria-label="Leader">
      <h2>Leader</h2>
      <StatusList wrap>
        <StatusItem
          tone={leader.tone === "neutral" ? "neutral" : leader.tone}
          label={data.leader ? <Who data={data} session={data.leader.session} /> : "Nobody leads this project"}
          value={leader.label}
          note={leader.note ?? (current ? `${leaderMode(current, data.leader?.actions)}.` : undefined)}
        />
      </StatusList>
      {data.candidates.length > 0 && (
        <div className="ui-form-row">
          <Select label={data.leader ? "Change leader" : "Choose a leader"} value={pick} onChange={(e) => choose(e.target.value)}>
            {data.candidates.map((c) => (
              <option key={c} value={c}>
                {sessionName(data, c)} · {leaderMode(sessionOf(data, c))}
              </option>
            ))}
          </Select>
          <Button
            {...control("choose-leader", "choose-leader")}
            disabled={control("choose-leader", "choose-leader").disabled || !pick || same}
            onClick={() => send("choose-leader", { action: "choose-leader", project, session: pick })}
          >
            {leader.state === "reappoint" && pick === data.leader?.session ? "Appoint again" : "Make leader"}
          </Button>
        </div>
      )}
      {reason("choose-leader")}
      {outcome("choose-leader")}
      {leader.state === "closed" && current && openSession && (
        <Actions>
          <Button size="sm" onClick={() => openSession(current.session)}>
            Open its conversation
          </Button>
        </Actions>
      )}
    </section>
  );
}

// ---- the conversation ----

function Conversation({ data, filter, seeTask }: { data: TeamPageData; filter: Filter; seeTask: (task: string) => void }) {
  const blocks = conversation(data, filter);
  if (!blocks.length)
    return <EmptyState>{data.run ? "Nothing has been said in this workstream yet." : "No run yet. Start one to give the leader a goal."}</EmptyState>;
  return (
    <ol className="team-talk" aria-label="Conversation with the leader">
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
                      {streamName(data, e.workstream)} · <Who data={data} session={e.session} />
                    </div>
                    <p className="team-agent-text">{text.summary}</p>
                    <Actions>
                      {e.task && (
                        <Button size="sm" variant="quiet" onClick={() => e.task && seeTask(e.task)}>
                          View rubric
                        </Button>
                      )}
                    </Actions>
                    {text.original && (
                      <Disclosure summary="Original reply">
                        <Said by={sessionName(data, e.session)}>{text.original}</Said>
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
        if (e.kind === "leader-said")
          return (
            <li key={e.id} className="team-line">
              <div className="team-meta">
                <b>Leader</b> · <Who data={data} session={e.session} /> · {e.workstream === null ? "All workstreams" : streamName(data, e.workstream)} ·{" "}
                {clock(e.at)}
              </div>
              <p className="team-agent-text">{e.text}</p>
            </li>
          );
        return (
          <li key={e.id} className="team-divider">
            <span>{e.kind === "leader-changed" ? `Leader changed to ${sessionName(data, e.to)}. What came before stays here.` : runEvent(e.event)}</span>
          </li>
        );
      })}
    </ol>
  );
}

// ---- tasks and rubrics ----

function Tasks({
  data,
  filter,
  open,
  onOpenBoard,
  canOpen,
}: {
  data: TeamPageData;
  filter: Filter;
  open: string | null;
  onOpenBoard?: (task: string) => void;
  canOpen: (task: string) => boolean;
}) {
  const list = tasksIn(data, filter);
  if (!list.length) return <EmptyState>{data.run ? "No tasks here yet. They are created when you approve a plan." : "No run yet, so no tasks."}</EmptyState>;
  return (
    <div className="team-tasks">
      <p className="ui-group-help">Each task with how it will be judged: what its worker reports, and what its reviewer confirmed.</p>
      {list.map((t) => (
        <TaskRow
          key={t.id + (open === t.id ? ":open" : "")}
          data={data}
          task={t}
          open={open === t.id}
          onOpenBoard={onOpenBoard && canOpen(t.id) ? onOpenBoard : undefined}
        />
      ))}
    </div>
  );
}

function TaskRow({ data, task, open, onOpenBoard }: { data: TeamPageData; task: TeamTask; open: boolean; onOpenBoard?: (task: string) => void }) {
  const state = taskState(task);
  return (
    <Disclosure
      className="team-task"
      section
      open={open}
      summary={
        <span className="team-task-summary">
          <span className="team-task-title">{task.title}</span>
          <Badge tone={state.tone} icon={state.tone === "warning"}>
            {state.label}
          </Badge>
        </span>
      }
    >
      <p className="team-meta">
        {streamName(data, task.workstream)} · Worker: {task.holder ? <Who data={data} session={task.holder} /> : "nobody yet"} · Reviewer:{" "}
        {task.reviewer ? <Who data={data} session={task.reviewer} /> : "none named"}
      </p>
      <p>{task.objective}</p>
      {task.dependencies.length > 0 && (
        <p className="team-meta">After: {task.dependencies.map((d) => data.tasks.find((x) => x.id === d)?.title ?? "a task outside this run").join(", ")}</p>
      )}
      <h3>Rubric</h3>
      {task.criteria.length ? (
        <ol className="team-rubric">
          {task.criteria.map((c, i) => {
            const claims = criterionClaims(c);
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: a criterion is its position in the task's revision, and two may read the same
              <li key={i}>
                <span>{c.text}</span>
                <span className="team-meta">
                  Worker: {claims.worker} · Reviewer:{" "}
                  {claims.tone === "neutral" ? (
                    claims.reviewer
                  ) : (
                    <Badge tone={claims.tone} icon>
                      {claims.reviewer}
                    </Badge>
                  )}
                </span>
              </li>
            );
          })}
        </ol>
      ) : (
        <p className="team-meta">No criteria.</p>
      )}
      {changedAfterApproval(task) && (
        <FieldMessage tone="warning">
          Changed after you approved it (revision {task.approvedRevision} approved, now {task.revision}). Team's rules don't apply to it until you approve it as
          it stands.
        </FieldMessage>
      )}
      {task.needsOwner.length > 0 && (
        <div>
          <h3>Yours to confirm</h3>
          <ul className="team-reasons">
            {task.needsOwner.map((r) => (
              <li key={r}>{NEEDS_OWNER[r]}</li>
            ))}
          </ul>
        </div>
      )}
      {task.blocker && task.holder && <Said by={sessionName(data, task.holder)}>{task.blocker}</Said>}
      <p className="team-meta">The worker's last turn {task.lastTurn ? turnEnding(task.lastTurn) : "isn't recorded"}.</p>
      {onOpenBoard && (
        <Actions>
          <Button size="sm" onClick={() => onOpenBoard(task.id)}>
            Open in Plan
          </Button>
        </Actions>
      )}
    </Disclosure>
  );
}

// ---- what needs the owner ----

function NeedCard({
  need,
  data,
  send,
  control,
  reason,
  outcome,
  seeTask,
  taskTitle,
}: Shared & { need: Need; seeTask: (task: string) => void; taskTitle: (id: string | null) => string }) {
  const where = need.workstream === null ? "All workstreams" : streamName(data, need.workstream);
  if (need.kind === "plan") {
    const entry = data.plans.find((p) => p.plan.id === need.plan);
    if (!entry) return null;
    const { plan, warnings } = entry;
    const target = "existing" in plan.proposal.workstream ? streamName(data, plan.proposal.workstream.existing) : plan.proposal.workstream.create.name;
    const author = plan.author === "owner" ? "You edited it" : `Proposed by ${sessionName(data, plan.author.session)}`;
    return (
      <Card
        title={plan.revision === 1 ? "Approve the plan?" : "Approve the plan change?"}
        status={<Badge tone="warning">Plan</Badge>}
        label={`Plan revision ${plan.revision}`}
      >
        <CardHelp>
          {author} · Revision {plan.revision} · {"existing" in plan.proposal.workstream ? `In ${target}` : `New workstream: ${target}`}
        </CardHelp>
        {"create" in plan.proposal.workstream && plan.proposal.workstream.create.purpose && (
          <Said by="The leader">{plan.proposal.workstream.create.purpose}</Said>
        )}
        <ol className="team-plan-tasks">
          {plan.proposal.tasks.map((t) => (
            <li key={t.key}>
              <span className="team-agent-text">{t.title}</span>
              <span className="team-meta">
                {t.agent ? sessionName(data, t.agent) : "Nobody named"} · review: {t.reviewer ? sessionName(data, t.reviewer) : "none"}
                {t.dependencies.length > 0 && ` · after ${t.dependencies.length === 1 ? "1 task" : `${t.dependencies.length} tasks`}`}
              </span>
              {t.ownerOnly && <Badge tone="info">Yours to confirm</Badge>}
            </li>
          ))}
        </ol>
        {warnings.map((w) => (
          <FieldMessage key={w.code + w.subject} tone="warning">
            {planWarning(w)}
          </FieldMessage>
        ))}
        <CardSection>
          <CardHelp>
            Approving creates every task above, or nothing, for exactly this revision. Sessions it names can then accept their tasks without another card.
          </CardHelp>
          <Actions>
            <Button
              variant="primary"
              {...control(`${need.id}:approve`, "plan")}
              onClick={() => send(`${need.id}:approve`, { action: "plan", plan: plan.id, revision: plan.revision, decision: "approve" })}
            >
              Approve
            </Button>
            <Confirm
              label="Decline"
              danger
              question="Decline this plan? Nothing is created, and the leader is told."
              disabled={control(`${need.id}:decline`, "plan").disabled}
              onConfirm={() => send(`${need.id}:decline`, { action: "plan", plan: plan.id, revision: plan.revision, decision: "decline" })}
            />
          </Actions>
          {reason("plan")}
          {outcome(`${need.id}:approve`)}
          {outcome(`${need.id}:decline`)}
        </CardSection>
      </Card>
    );
  }
  if (need.kind === "permission") {
    const p = data.permissions.find((x) => x.id === need.permission);
    if (!p) return null;
    return (
      <Card title="A session asks permission" status={<Badge tone="warning">Permission</Badge>}>
        <CardHelp>
          {where} · {sessionName(data, p.session)} waits for your answer{p.task ? ` on “${taskTitle(p.task)}”` : ""}.
        </CardHelp>
        <p className="team-meta">{p.title}</p>
        <CardHelp>Answer it in that session's own conversation, where you can see what it asks.</CardHelp>
      </Card>
    );
  }
  if (need.kind === "wake") {
    const w = data.wakes.find((x) => x.id === need.wake);
    if (!w) return null;
    return (
      <Card title="A wake-up may not have arrived" status={<Badge tone="warning">Uncertain</Badge>}>
        <CardHelp>
          {where} · To {sessionName(data, w.recipient)}, {wakeFor(w)}
          {w.sentAt ? `, sent at ${clock(w.sentAt)}` : ""}.
        </CardHelp>
        <CardHelp>
          Agent Connector never sends it again by itself, and holds later wake-ups to that session until the session reads its tasks or you dismiss this. Its
          turn stays counted.
        </CardHelp>
        <Actions>
          <Button {...control(need.id, "wake")} onClick={() => send(need.id, { action: "wake", wake: w.id, decision: "dismiss" })}>
            Dismiss
          </Button>
        </Actions>
        {reason("wake")}
        {outcome(need.id)}
      </Card>
    );
  }
  const task = data.tasks.find((t) => t.id === need.task);
  if (!task) return null;
  const view = (
    <Button size="sm" onClick={() => seeTask(task.id)}>
      View task and rubric
    </Button>
  );
  if (need.kind === "blocker")
    return (
      <Card title={task.title} status={<Badge tone="warning">Blocked</Badge>}>
        <CardHelp>
          {where} · {task.holder ? sessionName(data, task.holder) : "Its worker"} is blocked.
        </CardHelp>
        {task.blocker && task.holder && <Said by={sessionName(data, task.holder)}>{task.blocker}</Said>}
        <Actions>{view}</Actions>
      </Card>
    );
  if (need.kind === "changed")
    return (
      <Card title={task.title} status={<Badge tone="warning">Changed after approval</Badge>}>
        <CardHelp>
          {where} · You approved revision {task.approvedRevision}, and the task is now at revision {task.revision}. Team's rules don't apply to it until you
          approve it as it now stands.
        </CardHelp>
        <Actions>
          <Button
            variant="primary"
            {...control(need.id, "task-revision")}
            onClick={() => send(need.id, { action: "task-revision", task: task.id, revision: task.revision })}
          >
            Approve as it now stands
          </Button>
          {view}
        </Actions>
        {reason("task-revision")}
        {outcome(need.id)}
      </Card>
    );
  if (need.kind === "disagreement")
    return (
      <Card title={task.title} status={<Badge tone="warning">Disagreement</Badge>}>
        <CardHelp>
          {where} · {NEEDS_OWNER.disagreement} Nothing more is sent for this task, and no review completes it: it is yours to decide.
        </CardHelp>
        <Actions>{view}</Actions>
      </Card>
    );
  return (
    <Card title={task.title} status={<Badge tone="warning">Yours to confirm</Badge>}>
      <CardHelp>
        {where} · {task.proposal?.verdict === "approved" ? "A reviewer approved it, and" : "Its work is proposed, and"} completing it is yours.
      </CardHelp>
      <ul className="team-reasons">
        {task.needsOwner.map((r) => (
          <li key={r}>{NEEDS_OWNER[r]}</li>
        ))}
      </ul>
      <Actions>{view}</Actions>
    </Card>
  );
}

// ---- the run ----

function RunStatus({ data, project, send, control, reason, outcome }: Shared & { project: string }) {
  const run = data.run;
  const meter = runMeter(data);
  const live = run !== null && run.state !== "ended";
  const [limit, setLimit] = useState(String(run?.turnLimit ?? TEAM_DEFAULTS.turnLimit));
  const [goal, setGoal] = useState("");
  const turns = troubledTurns(data);
  const held = heldWakes(data);
  const wanted = Number(limit);
  const validLimit = Number.isInteger(wanted) && wanted >= 1 && wanted <= 1000;
  const split = data.workstreams.filter((w) => w.turns);
  const leaderReady = leaderState(data).state === "ready";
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
          <p className="team-meta">
            {split.length > 0 && `${split.map((w) => `${w.name} ${w.turns}`).join(", ")}. `}
            {live ? `At ${meter.limit}, wake-ups wait and you are asked.` : "The run has ended."}
          </p>
        </>
      )}
      {run && live && (
        <>
          <div className="ui-form-row">
            <NumberField label="Turn limit" unit="turns" min={1} max={1000} value={limit} onChange={(e) => setLimit(e.target.value)} />
            <Button
              {...control("turn-limit", "turn-limit")}
              disabled={control("turn-limit", "turn-limit").disabled || !validLimit || wanted === run.turnLimit}
              onClick={() => send("turn-limit", { action: "turn-limit", run: run.id, turnLimit: wanted })}
            >
              Set limit
            </Button>
          </div>
          {outcome("turn-limit")}
          <Actions>
            <Button
              {...control("run", "run")}
              onClick={() => send("run", { action: "run", run: run.id, change: run.state === "paused" ? "resume" : "pause" })}
              variant={run.state === "paused" ? "primary" : "secondary"}
            >
              {run.state === "paused" ? "Resume this run" : "Pause this run"}
            </Button>
            <Confirm
              label="Stop run"
              danger
              question="Stop this run? Its tasks stay as they are, and nothing more is sent for it. A stopped run can't be started again."
              disabled={control("run:stop", "run").disabled}
              onConfirm={() => send("run:stop", { action: "run", run: run.id, change: "stop" })}
            />
          </Actions>
          {reason("run")}
          {outcome("run")}
          {outcome("run:stop")}
        </>
      )}
      {!live && (
        <div className="ui-stack">
          <TextArea
            label={run ? "Start another run" : "Start a run"}
            help="The goal, in your words. Only the leader sees it."
            rows={3}
            maxLength={TEAM_LIMITS.goalChars}
            value={goal}
            onChange={(e) => setGoal(e.target.value)}
          />
          <div className="ui-form-row">
            <NumberField label="Turn limit" unit="turns" min={1} max={1000} value={limit} onChange={(e) => setLimit(e.target.value)} />
            <Button
              variant="primary"
              {...control("start-run", "start-run")}
              disabled={control("start-run", "start-run").disabled || !goal.trim() || !validLimit || !leaderReady || !data.leader}
              onClick={() =>
                data.leader && send("start-run", { action: "start-run", project, goal: goal.trim(), turnLimit: wanted, leader: data.leader.designation })
              }
            >
              Start run
            </Button>
          </div>
          {!leaderReady && <FieldMessage tone="info">A run needs a leader that is ready.</FieldMessage>}
          {data.billingHeld.length > 0 && (
            <FieldMessage tone="warning">
              Billing would refuse deliveries to {data.billingHeld.map((b) => b.agentName).join(", ")} now. Their wake-ups would wait.
            </FieldMessage>
          )}
          {reason("start-run")}
          {outcome("start-run")}
        </div>
      )}
      {held.length > 0 && (
        <Disclosure summary="Wake-ups waiting" meta={String(held.length)}>
          <StatusList wrap>
            {held.map((w) => (
              <StatusItem
                key={w.id}
                tone="neutral"
                label={sessionName(data, w.recipient)}
                value={w.hold ? WAKE_HOLD[w.hold] : "Waiting"}
                note={`A wake-up ${wakeFor(w)}.`}
              />
            ))}
          </StatusList>
        </Disclosure>
      )}
      {turns.length > 0 && (
        <Disclosure summary="Turns that didn't finish" meta={String(turns.length)} open>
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
        </Disclosure>
      )}
    </section>
  );
}
