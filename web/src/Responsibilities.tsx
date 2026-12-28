import { CopyField, NavRow, Disclosure } from "./ui/index.ts";
import { active, current, reviewClass, reviewLabel, reviewCaptions, type Review, type Task } from "./workspace.ts";

export function responsibilities(tasks: Task[], reviews: Review[]) {
  const targets = new Map(tasks.map((t) => [t.id, t]));
  const held = tasks.filter((t) => t.claim);
  const rows = reviews.filter((r) => targets.has(r.task));
  const open = rows.filter((r) => active(r) && current(targets.get(r.task)!, r));
  const past = rows.filter((r) => !open.includes(r));
  return { held, open, past, targets };
}

/** A role is not a claim. Only the current proposal's active reviews count here. */
export function Responsibilities({
  work,
  identity,
  inspect,
}: {
  work: ReturnType<typeof responsibilities>;
  identity: (key: string) => string;
  inspect: (task: Task, review?: Review) => void;
}) {
  const { held, open, past, targets } = work;
  const sessions = new Set([...held.map((t) => t.claim!.holder), ...open.map((r) => r.reviewer), ...past.map((r) => r.reviewer)]);
  const captions = reviewCaptions([...open, ...past], (r) => identity(r.reviewer));
  const showReview = (r: Review) => {
    const task = targets.get(r.task)!;
    return (
      <div key={r.id}>
        <NavRow
          label={task.title}
          onOpen={() => inspect(task, r)}
          summary={
            <>
              {captions.get(r.id)} · {reviewLabel(r)}
              {r.counts !== null && " · " + reviewClass(r) + " now"}
            </>
          }
        />
        <Disclosure summary="Proposal details">
          <code>
            {r.proposal} · rev {r.revision}
          </code>
        </Disclosure>
      </div>
    );
  };
  return (
    <div className="stream-responsibilities">
      <h3>Claim holders</h3>
      {held.length === 0 && <small>No current claims</small>}
      {held.map((t) => (
        <NavRow key={t.id} label={t.title} summary={identity(t.claim!.holder)} onOpen={() => inspect(t)} />
      ))}
      <h3>Reviewers</h3>
      {!open.length && <small>No active reviews</small>}
      {open.map(showReview)}
      {!!past.length && (
        <Disclosure className="past-reviews" summary={"Earlier reviews · " + past.length} chevron="end">
          {past.map(showReview)}
        </Disclosure>
      )}
      {!!sessions.size && (
        <Disclosure summary="Session keys" chevron="end">
          {[...sessions].map((key) => (
            <CopyField key={key} label={identity(key)} value={key} />
          ))}
        </Disclosure>
      )}
      {[...targets.values()].some((t) => t.context?.more) && <small>Some earlier reviews are omitted.</small>}
    </div>
  );
}
