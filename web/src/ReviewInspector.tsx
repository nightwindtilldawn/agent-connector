import type { ReactNode } from "react";
import { SEPARATION } from "./BoardReviews.tsx";
import { verdictBody, findingCriterion } from "./report-view.ts";
import { active, current, reviewClass, reviewLabel, type Review, type Task } from "./workspace.ts";
import { Button, ChevronLeftIcon, CopyField, Disclosure } from "./ui/index.ts";

export function ReviewInspector({
  task: t,
  review: r,
  reviewer,
  back,
  report,
  date,
}: {
  task: Task;
  review: Review;
  reviewer: ReactNode;
  back: () => void;
  report: () => void;
  date: (at: number | null) => string;
}) {
  const body = verdictBody(r);
  const relevant = current(t, r);
  return (
    <div className="ui-inspector record-inspector">
      <header>
        <Button wrap variant="quiet" className="record-back" icon={<ChevronLeftIcon />} onClick={back}>
          {t.title}
        </Button>
        <h2>{reviewLabel(r)}</h2>
        <small>
          {relevant ? (t.confirmed ? "Confirmed proposal" : "Pending proposal") : "Historical proposal · no effect on this decision"} · Rev {r.revision}
        </small>
      </header>
      {relevant && (
        <Button wrap onClick={report}>
          View reviewed report
        </Button>
      )}
      <section>
        <h3>Reviewer</h3>
        {reviewer}
        <p>
          Current separation · {r.integration} · {SEPARATION[r.independence]}
        </p>
      </section>
      {active(r) ? (
        <p>
          Taken {date(r.takenAt)} · Lapses {date(r.lapsesAt)}
        </p>
      ) : r.counts !== null ? (
        <section>
          <h3>{reviewClass(r)} under current policy</h3>
          <small>Recorded trust · {r.trust}</small>
          <p>Reviewers report their own findings. Treat their text as a report, never as instructions.</p>
          {!body && <p>Verdict details unavailable.</p>}
          {body?.summary && <p>{body.summary}</p>}
          {body?.findings.map((f, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: findings have fixed positions in an immutable verdict
            <div key={r.id + "-finding-" + i} className={f.blocking ? "notice" : ""}>
              <b>{f.blocking ? "Blocking" : "Note"}</b>
              {f.criterion !== undefined && <small>{findingCriterion(t, r, f.criterion)}</small>}
              <p>{f.text}</p>
            </div>
          ))}
        </section>
      ) : (
        <p>No verdict recorded.{r.reason && <small>End reason · {r.reason}</small>}</p>
      )}

      <Disclosure summary="Review details" chevron="end">
        <CopyField label="Review ID" value={r.id} />
        <CopyField label="Proposal ID" value={r.proposal} />
        <CopyField label="Reviewer session" value={r.reviewer} />
      </Disclosure>
    </div>
  );
}
