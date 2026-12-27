// The Team page's plan view: the revision that waits for the owner with everything the engine says about it, the
// owner's edit of it, and the revisions before it. Approving names exactly the revision shown (docs/team.md, "Plans").
import { Fragment, useEffect, useId } from "react";
import { type PlanProposal, TEAM_LIMITS } from "../../src/api-types.ts";
import { Markdown } from "./markdown.tsx";
import type { PlanCard, TeamAction, TeamPageData } from "./team-contract.ts";
import { LOST } from "./team-pick.ts";
import {
  addTask,
  canAddTask,
  changeTask,
  draftChanged,
  draftGaps,
  draftOf,
  type Offered,
  type PlanDraft,
  proposalOf,
  removeTask,
  type TaskDraft,
  withoutGone,
} from "./team-plan-edit.ts";
import { confirmSends, PickSelect, PressButton, pressSends, quoted, Said, type Shared, Who } from "./TeamParts.tsx";
import { approvalText, clock, PLAN_STATE, planBy, planOffers, planTarget, pressOn, runOpen, sessionFacts, sessionName, streamName } from "./team-view.ts";
import {
  Actions,
  Badge,
  Card,
  CardHelp,
  CardSection,
  Checkbox,
  Confirm,
  Disclosure,
  EmptyState,
  FieldMessage,
  Notice,
  TextArea,
  TextField,
} from "./ui/index.ts";

/**
 * The owner's unsaved edit. It names the run and the revision it began from, and stays when the page reads its data
 * again or is taken away for a while (TeamParts.tsx, useUnsaved). It is saved over that revision or over none.
 */
export interface PlanEdit {
  run: string;
  plan: string;
  revision: number;
  from: PlanProposal;
  draft: PlanDraft;
}

/** `savedEdit` forgets an edit that was saved: that one, and nothing written after it. */
type Editing = { setEdit: (edit: PlanEdit | null) => void; savedEdit: (edit: PlanEdit) => void };
type Props = Shared & Editing & { edit: PlanEdit | null };

export function PlanView({ edit, setEdit, savedEdit, ...shared }: Props) {
  const { data } = shared;
  const card = data.card;
  const earlier = data.plans.filter((p) => p.id !== card?.plan.id).reverse();
  if (!data.run)
    return (
      <EmptyState>No Team run, so no plan. What the leader says it will do in chat isn't one: a plan is proposed in a run, and you approve it here.</EmptyState>
    );
  return (
    <div className="ui-stack">
      {edit ? (
        <PlanEditor {...shared} edit={edit} setEdit={setEdit} savedEdit={savedEdit} />
      ) : card ? (
        <Decision
          {...shared}
          card={card}
          startEdit={() =>
            setEdit({ run: card.plan.run, plan: card.plan.id, revision: card.plan.revision, from: card.plan.proposal, draft: draftOf(card.plan.proposal) })
          }
        />
      ) : (
        <EmptyState>{data.needsPlan ? "The leader hasn't proposed a plan yet." : "No plan waits for you."}</EmptyState>
      )}
      {earlier.length > 0 && (
        <section aria-label="Earlier revisions" className="team-earlier">
          <h3>Earlier revisions</h3>
          {earlier.map((p) => (
            <Disclosure
              key={p.id}
              summary={`Revision ${p.revision} · ${PLAN_STATE[p.state]}`}
              meta={`${planBy(data, p)} · ${clock(p.proposedAt)}`}
              className="team-task"
            >
              <p className="team-meta">{planTarget(data, p.proposal.workstream)}</p>
              <PlanTasks data={data} proposal={p.proposal} />
            </Disclosure>
          ))}
        </section>
      )}
    </div>
  );
}

