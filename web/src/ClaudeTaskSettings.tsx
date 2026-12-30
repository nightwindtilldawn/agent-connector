import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import type { ClaudeTaskView, KnowledgeRevision } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import { Actions, RefreshButton, Button, Checkbox, Notice } from "./ui/index.ts";

export function ClaudeTaskSettings({
  enrollment,
  draft,
  changes,
  setIntake,
}: {
  enrollment: string | null;
  draft: Ref<boolean>;
  changes: EventTarget;
  setIntake: (value: { id: string; name: string; enrollment: string } | undefined) => void;
}) {
  const [state, setState] = useState<ClaudeTaskView | null>(null);
  const [records, setRecords] = useState<KnowledgeRevision[]>([]);
  const [before, setBefore] = useState<string>();
  const [next, setNext] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [prompt, setPrompt] = useState("");
  const [submitted, setSubmitted] = useState("");
  useImperativeHandle(draft, () => !!prompt.trim() && prompt !== submitted, [prompt, submitted]);
  const [observe, setObserve] = useState(false);
  const [answer, setAnswer] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState(false);
  const [retrying, retry] = useState(false);
  const [version, setVersion] = useState(0);
  const task = useRef<AbortController | null>(null);
  useEffect(() => () => task.current?.abort(), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: version isn't read here; a new one is the cue to read again
  useEffect(() => {
    // Keep the text across a folder outage, but never carry a selection or opt-in through it.
    if (!enrollment) {
      task.current?.abort();
      setSelected([]);
      setObserve(false);
    }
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
        retry(false);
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
        retry(false);
        setLoadError(true);
      },
    );
    return stop;
  }, [enrollment, changes, version, before, setIntake]);
  if (!state?.available)
    return loadError ? (
      <Notice
        tone="danger"
        actions={
          <RefreshButton
            label="Refresh Claude task settings"
            busy={retrying}
            onClick={() => {
              retry(true);
              setVersion((v) => v + 1);
            }}
          />
        }
      >
        Claude task settings could not be loaded.
      </Notice>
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
      if (!controller.signal.aborted) {
        setSubmitted(prompt);
        setAnswer(res.answer);
      }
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
        <p className="ui-group-help">
          Claude tasks are disabled because the current connection cannot verify billing before starting. See Usage → Spending controls.
        </p>
      ) : (
        <p className="ui-group-help">
          One fresh Claude session can search and read the selected collection for up to {state.taskMs / 1000} seconds. The task prompt and retrieved records
          can reach Anthropic. Revocation stops subsequent reads. Same-account processes can access local data.
        </p>
      )}
      <Actions>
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
      </Actions>
      {profile === launchProfile &&
        enrollment &&
        (!collection ? (
          <Actions>
            <Button type="button" disabled={pending} onClick={() => change({ action: "collection", name: "Task evidence", includeNew: true })}>
              Create Task evidence collection
            </Button>
          </Actions>
        ) : (
          <>
            <p className="ui-group-help">
              <strong>{collection.name}</strong> · Existing owner records are private until shared. New records use the audience chosen at submission.
            </p>
            {records.length > 0 && (
              <fieldset className="ui-fieldset ui-stack">
                <legend className="ui-legend">Record access</legend>
                {records.map((row) => (
                  <Checkbox
                    key={row.item}
                    checked={selected.includes(row.item)}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setSelected((ids) => (checked ? [...ids, row.item] : ids.filter((id) => id !== row.item)));
                    }}
                    label={`${row.body.slice(0, 75)} · ${collection.classified.includes(row.item) ? "Shared" : "Private"}`}
                  />
                ))}
                <Actions>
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
                </Actions>
              </fieldset>
            )}
            <label className="ui-field">
              Task for Claude
              <textarea className="ui-input" maxLength={4000} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
            </label>
            {observations && (
              <Checkbox
                checked={observe}
                onChange={(e) => setObserve(e.target.checked)}
                label="Allow unverified observations for this task"
                help="Claude can cite exact spans of shared records. Observations stay unverified and change no record."
              />
            )}
            <Actions>
              <Button type="button" disabled={state.billingBlocked || pending || !!active || !prompt.trim() || !epoch} onClick={run}>
                Authorize and run this task
              </Button>
            </Actions>
            {answer && <p aria-label="Claude task result">{answer}</p>}
          </>
        ))}
      {error && <Notice tone="danger">{error}</Notice>}
    </section>
  );
}
