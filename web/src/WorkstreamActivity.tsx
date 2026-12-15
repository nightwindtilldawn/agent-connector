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
  const [query, setQuery] = useState<{ kind: string; before: string | null }>({ kind: "All", before: null });
  const { kind, before } = query;
  const [result, show] = useState<WorkstreamActivity | "error" | "legacy">();
  useEffect(() => {
    // Refresh at most once per burst of engine updates, only while this view is mounted.
    const updates = new EventTarget();
    let timer: ReturnType<typeof setTimeout> | undefined;
    function queue() {
      timer ??= setTimeout(() => {
        timer = undefined;
        updates.dispatchEvent(new Event("change"));
      }, 350);
    }
    changes.addEventListener("change", queue);
    const stop = watchQuery(
      updates,
      (signal) => api.workstreamActivity(project, stream, query.kind, query.before, signal),
      show,
      (error) => show(error instanceof ApiReadError && error.status === 404 ? "legacy" : "error"),
    );
    return () => {
      changes.removeEventListener("change", queue);
      clearTimeout(timer);
      stop();
    };
  }, [changes, project, stream, query]);
  if (result === "legacy") return fallback;
  function load(next: string | null, selected = kind) {
    show(undefined);
    setQuery({ kind: selected, before: next });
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