/** A plan's tasks as its author wrote them, each with its criteria: what the owner reads before deciding. */
export function PlanTasks({ data, proposal, card }: { data: TeamPageData; proposal: PlanProposal; card?: PlanCard }) {
  const titleOf = (key: string) => proposal.tasks.find((t) => t.key === key)?.title ?? key;
  return (
    <ol className="team-plan-tasks">
      {proposal.tasks.map((t) => (
        <li key={t.key}>
          <span className="team-agent-text">
            <b>{t.title}</b>
          </span>
          {t.ownerOnly && <Badge tone="info">Yours to confirm</Badge>}
          <span className="team-meta">
            Worker: {t.agent ? <Who data={data} session={t.agent} /> : "nobody named"} · Reviewer:{" "}
            {t.reviewer ? <Who data={data} session={t.reviewer} /> : "nobody named"}
            {t.dependencies.length > 0 && ` · After: ${quoted(t.dependencies.map(titleOf))}`}
          </span>
          <Markdown text={t.objective} />
          <ul className="team-reasons" aria-label="Done when">
            {t.acceptance.map((c, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a criterion is its position, and two may read the same
              <li key={i}>{c}</li>
            ))}
          </ul>
          {card?.taskIds[t.key] && <span className="team-meta">Would be created as {card.taskIds[t.key]}</span>}
        </li>
      ))}
    </ol>
  );
}

/** Approving makes the plan's text the terms of the work. It is drawn above for reading; this is what is approved, to the letter. */
function ExactText({ card }: { card: PlanCard }) {
  const purpose = card.workstream.kind === "create" && card.workstream.purpose;
  return (
    <Disclosure summary="Exactly as written">
      <dl className="team-exact">
        {purpose && (
          <>
            <dt>What the workstream is for</dt>
            <dd>{purpose}</dd>
          </>
        )}
        {card.plan.proposal.tasks.map((t) => (
          <Fragment key={t.key}>
            <dt>{t.title}</dt>
            <dd>{t.objective}</dd>
          </Fragment>
        ))}
      </dl>
    </Disclosure>
  );
}

function Decision({ data, send, control, outcome, card, startEdit }: Shared & { card: PlanCard; startEdit: () => void }) {
  const { plan } = card;
  const names = plan.proposal.tasks;
  const titles = (keys: string[]) => quoted(keys.map((k) => names.find((t) => t.key === k)?.title ?? k));
  const decide = (action: "approve" | "decline"): TeamAction => ({ to: "plans", change: { action, plan: plan.id, revision: plan.revision } });
  const open = runOpen(data);
  const revision = `${plan.id}:${plan.revision}`;
  return (
    <Card
      title={plan.revision === 1 ? "Approve the plan?" : `Approve revision ${plan.revision} of the plan?`}
      status={<Badge tone="warning">Waits for you</Badge>}
      label={`Plan revision ${plan.revision}`}
    >
      <CardHelp>
        {planBy(data, plan)} at {clock(plan.proposedAt)} · Revision {plan.revision} · {planTarget(data, plan.proposal.workstream)}
      </CardHelp>
      {card.workstream.kind === "create" && card.workstream.purpose && (
        <Said by={plan.author === "owner" ? "You" : "The leader"}>{card.workstream.purpose}</Said>
      )}
      <PlanTasks data={data} proposal={plan.proposal} card={card} />
      <ExactText card={card} />
      {card.sessions.length > 0 && (
        <CardSection>
          <h3>Who it names</h3>
          <ul className="team-named">
            {card.sessions.map((s) => (
              <li key={s.session}>
                <Who data={data} session={s.session} />
                <span className="team-meta">
                  {s.does.length > 0 && `Does: ${titles(s.does)}. `}
                  {s.reviews.length > 0 && `Reviews: ${titles(s.reviews)}. `}
                </span>
                <span className="team-meta">{sessionFacts(s).join(" · ")}</span>
                {s.cannotActYet.map((why) => (
                  <FieldMessage key={why} tone="warning">
                    {why}
                  </FieldMessage>
                ))}
                {[s.trustNote, ...s.cannotTell].filter(Boolean).map((what) => (
                  <FieldMessage key={what} tone="info">
                    {what}
                  </FieldMessage>
                ))}
              </li>
            ))}
          </ul>
          <CardHelp>{card.notKnown}</CardHelp>
        </CardSection>
      )}
      {card.notes.map((n) => (
        <FieldMessage key={n.code + (n.key ?? "")} tone="warning">
          {n.message}
        </FieldMessage>
      ))}
      {card.conflicts.length > 0 && (
        <Notice tone="warning" title="This revision can't be approved as it is" live={false}>
          <ul className="team-reasons">
            {card.conflicts.map((c) => (
              <li key={c.code + (c.key ?? "")}>{c.message}</li>
            ))}
          </ul>
        </Notice>
      )}
      <CardSection>
        <CardHelp>{approvalText(data)}</CardHelp>
        <Actions>
          <PressButton
            variant="primary"
            {...control("plan:approve")}
            disabled={control("plan:approve").disabled || !card.approvable || !open}
            {...pressSends({ data, send }, "plan:approve", decide("approve"))}
          >
            Approve
          </PressButton>
          <PressButton {...control("plan:edit")} disabled={control("plan:edit").disabled || !open} subject={revision} onPress={startEdit}>
            Edit
          </PressButton>
          <Confirm
            label="Decline"
            danger
            question="Decline this plan? Nothing is created, and the run needs another plan."
            disabled={control("plan:decline").disabled || !open}
            {...confirmSends({ data, send }, "plan:decline", decide("decline"))}
          />
        </Actions>
        {outcome("plan:approve")}
        {outcome("plan:decline")}
      </CardSection>
    </Card>
  );
}

