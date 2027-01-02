// One project, several independently led runs. The overview is read-only: one list, a row a workstream. Selecting a
// row opens the regular room for that workstream, where the engine's target, plan, conversation and actions are read together.
import { type ReactNode, useEffect, useState } from "react";
import type { ScopeSummary } from "../../src/api-types.ts";
import { api } from "./api.ts";
import type { TeamAction, TeamPageData } from "./team-contract.ts";
import { clock, goalOf, PLAN_STATE, planBy, runProgress, sessionName, setAsideLabel, streamName } from "./team-view.ts";
import { PlanTasks } from "./TeamPlan.tsx";
import { TeamWorkers } from "./TeamWorkers.tsx";
import { room } from "./team-window.ts";
import { confirmSends, NameOf, PressButton, pressSends, type Shared } from "./TeamParts.tsx";
import { Actions, Badge, Card, Confirm, Dialog, Disclosure, EmptyState, FieldMessage, ListRow, Notice, ProgressBar } from "./ui/index.ts";

export function UnresolvedDeliveries({ openSession, ...shared }: Shared & { openSession: (session: string) => void }) {
  const { data, control, outcome } = shared;
  return (
    <>
      {data.execution?.unresolved?.map((entry) => {
        const key = `handoff:${entry.id}`;
        const run = data.history?.find((r) => r.id === entry.run);
        return (
          <Notice
            key={key}
            tone="warning"
            title={entry.unplaced ? "Delivery status unknown · project unknown" : "Delivery status unknown"}
            actions={
              <Actions>
                <PressButton size="sm" subject={entry.session} onPress={() => openSession(entry.session)}>
                  Open conversation
                </PressButton>
                <Confirm
                  size="sm"
                  danger
                  label="Resolve delivery…"
                  confirmLabel="I checked the client"
                  question="Confirm you checked that the client stopped and has no queued prompt. This frees the session for other work."
                  disabled={control(key).disabled}
                  {...confirmSends(shared, key, { to: "runs", change: { action: "resolve-handoff", project: data.project, id: entry.id } }, entry)}
                />
              </Actions>
            }
          >
            {sessionName(data, entry.session)} · {clock(entry.sentAt)} {run && ` · ${goalOf(run.goal)}`}
            {outcome(key)}
          </Notice>
        );
      })}
    </>
  );
}

export function AllWorkstreams({
  open,
  openSession,
  after,
  ...shared
}: Shared & {
  open: (scope: string) => void;
  openSession: (session: string) => void;
  /** What the owner wrote from here, and the coordinator's conversation: under the workstreams, in the same scroll. */
  after?: ReactNode;
}) {
  const { data } = shared;
  const projectLeader = data.execution?.targets.find((t) => t.scope === null)?.session;
  const rows = (data.streams ?? []).filter(({ scope, run }) => run || !data.workstreams.find((w) => w.id === scope)?.archived);
  return (
    <div className="team-scroll-wrap">
      <section className="team-scroll team-scroll--page" aria-label="Workstream runs">
        {projectLeader && (
          <Actions>
            <span>Project leader · {sessionName(data, projectLeader)}</span>
            <PressButton subject={projectLeader} size="sm" onPress={() => openSession(projectLeader)}>
              Open conversation
            </PressButton>
          </Actions>
        )}
        <UnresolvedDeliveries {...shared} openSession={openSession} />
        {rows.length === 0 && <EmptyState>Create a workstream to choose its leader and start a run.</EmptyState>}
        {rows.length > 0 && <StreamList data={data} rows={rows} open={open} />}
        {data.conversation.some((e) => e.kind === "update") && (
          <section className="ui-stack" aria-label="Outside runs">
            <h3>Outside runs</h3>
            {data.conversation.map(
              (e) =>
                e.kind === "update" && (
                  <p key={e.id}>
                    {sessionName(data, e.session)} · {e.summary || e.original || e.did}
                  </p>
                ),
            )}
          </section>
        )}
        <RunHistory data={data} />
        {after}
      </section>
    </div>
  );
}

