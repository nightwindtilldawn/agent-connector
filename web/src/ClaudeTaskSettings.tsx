import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import type { ClaudeTaskView, KnowledgeRevision } from "../../src/api-types.ts";
import { api } from "./api.ts";
import { watchQuery } from "./watchQuery.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { Actions, RefreshButton, Button, Checkbox, Notice, SettingsGroup, TextArea } from "./ui/index.ts";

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
  const trusted = profile === launchProfile;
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
    <SettingsGroup
      id="claude-task"
      className="claude-task"
      title="Claude memory task"
      about={`One fresh Claude session can search and read the selected collection for up to ${state.taskMs / 1000} seconds. Revocation stops subsequent reads. Same-account processes can access local data.`}
    >
      <div className="ui-row">
        <AgentLogo agent="claude" size={21} />
        <div className="ui-row-text">
          <span className="ui-row-label">{trusted ? "Claude trusted" : "Claude not trusted"}</span>
          <span className="ui-row-help">
            {state.billingBlocked
              ? "Claude tasks are disabled because the current connection cannot verify billing before starting. See Usage → Spending controls."
              : "The task prompt and retrieved records can reach Anthropic."}
          </span>
        </div>
        <Actions align="end">
          {active && (
            <Button type="button" onClick={() => change({ action: "stop", unit: active.unit })}>
              Stop active task
            </Button>
          )}
          {trusted ? (
            <Button type="button" variant="danger-quiet" onClick={() => change({ action: "withdraw-trust" })}>
              Withdraw Claude trust
            </Button>
          ) : (
            <Button type="button" disabled={pending} onClick={() => change({ action: "trust" })}>
              Trust this Claude configuration
            </Button>
          )}
        </Actions>
      </div>
      {trusted &&
        enrollment &&
        (!collection ? (
          <div className="ui-row">
            <div className="ui-row-text">
              <span className="ui-row-label">Task evidence</span>
              <span className="ui-row-help">The records a task may read.</span>
            </div>
            <Button type="button" disabled={pending} onClick={() => change({ action: "collection", name: "Task evidence", includeNew: true })}>
              Create Task evidence collection
            </Button>
          </div>
        ) : (
          <>
            <div className="ui-row ui-row--stack">
              <span className="ui-row-label">{collection.name}</span>
              <span className="ui-row-help">Claude tasks read only records shared here. New ones use the audience chosen at submission.</span>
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
                      label={`${row.body.slice(0, 75)} · ${collection.classified.includes(row.item) ? "Shared with Claude" : "Not shared with Claude"}`}
                    />
                  ))}
                  <Actions>
                    <Button type="button" disabled={!selected.length || pending} onClick={() => change({ action: "classify", items: selected, share: true })}>
                      Share selected
                    </Button>
                    <Button type="button" disabled={!selected.length || pending} onClick={() => change({ action: "classify", items: selected, share: false })}>
                      Stop sharing selected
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
            </div>
            <div className="ui-row ui-row--stack">
              <TextArea
                label="Task for Claude"
                placeholder="What should Claude find in these records?"
                maxLength={4000}
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
              />
              {observations && (
                <Checkbox
                  checked={observe}
                  onChange={(e) => setObserve(e.target.checked)}
                  label="Allow unverified observations for this task"
                  help="Claude can cite exact spans of shared records. Observations stay unverified and change no record."
                />
              )}
              <Actions align="end">
                <Button type="button" variant="primary" disabled={state.billingBlocked || pending || !!active || !prompt.trim() || !epoch} onClick={run}>
                  Authorize and run this task
                </Button>
              </Actions>
              {answer && <p aria-label="Claude task result">{answer}</p>}
            </div>
          </>
        ))}
      {error && (
        <div className="ui-row ui-row--stack">
          <Notice tone="danger">{error}</Notice>
        </div>
      )}
    </SettingsGroup>
  );
}
