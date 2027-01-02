import { useState, useRef, useEffect } from "react";
import { api } from "./api.ts";
import { Actions, Button, CardHelp, CardSection, Checkbox, Disclosure, Notice, NumberField, Select } from "./ui/index.ts";

type Props = { run: string; disabled?: boolean; onChange?: () => void };
type State = Awaited<ReturnType<typeof api.teamWorkers>>;
type Owner = Parameters<typeof api.teamWorkers>[0];
type Task = State["tasks"][number];
type Choice = Extract<Owner, { action: "grant" }>["choices"][number];
type Preview = Awaited<ReturnType<typeof api.nativeOptions>>;
type Options = Awaited<ReturnType<typeof api.nativeModels>>;
type Review = Awaited<ReturnType<typeof api.reviewNative>>;

/** Mount one draft per run. No client probes are made by opening a Team room. */
export function TeamWorkers(props: Props) {
  return <Panel key={props.run} {...props} />;
}

function Panel({ run, disabled, onChange }: Props) {
  const [view, setView] = useState<State>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState("");
  const [resolve, setResolve] = useState("");
  async function send(command: Owner) {
    if (busy || command.run !== run) return;
    setBusy(true);
    setError("");
    try {
      const next = await api.teamWorkers(command);
      if (next.run !== run) return;
      setView(next);
      setResolve("");
      if (command.action !== "view") onChange?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const refresh = () => send({ action: "view", run });
  const task = view?.tasks.find((t) => t.task === selected);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const details = box.current?.querySelector("details");
    if (!details) return;
    const toggled = () => {
      if (details.open && !view && !busy) void refresh();
    };
    details.addEventListener("toggle", toggled);
    return () => details.removeEventListener("toggle", toggled);
  });
  return (
    <div ref={box} style={{ overflowWrap: "anywhere" }}>
      <Disclosure section summary="Worker delegation" meta={view?.grants.length ? `${view.grants.length} active` : "Desktop owner"}>
        <CardHelp>Off until you authorize a task. Requests alone do not create sessions or assign work.</CardHelp>
        <Actions>
          <Button busy={busy} size="sm" onClick={refresh}>
            Refresh workers
          </Button>
        </Actions>
        {error && <Notice tone="danger">{error}</Notice>}
        {view && (
          <>
            {view.requests.map((row) => (
              <CardSection key={row.id}>
                <strong>
                  {row.task} · {row.action} · {row.state}
                </strong>
                <CardHelp>
                  {row.caller}
                  {row.session && ` → ${row.session}`}
                  {row.reason && ` · Leader’s note “${row.reason}”`}
                </CardHelp>
                {row.state === "requested" && (
                  <Actions>
                    <Button disabled={busy} subject={row.id} onClick={() => send({ action: "resolve", id: row.id, run })}>
                      Dismiss request
                    </Button>
                  </Actions>
                )}
                {row.action === "create" && ["quarantined", "waiting", "assigned"].includes(row.state) && (
                  <>
                    {row.state === "quarantined" && (
                      <Notice tone="warning">Launch uncertain or permission ended. Verify the native client before releasing capacity.</Notice>
                    )}
                    <Checkbox
                      label="I checked the native session and confirmed this duty can end."
                      checked={resolve === row.id}
                      onChange={(e) => setResolve(e.target.checked ? row.id : "")}
                      consent
                    />
                    <Actions>
                      <Button disabled={busy || resolve !== row.id} subject={row.id} onClick={() => send({ action: "resolve", id: row.id, run })}>
                        Release worker duty
                      </Button>
                    </Actions>
                  </>
                )}
              </CardSection>
            ))}
            {view.grants.map((g) => (
              <CardSection key={g.id}>
                <strong>
                  {view.tasks.find((t) => t.task === g.task)?.title ?? g.task} · Until {new Date(g.expires).toLocaleTimeString()}
                </strong>
                <CardHelp>
                  Up to {g.simultaneous} temporary workers at once and {g.total} total in the run. Current offers and claims follow their own rules.
                </CardHelp>
                <CardHelp>
                  {g.continues ? "Goes on with whoever this run’s own policy makes its leader." : "Ends if another session takes over as the run’s leader."}
                </CardHelp>
                <Actions>
                  <Button disabled={busy} subject={g.id} onClick={() => send({ action: "revoke", grant: g.id, run })}>
                    Revoke delegation
                  </Button>
                </Actions>
              </CardSection>
            ))}
            {view.tasks.length ? (
              <Select label="Approved task" value={task?.task ?? ""} onChange={(e) => setSelected(e.target.value)} disabled={busy}>
                <option value="">Choose a task</option>
                {view.tasks.map((t) => (
                  <option key={t.task} value={t.task}>
                    {t.title} · revision {t.revision}
                  </option>
                ))}
              </Select>
            ) : (
              <CardHelp>Start or resume a workstream with an approved plan and a scoped leader to delegate.</CardHelp>
            )}
            {task && !view.grants.some((g) => g.task === task.task) && (
              <Grant key={JSON.stringify([task.binding, task.agent])} view={view} task={task} disabled={busy || !!disabled} send={send} />
            )}
          </>
        )}
      </Disclosure>
    </div>
  );
}