// ---- the owner's edit ----

function PlanEditor({ data, send, control, outcome, edit, setEdit, savedEdit }: Shared & Editing & { edit: PlanEdit }) {
  // While it is being saved every field waits: what is shown is what was sent.
  const saving = control("plan:save").busy;
  const offered = planOffers(data, edit.from);
  const draft = saving ? edit.draft : withoutGone(edit.draft, offered);
  // A choice that is gone stays gone until the owner chooses again, also if it comes back.
  useEffect(() => {
    if (draft !== edit.draft) setEdit({ ...edit, draft });
  });
  const set = (next: PlanDraft) => setEdit({ ...edit, draft: next });
  // The revision this edit began from is decided or replaced: saving it would be refused, and the text is kept to copy.
  const waiting = data.card?.plan;
  const gone = data.run?.id !== edit.run || waiting?.id !== edit.plan || waiting.revision !== edit.revision;
  const gaps = draftGaps(draft);
  const changed = draftChanged(draft, edit.from);
  return (
    <Card title={`Edit revision ${edit.revision} of the plan`} status={<Badge>Not saved</Badge>} label="Edit the plan">
      <CardHelp>Saving makes the next revision, written by you. It approves nothing: you approve it afterwards.</CardHelp>
      {gone && (
        <Notice tone="warning" title="This revision no longer waits">
          It was decided or replaced while you edited. Your text is kept here, but it can't be saved over what is there now.
        </Notice>
      )}
      <fieldset className="team-edit" disabled={saving} aria-label="The plan">
        <PickSelect
          label="Workstream"
          pick={chosen(draft.workstream, (workstream) => set({ ...draft, workstream }))}
          options={offered.workstreams}
          name={(w) => streamName(data, w)}
          none="A new workstream"
        />
        {!draft.workstream && (
          <>
            <TextField label="Its name" value={draft.name} onChange={(e) => set({ ...draft, name: e.target.value })} />
            <TextField
              label="What it is for"
              help="Agents that plan can read it."
              maxLength={TEAM_LIMITS.workstreamPurposeChars}
              value={draft.purpose}
              onChange={(e) => set({ ...draft, purpose: e.target.value })}
            />
          </>
        )}
        {draft.tasks.map((t, i) => (
          <TaskFields key={t.id} data={data} draft={draft} task={t} number={i + 1} set={set} sessions={offered.sessions} />
        ))}
        <Actions>
          <PressButton disabled={!canAddTask(draft)} subject={edit.plan} onPress={() => set(addTask(draft))}>
            Add a task
          </PressButton>
        </Actions>
      </fieldset>
      <CardSection>
        {gaps.length > 0 && (
          <ul className="team-reasons" aria-label="Still needed">
            {gaps.map((g) => (
              <li key={g}>{g}</li>
            ))}
          </ul>
        )}
        <Actions>
          <PressButton
            variant="primary"
            {...control("plan:save")}
            disabled={control("plan:save").disabled || gone || gaps.length > 0 || !changed}
            // The request is made of exactly these: the plan, the revision it is saved over, and what is written.
            subject={pressOn(data, ["edit", edit.plan, edit.revision, draft])}
            onPress={async () => {
              const change = { action: "edit" as const, plan: edit.plan, revision: edit.revision, proposal: proposalOf(draft) };
              if (await send("plan:save", { to: "plans", change })) savedEdit(edit);
            }}
          >
            Save as the next revision
          </PressButton>
          {changed ? (
            <Confirm
              label="Discard the edit"
              // It writes nothing to the engine, and takes away what the owner wrote: for this revision of this plan.
              subject={pressOn(data, ["discard", edit.run, edit.plan, edit.revision], saving)}
              disabled={saving}
              question="Discard what you wrote? The plan stays as it was."
              onConfirm={() => setEdit(null)}
            />
          ) : (
            <PressButton subject={edit.plan} onPress={() => setEdit(null)}>
              Close
            </PressButton>
          )}
        </Actions>
        {outcome("plan:save")}
      </CardSection>
    </Card>
  );
}