/**
 * The project's workstreams as one list: a row each, which opens the workstream wherever it is pressed. The row says
 * who leads it and how its run stands, then what the run is for; at its end is the run's state in a word and how many
 * of its tasks are done. What stops a workstream stays in view under its row, and its tasks are a press away.
 */
function StreamList({ data, rows, open }: { data: TeamPageData; rows: NonNullable<TeamPageData["streams"]>; open: (scope: string) => void }) {
  const listed = rows.map((row) => ({ ...row, progress: runProgress(row.run, row.tasks) }));
  // Where any of them has tasks, each keeps the place of the count: the states stand in one line down the list.
  const counted = listed.some((row) => row.run && row.progress.total > 0);
  return (
    <Card title="Project summary" label="Workstreams">
      <ul className="team-streams">
        {listed.map(({ scope, run, tasks, progress }) => {
          const name = streamName(data, scope);
          const leader = data.execution?.targets.find((t) => t.scope === scope)?.session;
          const active = run && run.state !== "ended";
          const left = run ? Math.max(0, run.turnLimit - run.turnsUsed) : 0;
          const status = !run
            ? "No run"
            : !active
              ? "Ended"
              : run.state === "paused" || data.pausedAll
                ? "Paused"
                : !leader
                  ? "Needs a leader"
                  : !left
                    ? "At limit"
                    : progress.blocked
                      ? "Blocked"
                      : progress.exceptions
                        ? "Needs you"
                        : run.latestPlan?.state === "proposed"
                          ? "Plan waiting"
                          : "Running";
          // A workstream without a run has no tasks of one to show.
          const has = run ? progress : null;
          const stuck = has?.open.filter((t) => t.blocker || t.column === "blocked") ?? [];
          const stopped = !!(active && (run.planBlocked || run.planStalled));
          const tasksListed = !!has && (has.open.length > 0 || has.aside > 0);
          const stands =
            run &&
            [
              run.latestPlan ? `Plan ${run.latestPlan.revision} · ${PLAN_STATE[run.latestPlan.state]}` : "No plan",
              active ? `${left} of ${run.turnLimit} turns left` : `${run.turnsUsed} of ${run.turnLimit} turns used`,
              // The count at the row's end says how many are done. The note is said where it says more than that.
              has?.total && has.note !== `${has.done} of ${has.total} done` ? has.note : "",
            ]
              .filter(Boolean)
              .join(" · ");
          return (
            <li key={scope} className="team-stream">
              <ListRow
                label={<span>{name}</span>}
                title={`Open ${name}`}
                onSelect={() => open(scope)}
                help={
                  <>
                    <span className="team-stream-line">
                      {leader ? <NameOf data={data} session={leader} before="Leader · " /> : "No leader"}
                      {stands && ` · ${stands}`}
                    </span>
                    {run && (
                      <span className="team-stream-line" title={run.goal}>
                        {goalOf(run.goal)}
                      </span>
                    )}
                  </>
                }
                end={
                  <>
                    <Badge tone={!active ? "neutral" : status === "Running" ? "success" : "warning"}>{status}</Badge>
                    {counted && (
                      <span className="team-stream-progress">
                        {has && has.total > 0 && (
                          <>
                            <span>
                              {has.done}/{has.total}
                            </span>
                            <span className="team-stream-bar">
                              <ProgressBar value={has.done} max={has.total} label={`${name} tasks completed`} />
                            </span>
                          </>
                        )}
                      </span>
                    )}
                  </>
                }
              />
              {(stuck.length > 0 || stopped || tasksListed) && (
                <div className="team-stream-more">
                  {stuck.map((t) => (
                    <FieldMessage key={t.id} tone="warning">
                      “{t.title}” · Blocked{t.blocker && ` · ${t.blocker}`}
                    </FieldMessage>
                  ))}
                  {active && run.planBlocked && <FieldMessage tone="warning">{run.planBlocked.message}</FieldMessage>}
                  {active && run.planStalled && <FieldMessage tone="warning">The leader has not proposed a plan.</FieldMessage>}
                  {tasksListed && (
                    <Disclosure
                      summary="Tasks"
                      meta={[progress.open.length ? `${progress.open.length} open` : "", progress.aside ? `${progress.aside} set aside` : ""]
                        .filter(Boolean)
                        .join(", ")}
                    >
                      <ul className="team-stream-tasks">
                        {progress.aside > 0 &&
                          tasks.map((t) => {
                            const label = setAsideLabel(t);
                            return (
                              label && (
                                <li key={t.id}>
                                  “{t.title}” · {label}
                                </li>
                              )
                            );
                          })}
                        {progress.open.map((t) => {
                          const worker = t.holder ?? t.agent;
                          return (
                            <li key={t.id}>
                              <span>“{t.title}”</span>
                              <span className="team-meta">
                                {worker ? sessionName(data, worker) : "Unassigned"}
                                {t.reviewer && ` · Review by ${sessionName(data, t.reviewer)}`}
                              </span>
                            </li>
                          );
                        })}
                      </ul>
                    </Disclosure>
                  )}
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </Card>
  );
}

const PAGE_SIZE = 10;

/** Includes earlier project runs, even after the owner opts in. The selected plan is read by id on demand. */
export function RunHistory({ data }: { data: TeamPageData }) {
  const [page, turn] = useState(0);
  const [chosen, choose] = useState<string>();
  const ended = data.history?.filter((r) => r.state === "ended") ?? [];
  if (!ended.length) return null;
  const max = Math.ceil(ended.length / PAGE_SIZE);
  const now = Math.min(page, max - 1);
  const selected = ended.find((r) => r.id === chosen);
  return (
    <section className="ui-stack" aria-label="Ended runs">
      <h3>Ended runs ({ended.length})</h3>
      {ended.slice(now * PAGE_SIZE, (now + 1) * PAGE_SIZE).map((r) => (
        <div key={r.id}>
          <p>
            {r.leaderScope ? streamName(data, r.leaderScope) : "Project"} · {goalOf(r.goal)}
          </p>
          <p className="team-meta">
            {clock(r.startedAt)} · {r.turnsUsed} of {r.turnLimit} turns used
          </p>
          <PressButton size="sm" subject={r.id} onPress={() => choose(r.id)}>
            View run history
          </PressButton>
        </div>
      ))}
      {max > 1 && (
        <Actions>
          <PressButton size="sm" subject={String(now)} onPress={() => turn(now - 1)} disabled={!now}>
            Newer
          </PressButton>
          <span>
            Page {now + 1} of {max}
          </span>
          <PressButton size="sm" subject={String(now)} onPress={() => turn(now + 1)} disabled={now + 1 >= max}>
            Older
          </PressButton>
        </Actions>
      )}
      {selected && (
        <Dialog open title="Run history" onClose={() => choose(undefined)}>
          <p>{selected.goal}</p>
          <p className="team-meta">{selected.id}</p>
          {selected.leaderScope && <TeamWorkers run={selected.id} disabled onChange={room.outdated} />}
          <PastPlans key={selected.id} run={selected.id} data={data} />
        </Dialog>
      )}
    </section>
  );
}

function PastPlans({ run, data }: { run: string; data: TeamPageData }) {
  const [plans, set] = useState<TeamPageData["plans"] | null>();
  useEffect(() => {
    const controller = new AbortController();
    api.teamPlans(run, controller.signal).then(
      (p) => set(p.run === run ? p.plans : null),
      () => {
        if (!controller.signal.aborted) set(null);
      },
    );
    return () => controller.abort();
  }, [run]);
  if (plans === null) return <Notice tone="danger">Couldn't read this run's plans. Reopen the history to try again.</Notice>;
  if (!plans) return <p role="status">Reading the run…</p>;
  if (!plans.length) return <EmptyState>No plan was proposed.</EmptyState>;
  return (
    <div className="ui-stack">
      {plans.map((p) => (
        <section key={p.id}>
          <h3>
            Revision {p.revision} · {PLAN_STATE[p.state]}
          </h3>
          <p className="team-meta">
            {planBy(data, p)} · {clock(p.proposedAt)}
          </p>
          <PlanTasks data={data} proposal={p.proposal} />
        </section>
      ))}
    </div>
  );
}

/** Whether the project's workstreams run independently, as the one control that changes it. It is shown in one place at a time. */
export function ExecutionSwitch(shared: Shared) {
  const { data, control, outcome } = shared;
  const policy = data.execution;
  if (!policy) return null;
  const independent = policy.mode === "workstreams";
  const active = independent ? policy.targets.some((t) => t.run) : data.run && data.run.state !== "ended";
  const change: TeamAction = {
    to: "runs",
    change: { action: "execution", project: data.project, revision: policy.revision, mode: independent ? "single" : "workstreams" },
  };
  return (
    <>
      {active ? (
        <p className="team-meta">End open runs before switching.</p>
      ) : (
        <Actions>
          <Confirm
            size="sm"
            label={independent ? "Return to one run" : "Enable independent workstreams"}
            question={
              independent
                ? "Return this project to a single shared room? Workstream roles and past runs are kept."
                : "Enable concurrent runs for this project? Each workstream needs its own leader and separate participants. The project leader stays in place."
            }
            disabled={control("execution").disabled}
            {...confirmSends(shared, "execution", change)}
          />
        </Actions>
      )}
      {outcome("execution")}
    </>
  );
}

/** Last in the overview of all workstreams: how the project goes back to one run. */
export function ExecutionSetting(shared: Shared) {
  return (
    <section className="team-run ui-stack" aria-label="Project execution">
      <h3>Project execution</h3>
      <p className="team-meta">Independent workstreams</p>
      <ExecutionSwitch {...shared} />
    </section>
  );
}

export type LeaderRequest = Extract<TeamAction, { to: "preview-leader" }>["request"];

export function LeaderPreview({ request, close, ...shared }: Shared & { request: LeaderRequest; close: () => void }) {
  const { data, control, outcome } = shared;
  const [preview, set] = useState<ScopeSummary>();
  const [error, fail] = useState<string>();
  useEffect(() => {
    let mounted = true;
    api.previewScope(request).then(
      ({ result }) => {
        if (mounted) set(result);
      },
      (e) => {
        if (mounted) fail(e instanceof Error ? e.message : "The change couldn't be checked.");
      },
    );
    return () => {
      mounted = false;
    };
  }, [request]);
  const target = data.target;
  const changed = target?.scope !== request.scope || target.epoch !== request.epoch;
  const state = control("apply-leader");
  return (
    <Dialog open title={`Leader for ${streamName(data, request.scope)}`} onClose={close}>
      <div className="ui-stack">
        <p>Appoint {sessionName(data, request.session)} to lead this workstream only. The project leader and other workstreams stay unchanged.</p>
        <p className="team-meta">{request.session}</p>
        {changed ? (
          <Notice tone="warning">This workstream changed. Close this window and choose again.</Notice>
        ) : error ? (
          <Notice tone="danger">{error}</Notice>
        ) : !preview ? (
          <p role="status">Checking this change…</p>
        ) : (
          <>
            <p className="team-meta">Grants {preview.actions.join(", ")}</p>
            {preview.affected.map((d) => (
              <Notice key={d.id} tone="warning">
                This ends the {d.role} role for {sessionName(data, d.session)}, including {d.offers.length} open offers and {d.reviews.length} active reviews.
              </Notice>
            ))}
            {preview.work.map((w) => (
              <p key={w.generation}>
                {w.title} · Revision {w.revision} {w.open.map((x) => x.kind).join(", ")}
              </p>
            ))}
            {preview.blocked && <Notice tone="warning">Resolve the open work before changing leadership.</Notice>}
          </>
        )}
        {outcome("apply-leader")}
        <Actions>
          <PressButton subject="cancel" disabled={state.busy} onPress={close}>
            Cancel
          </PressButton>
          {!changed && preview && !preview.blocked && (
            <PressButton variant="primary" {...state} {...pressSends(shared, "apply-leader", { to: "apply-leader", token: preview.token }, request, close)}>
              Appoint leader
            </PressButton>
          )}
        </Actions>
      </div>
    </Dialog>
  );
}