function Grant({ view, task, disabled, send }: { view: State; task: Task; disabled: boolean; send: (command: Owner) => Promise<void> }) {
  const [reuse, setReuse] = useState<string[]>([]);
  const [choices, setChoices] = useState<Choice[]>([]);
  const [minutes, duration] = useState("15");
  const [simultaneous, cap] = useState("1");
  const [total, limit] = useState("1");
  const [replacement, allowReplacement] = useState<string | null>(null);
  const [continues, goOn] = useState(false);
  const approved = reuse.filter((s) => task.candidates.some((c) => c.session === s));
  const command: Owner = {
    action: "grant",
    run: task.run,
    task: task.task,
    revision: task.revision,
    designation: task.designation,
    binding: task.binding,
    reuse: approved,
    choices,
    minutes: Number(minutes),
    simultaneous: Number(simultaneous),
    total: Number(total),
    replace: replacement,
    ...(continues && { continues: true as const }),
  };
  return (
    <CardSection>
      <strong>
        Authorize {task.leaderSession} for {task.title}
      </strong>
      <CardHelp>Use designated offers in project settings. Contact checks and ordinary claim approvals still apply.</CardHelp>
      {task.agent && (
        <Checkbox
          label={`Allow replacing ${task.agent} only when unavailable and unclaimed`}
          checked={replacement === task.agent}
          onChange={(e) => allowReplacement(e.target.checked ? task.agent : null)}
          consent
        />
      )}
      {task.candidates.map((c) => (
        <Checkbox
          key={c.session}
          label={`Offer to ${c.title || c.session}`}
          help={c.title ? c.session : undefined}
          checked={reuse.includes(c.session)}
          onChange={(e) => setReuse(e.target.checked ? [...reuse, c.session] : reuse.filter((s) => s !== c.session))}
        />
      ))}
      {choices.map((c) => (
        <Actions key={c.token}>
          <span>
            {c.id} · {c.model}
          </span>
          <Button size="sm" subject={c.token} onClick={() => setChoices(choices.filter((x) => x !== c))}>
            Remove
          </Button>
        </Actions>
      ))}
      {view.adapters.length > 0 && choices.length < 6 ? (
        <Adapter key={choices.length} view={view} add={(choice) => setChoices([...choices, choice])} />
      ) : (
        !view.adapters.length && <CardHelp>No supported blank-session launcher. Create a worker yourself or authorize an existing session.</CardHelp>
      )}
      {choices.length > 0 && (
        <>
          <Notice tone="warning">
            The leader can start blank native conversations. Project Trusted memory rules may apply independently. Retirement releases worker duties only. You
            keep control of the conversations.
          </Notice>
          <NumberField label="Temporary workers at once in this run" min={1} max={4} value={simultaneous} onChange={(e) => cap(e.target.value)} />
          <NumberField label="Total starts in this run, including earlier starts" min={1} max={12} value={total} onChange={(e) => limit(e.target.value)} />
        </>
      )}
      <NumberField
        label="Delegation duration"
        help="More than 60 minutes is given only while the run's “Without asking” allowance stands, and ends with it."
        min={1}
        max={24 * 60}
        unit="minutes"
        value={minutes}
        onChange={(e) => duration(e.target.value)}
      />
      <Checkbox
        label="Whoever this run’s own policy makes its leader may go on with this delegation"
        help="Only a session that takes over under the run’s “Without asking” allowance, with the same limits and end. Without this, and for a leader you or a coordinator name, the delegation ends with the leader it is given to."
        checked={continues}
        onChange={(e) => goOn(e.target.checked)}
        consent
      />
      <Actions>
        <Button
          wrap
          subject={JSON.stringify(command)}
          variant="primary"
          disabled={disabled || task.agent !== replacement || (!approved.length && !choices.length) || Number(total) < Number(simultaneous)}
          onClick={() => send(command)}
        >
          Authorize this task
        </Button>
      </Actions>
    </CardSection>
  );
}

