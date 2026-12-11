// The planning board (docs/working-state.md): a read-only projection of the task records the owner keeps. A task
// record describes work: its assignee, status and evidence grant no agent anything and verify nothing.
import { useEffect, useRef, useState } from "react";
import type { Board, BoardColumn, BoardTask } from "../../src/api-types.ts";
import { api, ApiReadError, timeAgo } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";

const COLUMNS: Array<{ id: BoardColumn; label: string; help: string }> = [
  { id: "ready", label: "Ready", help: "Open, with every dependency done." },
  { id: "waiting", label: "Waiting", help: "Open, with a dependency not yet done." },
  { id: "in_progress", label: "In progress", help: "" },
  { id: "blocked", label: "Blocked", help: "" },
  { id: "done", label: "Done", help: "" },
];

export function BoardPage({ changes }: { changes: EventTarget }) {
  const [board, setBoard] = useState<Board | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);

  useEffect(
    () =>
      watchQuery(
        changes,
        (signal) => api.board(signal),
        (result) => {
          setError(null);
          setBoard(result);
        },
        (cause) =>
          setError(
            cause instanceof ApiReadError && cause.status === 404
              ? "This engine has no planning board. Restart the engine with the current version of Agent Connector."
              : "Couldn’t load the planning board. Check the engine connection and try again.",
          ),
      ),
    [changes],
  );

  async function importFile(chosen: File | undefined) {
    if (!chosen) return;
    setNotice(null);
    try {
      const parsed = JSON.parse(await chosen.text());
      const { added } = await api.importTasks(parsed);
      setNotice(`Added ${added.length} ${added.length === 1 ? "task" : "tasks"}.`);
    } catch (cause) {
      setNotice(cause instanceof SyntaxError ? "That file isn’t JSON." : `Nothing was added. ${cause instanceof Error ? cause.message : ""}`);
    } finally {
      if (file.current) file.current.value = "";
    }
  }

  const byId = new Map(board?.tasks.map((t) => [t.id, t]) ?? []);
  const cancelled = board?.tasks.filter((t) => t.column === "cancelled") ?? [];
  return (
    <div className="stats board">
      <div className="stats-head">
        <div>
          <h2 className="stats-title">Planning board</h2>
          <p className="stats-intro">The tasks you keep. A task record describes work; it grants no agent any access.</p>
        </div>
        <div className="stats-controls">
          <button type="button" className="set-button" onClick={() => file.current?.click()}>
            Import tasks…
          </button>
          <input ref={file} type="file" accept=".json,application/json" hidden onChange={(e) => importFile(e.target.files?.[0])} />
        </div>
      </div>
      {notice && (
        <p className="board-notice" role="status">
          {notice}
        </p>
      )}
      {error && <div className="error">{error}</div>}
      {board && board.tasks.length === 0 && (
        <p className="muted">
          No tasks yet. Import a <code>tasks/1</code> file to start the board.
        </p>
      )}
      {board && board.tasks.length > 0 && (
        <div className="board-columns">
          {COLUMNS.map((column) => {
            const tasks = board.tasks.filter((t) => t.column === column.id);
            return (
              <section key={column.id} className="board-column" aria-label={column.label}>
                <h3 title={column.help || undefined}>
                  {column.label} <span className="muted">{tasks.length}</span>
                </h3>
                {tasks.map((t) => (
                  <TaskCard key={t.id} task={t} byId={byId} />
                ))}
              </section>
            );
          })}
        </div>
      )}
      {cancelled.length > 0 && (
        <details className="board-cancelled">
          <summary>Cancelled ({cancelled.length})</summary>
          {cancelled.map((t) => (
            <TaskCard key={t.id} task={t} byId={byId} />
          ))}
        </details>
      )}
    </div>
  );
}

function TaskCard({ task, byId }: { task: BoardTask; byId: Map<string, BoardTask> }) {
  return (
    <article className="board-card">
      <div className="board-card-head">
        <strong>{task.title}</strong>
        <code>{task.id}</code>
      </div>
      {task.assignee && <div className="board-meta">Assigned: {task.assignee}</div>}
      <p className="board-objective">{task.objective}</p>
      {task.blocker && <p className="board-blocker">Blocked: {task.blocker}</p>}
      {task.dependencies.length > 0 && (
        <div className="board-meta">
          Depends on:{" "}
          {task.dependencies.map((d, i) => (
            <span key={d}>
              {i > 0 && ", "}
              <code className={task.waitingOn.includes(d) ? "board-unmet" : undefined} title={byId.get(d)?.title}>
                {d}
              </code>
              {task.waitingOn.includes(d) && ` (${byId.get(d)?.status.replace("_", " ") ?? "missing"})`}
            </span>
          ))}
        </div>
      )}
      {task.dependents.length > 0 && <div className="board-meta">Needed by: {task.dependents.join(", ")}</div>}
      <details>
        <summary>Acceptance criteria ({task.acceptance.length})</summary>
        <ul>
          {task.acceptance.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      </details>
      {task.evidence.length > 0 && (
        <details>
          <summary>Completion evidence ({task.evidence.length})</summary>
          <ul>
            {task.evidence.map((e) => (
              <li key={e.label + e.ref}>
                {e.label}: <code>{e.ref}</code>
              </li>
            ))}
          </ul>
        </details>
      )}
      <div className="board-meta muted">
        Revision {task.revision} · updated {timeAgo(task.updatedAt)}
      </div>
    </article>
  );
}