/** A choice of the draft's as its select shows it: one that is gone was marked so (withoutGone). */
const chosen = (value: string, choose: (value: string) => void) =>
  value === LOST ? { value: "", dropped: "gone" as const, choose } : { value, dropped: null, choose };

function TaskFields({
  data,
  draft,
  task,
  number,
  set,
  sessions,
}: {
  data: TeamPageData;
  draft: PlanDraft;
  task: TaskDraft;
  number: number;
  set: (draft: PlanDraft) => void;
  sessions: Offered["sessions"];
}) {
  const heading = useId();
  const change = (part: Partial<Omit<TaskDraft, "id">>) => set(changeTask(draft, task.id, part));
  const others = draft.tasks.filter((t) => t.id !== task.id);
  const name = (t: TaskDraft) => t.title.trim() || t.key.trim() || "A task with no title";
  const who = (label: string, value: string, choose: (session: string) => void) => (
    <PickSelect label={label} pick={chosen(value, choose)} options={sessions ?? []} name={(s) => sessionName(data, s)} none="Nobody" />
  );
  return (
    <CardSection>
      <section className="team-task-fields" aria-labelledby={heading}>
        <div className="team-main-head">
          <h3 id={heading}>Task {number}</h3>
          <PressButton
            size="sm"
            variant="danger-quiet"
            subject={task.id}
            onPress={() => set(removeTask(draft, task.id))}
            aria-label={`Remove task ${number}, ${name(task)}`}
          >
            Remove
          </PressButton>
        </div>
        <TextField label="Title" value={task.title} onChange={(e) => change({ title: e.target.value })} />
        <TextArea label="Objective" rows={2} value={task.objective} onChange={(e) => change({ objective: e.target.value })} />
        <TextArea
          label="Done when"
          help={`One criterion a line, up to ${TEAM_LIMITS.taskCriteria}.`}
          rows={3}
          value={task.criteria}
          onChange={(e) => change({ criteria: e.target.value })}
        />
        <div className="team-pair">
          {who("Worker", task.agent, (agent) => change({ agent }))}
          {who("Reviewer", task.reviewer, (reviewer) => change({ reviewer }))}
        </div>
        <TextField
          label="Short name"
          help="Lower-case letters, digits, dots and hyphens. The task's id ends with it."
          spellCheck={false}
          value={task.key}
          onChange={(e) => change({ key: e.target.value })}
        />
        {others.length > 0 && (
          <fieldset className="team-after">
            <legend className="ui-field-label">After</legend>
            {others.map((o) => (
              <Checkbox
                key={o.id}
                label={name(o)}
                checked={task.after.includes(o.id)}
                onChange={(e) => change({ after: e.target.checked ? [...task.after, o.id] : task.after.filter((d) => d !== o.id) })}
              />
            ))}
          </fieldset>
        )}
        <Checkbox
          label="I confirm this one myself, whatever its review says"
          checked={task.ownerOnly}
          onChange={(e) => change({ ownerOnly: e.target.checked })}
        />
      </section>
    </CardSection>
  );
}
