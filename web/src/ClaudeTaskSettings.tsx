import { useEffect, useRef, useState } from "react";
import type { ClaudeTaskView, KnowledgeRevision } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import { Button } from "./ui/index.ts";

export function ClaudeTaskSettings({
  enrollment,
  changes,
  setIntake,
}: {
  enrollment: string | null;
  changes: EventTarget;
  setIntake: (value: { id: string; name: string; enrollment: string } | undefined) => void;
}) {
  const [state, setState] = useState<ClaudeTaskView | null>(null);
  const [records, setRecords] = useState<KnowledgeRevision[]>([]);
  const [before, setBefore] = useState<string>();
  const [next, setNext] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [prompt, setPrompt] = useState("");
  const [observe, setObserve] = useState(false);
  const [answer, setAnswer] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState(false);
  const [version, setVersion] = useState(0);
  const task = useRef<AbortController | null>(null);
  useEffect(() => () => task.current?.abort(), []);
  useEffect(() => {
    const stop = watchQuery(
      changes,
      async (signal) => {
        const scope = await api.claudeTaskView(enrollment, [], signal);
        if (!scope.available || !enrollment || !scope.collection) return { scope, rows: [], next: null };
        const page = await api.knowledgeRecords(enrollment, undefined, before);
        const live = await api.claudeTaskView(
          enrollment,
          page.rows.map((row) => row.item),
          signal,
        );
        return { scope: live, ...page };
      },
      ({ scope, rows, next }) => {
        setLoadError(false);
        setState(scope);
        setRecords(rows);
        setNext(next);
        const collection = scope.available && scope.collection;
        setIntake(enrollment && collection && collection.includeNew ? { id: collection.id, name: collection.name, enrollment } : undefined);
      },
      () => {
        setState(null);
        setRecords([]);
        setIntake(undefined);
        setLoadError(true);
      },
    );
    return stop;
  }, [enrollment, changes, version, before, setIntake]);
  if (!state?.available)
    return loadError ? (
      <p role="alert">
        Claude task settings could not be loaded.{" "}
        <Button type="button" onClick={() => setVersion((v) => v + 1)}>
          Refresh
        </Button>
      </p>
    ) : null;
  const { collection, epoch, profile, launchProfile, active, observations } = state;
  async function change(request: Record<string, unknown>) {
    setError("");
    setPending(true);
    try {
      await api.changeClaudeTask({ enrollment, collection: collection?.id ?? null, epoch, launchProfile, ...request });
      setSelected([]);
      setVersion((v) => v + 1);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setPending(false);
    }
  }
  async function run() {
    if (!enrollment || !collection || !epoch || task.current) return;
    const controller = new AbortController();
    task.current = controller;
    // The opt-in covers this request only. The next task starts read-only.
    const allowObservations = observations && observe;
    setObserve(false);
    setAnswer("");
    setError("");
    setPending(true);
    try {
      const res = await api.runClaudeTask(
        { enrollment, collection: collection.id, epoch, prompt, ...(allowObservations && { observe: true }) },
        controller.signal,
      );
      if (!controller.signal.aborted) setAnswer(res.answer);
    } catch (e) {
      if (!controller.signal.aborted) setError((e as Error).message);
    } finally {
      task.current = null;
      setPending(false);
      setVersion((v) => v + 1);
    }
  }
  return (
    <section className="ui-group claude-task">
      <h4 className="ui-group-title">Claude memory task</h4>
      {state.billingBlocked ? (
        <p>Claude tasks are disabled because the current connection cannot verify billing before starting. See Usage &amp; Billing.</p>
      ) : (
        <p>
          One fresh Claude session can search and read the selected collection for up to {state.taskMs / 1000} seconds. The task prompt and retrieved records
          can reach Anthropic. Revocation stops subsequent reads. Same-account processes can access local data.
        </p>
      )}
      {profile !== launchProfile ? (
        <Button type="button" disabled={pending} onClick={() => change({ action: "trust" })}>
          Trust this Claude configuration
        </Button>
      ) : (
        <Button type="button" onClick={() => change({ action: "withdraw-trust" })}>
          Withdraw Claude trust
        </Button>
      )}
      {active && (
        <Button type="button" onClick={() => change({ action: "stop", unit: active.unit })}>
          Stop active task
        </Button>
      )}
      {profile === launchProfile &&
        enrollment &&
        (!collection ? (
          <Button type="button" disabled={pending} onClick={() => change({ action: "collection", name: "Task evidence", includeNew: true })}>
            Create Task evidence collection
          </Button>
        ) : (
          <>
            <p>
              <strong>{collection.name}</strong> · Existing owner records are private until shared. New records use the audience chosen at submission.
            </p>
            {records.length > 0 && (
              <fieldset>
                <legend>Record access</legend>
                {records.map((row) => (
                  <label key={row.item}>
                    <input
                      type="checkbox"
                      checked={selected.includes(row.item)}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        setSelected((ids) => (checked ? [...ids, row.item] : ids.filter((id) => id !== row.item)));
                      }}
                    />{" "}
                    {row.body.slice(0, 75)} · {collection.classified.includes(row.item) ? "Shared" : "Private"}
                  </label>
                ))}
                <Button type="button" disabled={!selected.length || pending} onClick={() => change({ action: "classify", items: selected, share: true })}>
                  Share selected
                </Button>
                <Button type="button" disabled={!selected.length || pending} onClick={() => change({ action: "classify", items: selected, share: false })}>
                  Make selected private
                </Button>
                {next && (
                  <Button
                    type="button"
                    onClick={() => {
                      setBefore(next);
                      setSelected([]);
                    }}
                  >
                    Older records
                  </Button>
                )}
                {before && (
                  <Button
                    type="button"
                    onClick={() => {
                      setBefore(undefined);
                      setSelected([]);
                    }}
                  >
                    Latest records
                  </Button>
                )}
              </fieldset>
            )}
            <label>
              Task for Claude
              <textarea className="ui-input" maxLength={4000} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
            </label>
            {observations && (
              <label>
                <input type="checkbox" checked={observe} onChange={(e) => setObserve(e.target.checked)} /> Allow unverified observations for this task
                <br />
                <small>Claude can cite exact spans of shared records. Observations stay unverified and change no record.</small>
              </label>
            )}
            <Button type="button" disabled={state.billingBlocked || pending || !!active || !prompt.trim() || !epoch} onClick={run}>
              Authorize and run this task
            </Button>
            {answer && <p aria-label="Claude task result">{answer}</p>}
          </>
        ))}
      {error && <p role="alert">{error}</p>}
    </section>
  );
}
