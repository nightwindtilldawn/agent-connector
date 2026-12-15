import { useEffect, useState, type ReactNode } from "react";
import type { WorkstreamActivity, WorkstreamActivityRow } from "../../src/api-types.ts";
import { api, ApiReadError } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";

type Props = {
  changes: EventTarget;
  project: string;
  stream: string | null;
  fallback: ReactNode;
  line: (e: WorkstreamActivityRow) => ReactNode;
};

export function Activity({ changes, project, stream, fallback, line }: Props) {
  const [kind, filter] = useState("All");
  const [before, page] = useState<string | null>(null);
  const [attempt, retry] = useState(0);
  const [result, show] = useState<WorkstreamActivity | "error" | "legacy">();
  useEffect(
    () =>
      watchQuery(
        changes,
        (signal) => api.workstreamActivity(project, stream, kind, before, signal),
        show,
        (error) => show(error instanceof ApiReadError && error.status === 404 ? "legacy" : "error"),
      ),
    [changes, project, stream, kind, before, attempt],
  );
  if (result === "legacy") return fallback;
  function load(next: string | null, selected = kind) {
    show(undefined);
    filter(selected);
    page(next);
    retry((n) => n + 1);
  }
  const data = typeof result === "object" ? result : undefined;
  const groups = new Map<string, WorkstreamActivityRow[]>();
  for (const row of data?.rows ?? []) {
    const day = new Date(row.at).toLocaleDateString();
    if (!groups.has(day)) groups.set(day, []);
    groups.get(day)?.push(row);
  }
  return (
    <div className="timeline">
      <small>Recorded activity · Times are local</small>
      <div className="filters">
        {["All", "Tasks", "Reviews", "Coordination"].map((x) => (
          <button key={x} type="button" className="wb-btn" aria-pressed={kind === x} onClick={() => load(null, x)}>
            {x}
          </button>
        ))}
      </div>
      {!result && <p role="status">Loading activity…</p>}
      {result === "error" && (
        <p role="status">
          Activity unavailable.{" "}
          <button className="wb-btn" type="button" onClick={() => load(before)}>
            Retry
          </button>
        </p>
      )}
      {data?.stale && <p role="status">History changed. Return to the latest activity to continue.</p>}
      {data && !data.stale && !data.rows.length && <p>{kind === "All" ? "No activity recorded in this workstream." : "No activity matches this filter."}</p>}
      {before && (
        <button type="button" className="wb-btn" onClick={() => load(null)}>
          Latest activity
        </button>
      )}
      {[...groups].map(([day, rows]) => (
        <section key={day}>
          <h3>{day}</h3>
          {rows.map(line)}
        </section>
      ))}
      {data?.next && (
        <button type="button" className="wb-btn" onClick={() => load(data.next)}>
          Earlier activity
        </button>
      )}
    </div>
  );
}
