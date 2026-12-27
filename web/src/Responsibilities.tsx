import { Button, Disclosure } from "./ui/index.ts";
import { active, current, reviewClass, reviewLabel, type Review, type Task } from "./workspace.ts";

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
  const showReview = (r: Review) => {
    const task = targets.get(r.task)!;
    return (
      <div key={r.id}>
        <Button wrap variant="quiet" onClick={() => inspect(task, r)}>
          {identity(r.reviewer)}
        </Button>
        <small>
          {task.title} · {reviewLabel(r)}
          {r.counts !== null && " · " + reviewClass(r) + " now"}
        </small>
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
        <div key={t.id}>
          <Button wrap variant="quiet" onClick={() => inspect(t)}>
            {identity(t.claim!.holder)}
          </Button>
          <small>{t.title}</small>
        </div>
      ))}
      <h3>Reviewers</h3>
      {!open.length && <small>No active reviews</small>}
      {open.map(showReview)}
      <h3>Earlier reviews{past.length > 0 && " · " + past.length}</h3>
      {past.length ? past.map(showReview) : <small>No earlier reviews shown</small>}
      {[...targets.values()].some((t) => t.context?.more) && <small>Some earlier reviews are omitted.</small>}
    </div>
  );
}