function Adapter({ view, add }: { view: State; add: (choice: Choice) => void }) {
  const [preview, setPreview] = useState<Preview>();
  const [id, choose] = useState("");
  const [options, setOptions] = useState<Options>();
  const [model, select] = useState("");
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // For a client that can't confirm its model before a first turn: the owner's acceptance of that, for this choice.
  // It is asked with each provider and model anew, never carried from one to the next.
  const [accepted, accept] = useState("");
  async function read(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const adapter = preview?.options.find((o) => o.id === id);
  return (
    <>
      <Actions>
        <Button
          busy={busy}
          onClick={() =>
            read(async () => {
              choose("");
              select("");
              setReview(undefined);
              setOptions(undefined);
              setPreview(await api.nativeOptions(view.project));
            })
          }
        >
          {preview ? "Refresh launch choices" : "Add a native model"}
        </Button>
      </Actions>
      {error && <Notice tone="danger">{error}</Notice>}
      {preview && (
        <Select
          label="Blank-session provider"
          disabled={busy}
          value={id}
          onChange={(e) => {
            const next = e.target.value;
            choose(next);
            select("");
            setReview(undefined);
            setOptions(undefined);
            if (next) void read(async () => setOptions(await api.nativeModels(preview.token, next)));
          }}
        >
          <option value="">Choose a provider</option>
          {preview.options
            .filter((o) => view.adapters.some((p) => p.id === o.id))
            .map((o) => (
              <option key={o.id} value={o.id} disabled={!!o.disabled}>
                {o.name} · {o.disabled ?? view.adapters.find((p) => p.id === o.id)?.startup}
              </option>
            ))}
        </Select>
      )}
      {adapter && preview && (
        <>
          <CardHelp>
            {adapter.note} {adapter.modelNote}
          </CardHelp>
          {options && (
            <Select
              label="Permitted model"
              disabled={busy}
              value={model}
              onChange={(e) => {
                const next = e.target.value;
                select(next);
                setReview(undefined);
                if (next && adapter.review) void read(async () => setReview(await api.reviewNative(preview.token, id, next)));
              }}
            >
              <option value="">Choose a model</option>
              {options.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name} · {m.id}
                </option>
              ))}
            </Select>
          )}
          {review?.rows.map((r) => (
            <Notice key={r.label} title={r.label} tone={r.caution ? "warning" : "info"}>
              {r.value}
            </Notice>
          ))}
          {model && adapter.modelUnverified && (
            <Checkbox
              label="Create this worker without a confirmed model"
              help="This client is started with the model you chose, and nothing shows which model it really runs until its first turn is on record. Without this, no worker of it is created."
              checked={accepted === `${id}\n${model}`}
              disabled={busy}
              onChange={(e) => accept(e.target.checked ? `${id}\n${model}` : "")}
            />
          )}
          {model && (
            <Actions>
              <Button
                subject={model}
                disabled={busy || (!!adapter.review && !review) || (!!adapter.modelUnverified && accepted !== `${id}\n${model}`)}
                onClick={() =>
                  add({
                    token: preview.token,
                    id,
                    model,
                    review: review?.id,
                    ...(adapter.modelUnverified && accepted === `${id}\n${model}` && { unverifiedModel: true as const }),
                  })
                }
              >
                Add reviewed choice
              </Button>
            </Actions>
          )}
        </>
      )}
    </>
  );
}
