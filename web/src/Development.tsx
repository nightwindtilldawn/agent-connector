// Development coordination for one project (docs/development-coordination.md): three lines in Team's overview and in Project
// details, and a dialog with what they come from. The engine finds and decides everything. This shows it, with the
// commits each finding is about, and asks for the few things that are the owner's.
import { type ReactNode, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { DevelopmentSettings, DevelopmentView, FailureView, IntegrationView, OverlapView, ResolutionView } from "../../src/development/types.ts";
import { api, timeAgo } from "./api.ts";
import { Deployments } from "./Deployments.tsx";
import {
  afterSave,
  branchSays,
  causeSays,
  CLASS,
  conflicts,
  correction,
  DEVELOPMENT_SETTING,
  excusedFailures,
  freshId,
  inputSays,
  integrationState,
  lasted,
  live,
  meeting,
  type NameOf,
  openFailures,
  overviewLines,
  pathReason,
  proposed,
  quietSays,
  refOf,
  running,
  type SettingsDraft,
  settingsProblem,
  short,
  silentSays,
  unheardSays,
  wholeChecks,
  whose,
  worksOn,
} from "./development-view.ts";
import { refused } from "./organization.ts";
import {
  Actions,
  Badge,
  Button,
  Card,
  CardHelp,
  CardSection,
  Checkbox,
  Confirm,
  Dialog,
  Disclosure,
  EmptyState,
  Notice,
  NumberField,
  Segmented,
  Select,
  StatusItem,
  StatusList,
  TextField,
} from "./ui/index.ts";
import { watchQuery } from "./watchQuery.ts";
import "./development.css";

type Shown = DevelopmentView & { canChange: boolean };
export interface Acting {
  busy: string | null;
  /** What came of the last thing done, by what it was. */
  said: { key: string; ok: boolean; text: string } | null;
  act: (key: string, run: () => Promise<unknown>, done?: string) => Promise<boolean>;
}

/** One change at a time. What is shown is read again whatever the answer. */
export function useActing(changes: EventTarget): Acting {
  const [busy, setBusy] = useState<string | null>(null);
  const [said, say] = useState<Acting["said"]>(null);
  const now = useRef(false);
  const act: Acting["act"] = async (key, run, done = "") => {
    if (now.current) return false;
    now.current = true;
    setBusy(key);
    say(null);
    try {
      await run();
      say(done ? { key, ok: true, text: done } : null);
      return true;
    } catch (error) {
      say({
        key,
        ok: false,
        text: refused(error) ? error.message : "The engine didn’t answer, so this may or may not have been done. Look again before you repeat it.",
      });
      return false;
    } finally {
      now.current = false;
      setBusy(null);
      changes.dispatchEvent(new Event("change"));
    }
  };
  return { busy, said, act };
}
export function Outcome({ of, said }: { of: string; said: Acting["said"] }) {
  return said?.key === of ? <Notice tone={said.ok ? "success" : "danger"}>{said.text}</Notice> : null;
}

/** `missing`: the running engine is from before this, and nothing is drawn. */
function useDevelopment(project: string, changes: EventTarget): { view: Shown | null; problem: "missing" | "unread" | null } {
  const [state, show] = useState<{ project: string; view: Shown | null; problem: "missing" | "unread" | null }>({ project, view: null, problem: null });
  useEffect(
    () =>
      watchQuery(
        changes,
        (signal) => api.development(project, signal),
        (view) => show({ project, view, problem: null }),
        (error) =>
          show((was) => ({
            project,
            view: was.project === project ? was.view : null,
            problem: (error as { status?: number }).status === 404 ? "missing" : "unread",
          })),
      ),
    [project, changes],
  );
  return state.project === project ? state : { view: null, problem: null };
}

interface Place {
  inInspector?: boolean;
  project: string;
  name: string;
  changes: EventTarget;
  nameOf: NameOf;
  openSession?: (session: string) => void;
}

/** The three lines, and the way to the rest. */
export function Development(props: Place & { heading?: "h2" | "h3" }) {
  return <ProjectDevelopment key={props.project} {...props} />;
}

function ProjectDevelopment({ heading: Heading = "h2", ...place }: Place & { heading?: "h2" | "h3" }) {
  const editor = useState<SettingsDraft | null>(null);
  const acting = useActing(place.changes);
  const { view, problem } = useDevelopment(place.project, place.changes);
  const [open, setOpen] = useState(false);
  if (problem === "missing" || (!view && !problem)) return null;
  const waiting = view ? proposed(view).length : 0;
  const panel = (
    <Dialog open={open} wide title={`Development · ${place.name}`} onClose={() => setOpen(false)}>
      {view && (
        <DevelopmentPanel
          editor={editor}
          acting={acting}
          view={view}
          stale={problem === "unread"}
          {...place}
          openSession={leaving(place.openSession, () => setOpen(false))}
        />
      )}
    </Dialog>
  );
  return (
    <section className="dev-overview" aria-label="Development">
      <Heading>Development</Heading>
      {!view ? (
        <p className="ui-group-help">The project’s branches couldn’t be read. It is tried again at the next change.</p>
      ) : view.settings.mode === "off" ? (
        <p className="ui-group-help">Off. It shows where branches conflict, which checks fail, and tries finished branches together.</p>
      ) : (
        <StatusList wrap>
          {overviewLines(view).map((l) => (
            <StatusItem key={l.id} tone={l.tone} label={l.label} value={l.value} />
          ))}
          {waiting > 0 && <StatusItem tone="warning" label="Needs you" value={waiting === 1 ? "1 resolution" : `${waiting} resolutions`} />}
          {view.silent.length > 0 && (
            <StatusItem
              tone="warning"
              label="No check result"
              value={view.silent.length === 1 ? "1 finished branch" : `${view.silent.length} finished branches`}
            />
          )}
          {view.unheard.length > 0 && <StatusItem tone="warning" label="News" value={`${view.unheard.length} may not have arrived`} />}
        </StatusList>
      )}
      <Actions>
        <Button size="sm" onClick={() => setOpen(true)}>
          {view?.settings.mode === "off" ? "Set up development…" : "Open development…"}
        </Button>
      </Actions>
      {/* The inspector keeps its nested dialog and focus when docking or becoming a drawer. */}
      {place.inInspector ? panel : createPortal(panel, document.body)}
    </section>
  );
}
const leaving = (open: Place["openSession"], close: () => void) =>
  open &&
  ((session: string) => {
    close();
    open(session);
  });

type Tab = "branches" | "integration" | "deployments" | "settings";
interface Part extends Place, Acting {
  view: Shown;
}

type Editor = [SettingsDraft | null, React.Dispatch<React.SetStateAction<SettingsDraft | null>>];

function DevelopmentPanel({ view, stale, editor, acting, ...place }: Place & { view: Shown; stale: boolean; editor: Editor; acting: Acting }) {
  const off = view.settings.mode === "off";
  const [tab, setTab] = useState<Tab>(off ? "settings" : proposed(view).length ? "integration" : "branches");
  // This installation's own project shows its deployments, whatever is set here.
  const [installed, setInstalled] = useState(false);
  useEffect(
    () =>
      watchQuery(
        place.changes,
        (signal) => api.deployments(signal),
        (d) => setInstalled(d.project === place.project),
        () => {},
      ),
    [place.project, place.changes],
  );
  const part = { view, ...place, ...acting };
  const tabs: Array<readonly [Tab, string]> = [
    ["branches", "Branches"],
    ["integration", "Integration"],
    ...(installed ? [["deployments", "Deployments"] as const] : []),
    ["settings", "Settings"],
  ];
  return (
    <div className="ui-stack dev-panel">
      <Segmented label="What to show" value={tab} options={tabs} onChange={setTab} />
      {stale && <Notice tone="danger">This couldn’t be read again, so it may be out of date.</Notice>}
      {view.trouble && !off && (
        <Notice tone="warning" title="The last look didn’t finish">
          {view.trouble}
        </Notice>
      )}
      {view.unheard.length > 0 && (
        <Notice
          tone="warning"
          title="News that may not have arrived"
          actions={[...new Set(view.unheard.map((u) => u.session))].map((s) => (
            <Session key={s} session={s} nameOf={place.nameOf} openSession={place.openSession} />
          ))}
        >
          {view.unheard.map((u) => `${unheardSays(u)}, sent to ${place.nameOf(u.session)} ${timeAgo(u.at)}.`).join(" ")} It isn’t sent again, and nobody who
          leads there is known to have it.
        </Notice>
      )}
      {tab === "branches" && (off ? <SwitchedOff to={() => setTab("settings")} /> : <Branches {...part} />)}
      {tab === "integration" && (off ? <SwitchedOff to={() => setTab("settings")} /> : <Integrations {...part} />)}
      {tab === "deployments" && <Deployments changes={place.changes} nameOf={place.nameOf} {...acting} />}
      {tab === "settings" && <SettingsForm {...part} editor={editor} />}
    </div>
  );
}
const SwitchedOff = ({ to }: { to: () => void }) => (
  <EmptyState
    action={
      <Button variant="primary" onClick={to}>
        Set up…
      </Button>
    }
  >
    Development coordination is off for this project.
  </EmptyState>
);

/** A session's name, which opens it. */
function Session({ session, nameOf, openSession }: { session: string } & Pick<Place, "nameOf" | "openSession">) {
  return openSession ? (
    <Button size="sm" variant="quiet" subject={session} onClick={() => openSession(session)}>
      {nameOf(session)}
    </Button>
  ) : (
    <>{nameOf(session)}</>
  );
}
const Paths = ({ paths, count }: { paths: OverlapView["paths"]; count: number }) => (
  <ul className="dev-paths">
    {paths.map((p) => (
      <li key={p.path}>
        <code>{p.path}</code> <span>{pathReason(p.kind)}</span>
      </li>
    ))}
    {count > paths.length && <li>and {count - paths.length} more</li>}
  </ul>
);

function Branches({ view, nameOf, openSession }: Part) {
  const meets = conflicts(view);
  const mild = view.overlaps.filter((o) => o.kind === "overlap");
  const failures = openFailures(view);
  const [excused, quiet, branches] = [excusedFailures(view), quietSays(view), live(view)];
  return (
    <>
      <p className="ui-group-help">
        {view.target ? `Compared on ${view.target.ref} at ${short(view.target.commit)}` : "The target isn’t known yet"}
        {view.lookedAt !== null && `, ${timeAgo(view.lookedAt)}`}. No checkout is changed.
        {view.leftOut > 0 &&
          ` ${view.leftOut === 1 ? "1 older branch that is nobody’s isn’t" : `${view.leftOut} older branches that are nobody’s aren’t`} compared.`}
      </p>
      {quiet && <Notice tone={quiet.tone === "success" ? "success" : "neutral"}>{quiet.value}</Notice>}
      {view.silent.length > 0 && (
        <Notice tone="warning" title="Finished work without a check result">
          {view.silent.map((s) => silentSays(s, timeAgo(s.since))).join(" ")} This goes away when a result comes.
        </Notice>
      )}
      {meets.map((o) => {
        const { title, says, advice } = meeting(view, o);
        const sessions = [o.one, o.other].flatMap((id) => worksOn(view.branches.find((b) => b.id === id)) ?? []);
        return (
          <Card key={o.id} title={title} status={<Badge tone="warning">Conflict</Badge>}>
            <CardHelp>{says}</CardHelp>
            <Paths paths={o.paths} count={o.count} />
            <p className="dev-advice">{advice}</p>
            {sessions.length > 0 && (
              <Actions>
                {[...new Set(sessions)].map((s) => (
                  <Session key={s} session={s} nameOf={nameOf} openSession={openSession} />
                ))}
              </Actions>
            )}
            <Disclosure summary="Evidence">
              <p className="ui-group-help">
                Git’s own merge of <code>{short(o.commits[0])}</code> and <code>{short(o.commits[1])}</code>
                {o.other !== null && ", each as it would be on the target"}. First seen {timeAgo(o.openedAt)}.
              </p>
            </Disclosure>
          </Card>
        );
      })}
      {failures.map((f) => (
        <Failure key={f.id} f={f} view={view} nameOf={nameOf} openSession={openSession} />
      ))}
      {excused.length > 0 && (
        <Disclosure summary="Failed, but not because of a branch" meta={String(excused.length)}>
          <StatusList wrap>
            {excused.map((f) => (
              <StatusItem
                key={f.id}
                tone={CLASS[f.class].tone}
                label={f.check}
                value={CLASS[f.class].label}
                note={`${refOf(view, f.branch)} at ${short(f.commit)}. ${f.why}`}
              />
            ))}
          </StatusList>
        </Disclosure>
      )}
      <section aria-label="Branches">
        <h3>Branches ({branches.length})</h3>
        {branches.length === 0 ? (
          <EmptyState>No branch has work that the target doesn’t have.</EmptyState>
        ) : (
          <StatusList wrap>
            {branches.map((b) => {
              const { value, tone, from } = branchSays(b);
              return (
                <StatusItem
                  key={b.id}
                  tone={tone}
                  label={b.ref}
                  value={value}
                  note={[
                    whose(b, nameOf),
                    from ?? `${b.files} ${b.files === 1 ? "file" : "files"} at ${short(b.commit)}`,
                    b.uncommitted && `${b.uncommitted.paths} not committed${b.uncommitted.compared ? "" : ", not compared"}`,
                    b.needs.length > 0 && `builds on ${b.needs.join(", ")}`,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                />
              );
            })}
          </StatusList>
        )}
      </section>
      {mild.length > 0 && (
        <Disclosure summary="Same files, merged by Git" meta={String(mild.length)}>
          <StatusList wrap>
            {mild.map((o) => {
              const { title, says } = meeting(view, o);
              return <StatusItem key={o.id} tone="off" label={title} value="" note={says} />;
            })}
          </StatusList>
        </Disclosure>
      )}
    </>
  );
}

function Failure({ f, view, nameOf, openSession }: { f: FailureView; view: Shown } & Pick<Place, "nameOf" | "openSession">) {
  const branch = view.branches.find((b) => b.id === f.branch);
  const session = worksOn(branch);
  return (
    <Card
      title={f.check}
      status={
        <Badge tone={f.state === "escalated" ? "warning" : CLASS[f.class].tone}>{f.state === "escalated" ? "Needs a decision" : CLASS[f.class].label}</Badge>
      }
    >
      <CardHelp>
        Failed on {branch?.ref ?? "a branch"} at <code>{short(f.commit)}</code>
        {f.step && `, in “${f.step}”`}. {f.why}
      </CardHelp>
      {f.evidence.length > 0 && (
        <ul className="dev-paths" aria-label="What the run named">
          {f.evidence.slice(0, 5).map((e) => (
            <li key={e}>
              <code>{e}</code>
            </li>
          ))}
          {f.evidence.length > 5 && <li>and {f.evidence.length - 5} more</li>}
        </ul>
      )}
      {correction(f, view.settings.corrections) && <p className="dev-advice">{correction(f, view.settings.corrections)}</p>}
      <Actions>
        {session && <Session session={session} nameOf={nameOf} openSession={openSession} />}
        {f.url && /^https:\/\//.test(f.url) && (
          <a className="dev-link" href={f.url} target="_blank" rel="noreferrer">
            Open the run
          </a>
        )}
      </Actions>
    </Card>
  );
}

function Integrations({ view, project, nameOf, busy, said, act }: Part) {
  const [last, ...earlier] = view.integrations;
  const ready = view.branches.filter((b) => b.state === "complete");
  const now = running(last);
  return (
    <>
      <p className="ui-group-help">
        Finished branches are combined with {view.target?.ref ?? "the target"} in a checkout of their own, and your checks run on the result. Nothing is pushed
        or merged into your branches.
      </p>
      {proposed(view).map((r) => (
        <Resolution key={r.id} r={r} canChange={view.canChange} nameOf={nameOf} busy={busy} said={said} act={act} />
      ))}
      <Outcome of="integrate" said={said} />
      <Actions>
        {now ? (
          <Button busy={busy === "integrate"} subject={last!.id} onClick={() => void act("integrate", () => api.integrate(project, "stop"), "Stopped.")}>
            Stop
          </Button>
        ) : (
          <Button
            variant={last && !last.stale ? "secondary" : "primary"}
            busy={busy === "integrate"}
            disabled={!ready.length}
            subject={ready.map((b) => b.commit).join()}
            onClick={() => void act("integrate", () => api.integrate(project, "start"))}
          >
            {ready.length === 1 ? "Try the finished branch on the target" : `Combine ${ready.length} finished branches`}
          </Button>
        )}
      </Actions>
      {!ready.length && !now && <p className="ui-group-help">No branch is reported complete yet. A session reports its own with the development tool.</p>}
      {!view.settings.checks.length && <Notice tone="info">No checks are set, so only the merging is tried. You can add them in Settings.</Notice>}
      {last ? <Integration i={last} nameOf={nameOf} /> : <EmptyState>Nothing has been combined yet.</EmptyState>}
      {earlier.length > 0 && (
        <Disclosure summary="Earlier" meta={String(earlier.length)}>
          <div className="ui-stack">
            {earlier.map((i) => (
              <Integration key={i.id} i={i} nameOf={nameOf} />
            ))}
          </div>
        </Disclosure>
      )}
    </>
  );
}

function Integration({ i, nameOf }: { i: IntegrationView; nameOf: NameOf }) {
  const state = integrationState(i);
  const names = new Map(i.results.map((r) => [r.check, r.label]));
  const whole = wholeChecks(i);
  return (
    <Card
      title={`${i.inputs.length === 1 ? "1 branch" : `${i.inputs.length} branches`} on ${i.target.ref}`}
      status={<Badge tone={state.tone}>{state.label}</Badge>}
    >
      <CardHelp>
        Started {timeAgo(i.at)} by {i.by ? nameOf(i.by) : "you"}
        {i.endedAt !== null && `, took ${lasted(i.endedAt - i.at)}`}.
      </CardHelp>
      {i.stale && <Notice tone="neutral" live={false}>{`${i.stale} Combine them again for a result that counts.`}</Notice>}
      <CardSection>
        <StatusList wrap>
          {i.inputs.map((x) => {
            const { label, tone } = inputSays(x, running(i));
            return <StatusItem key={x.ref} tone={tone} label={x.ref} value={label} note={`${short(x.commit)} · ${x.why}`} />;
          })}
        </StatusList>
      </CardSection>
      {i.failures.map((f) => (
        <Notice key={f.check} tone={f.cause === "flaky" ? "neutral" : "danger"} live={false} title={names.get(f.check) ?? f.check}>
          {causeSays(f, i.target.ref)}
        </Notice>
      ))}
      {whole.length > 0 && (
        <CardSection>
          <StatusList wrap>
            {whole.map((r) => (
              <StatusItem key={r.check} tone={r.tone} label={r.label} value={r.says} />
            ))}
          </StatusList>
          {whole.map(
            (r) =>
              r.tail && (
                <Disclosure key={r.check} summary={`The end of ${r.label}’s output`}>
                  <pre className="dev-output">{r.tail}</pre>
                </Disclosure>
              ),
          )}
        </CardSection>
      )}
      {i.commit && (
        <Disclosure summary="Commit and tree">
          <p className="ui-group-help">
            Commit <code>{i.commit}</code>, tree <code>{i.tree}</code>, on {i.target.ref} at <code>{short(i.target.commit)}</code>. They are in the engine’s own
            store, not in your repository.
          </p>
        </Disclosure>
      )}
    </Card>
  );
}

function Resolution({ r, canChange, nameOf, busy, said, act }: { r: ResolutionView; canChange: boolean; nameOf: NameOf } & Acting) {
  const key = `resolution:${r.id}`;
  const beyond = r.files.filter((f) => !f.asked);
  return (
    <Card title={`Resolution for ${r.parts.map((p) => p.ref).join(" and ")}`} status={<Badge tone="warning">Your decision</Badge>}>
      <CardHelp>
        {nameOf(r.by)} proposes commit <code>{short(r.commit)}</code> to settle this conflict. If you approve, the next integration uses it for exactly these
        commits. Nothing is merged into the target.
      </CardHelp>
      <ul className="dev-paths">
        {r.files.map((f) => (
          <li key={f.path}>
            <code>{f.path}</code> <span>{f.asked ? "was in conflict" : "wasn’t in conflict"}</span>
          </li>
        ))}
      </ul>
      {beyond.length > 0 && (
        <Notice tone="warning" live={false}>
          It also changes {beyond.length === 1 ? "a file" : `${beyond.length} files`} that Git could merge by itself. Look at that first.
        </Notice>
      )}
      <Outcome of={key} said={said} />
      <Actions>
        {canChange && (
          <Button variant="primary" busy={busy === key} subject={r.commit} onClick={() => void act(key, () => api.decideResolution(r.id, true, r.commit))}>
            Approve
          </Button>
        )}
        <Button busy={busy === key} subject={`${r.commit}:no`} onClick={() => void act(key, () => api.decideResolution(r.id, false, r.commit))}>
          Decline
        </Button>
      </Actions>
      {!canChange && <p className="ui-group-help">Approve it in the Agent Connector desktop app.</p>}
    </Card>
  );
}

function SettingsForm({ view, project, busy, said, act, editor }: Part & { editor: Editor }) {
  const { project: _, revision, ...saved } = view.settings;
  const [draft, change] = editor;
  const s = draft?.now ?? saved;
  const set = (part: Partial<DevelopmentSettings>) => change({ from: draft?.from ?? revision, now: { ...s, ...part } });
  // What was just saved may not be in the view yet: only a later revision is somebody else's.
  const moved = draft !== null && draft.from < revision;
  const problem = settingsProblem(s);
  const off = !view.canChange;
  const check = (at: number, part: Partial<DevelopmentSettings["checks"][number]>): void =>
    set({ checks: s.checks.map((c, n) => (n === at ? { ...c, ...part } : c)) });
  const on = s.mode !== "off";
  let checks: ReactNode = null;
  if (on)
    checks = (
      <fieldset className="ui-fieldset" disabled={off}>
        <legend className="ui-legend">Checks of a combination</legend>
        <div className="ui-stack dev-checks">
          <p className="ui-group-help">Commands that run on the combined branches, with your rights. Agents can’t change them.</p>
          {s.setup ? (
            <div className="ui-form-row">
              <TextField
                label="Prepare the checkout"
                className="dev-command"
                value={s.setup.command}
                placeholder="npm ci"
                onChange={(e) => set({ setup: { ...s.setup!, command: e.target.value } })}
              />
              <NumberField
                label="At most"
                unit="min"
                min={1}
                max={120}
                value={s.setup.minutes}
                onChange={(e) => set({ setup: { ...s.setup!, minutes: Number(e.target.value) } })}
              />
              <Button size="sm" variant="danger-quiet" onClick={() => set({ setup: null })}>
                Remove
              </Button>
            </div>
          ) : null}
          {s.checks.map((c, at) => (
            <div className="ui-form-row" key={c.id}>
              <TextField label="Name" value={c.label} placeholder="Tests" onChange={(e) => check(at, { label: e.target.value })} />
              <TextField
                label="Command"
                className="dev-command"
                value={c.command}
                placeholder="npm test"
                onChange={(e) => check(at, { command: e.target.value })}
              />
              <NumberField label="At most" unit="min" min={1} max={120} value={c.minutes} onChange={(e) => check(at, { minutes: Number(e.target.value) })} />
              <Button
                size="sm"
                variant="danger-quiet"
                aria-label={`Remove ${c.label || "this check"}`}
                onClick={() => set({ checks: s.checks.filter((_, n) => n !== at) })}
              >
                Remove
              </Button>
            </div>
          ))}
          <Actions>
            <Button
              size="sm"
              disabled={s.checks.length >= 10}
              onClick={() => set({ checks: [...s.checks, { id: freshId("check", new Set(s.checks.map((c) => c.id))), label: "", command: "", minutes: 20 }] })}
            >
              Add a check
            </Button>
            {!s.setup && (
              <Button size="sm" onClick={() => set({ setup: { id: "setup", label: "Prepare", command: "", minutes: 10 } })}>
                Add a preparation
              </Button>
            )}
          </Actions>
        </div>
      </fieldset>
    );
  return (
    <form
      className="ui-stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (!draft || problem || off || moved) return;
        // What is written while this is on its way stays, and is the next change.
        const save = async () => {
          const { result } = await api.saveDevelopment(project, s, draft.from);
          change((now) => afterSave(now, s, result.revision));
        };
        void act("settings", save, "Saved.");
      }}
    >
      {off && <Notice tone="info">These can be changed in the Agent Connector desktop app.</Notice>}
      <Select
        label="Development coordination"
        value={s.mode}
        disabled={off}
        help={DEVELOPMENT_SETTING[s.mode].says}
        onChange={(e) => set({ mode: e.target.value as DevelopmentSettings["mode"] })}
      >
        {(Object.keys(DEVELOPMENT_SETTING) as Array<DevelopmentSettings["mode"]>).map((m) => (
          <option key={m} value={m}>
            {DEVELOPMENT_SETTING[m].label}
          </option>
        ))}
      </Select>
      {on && (
        <>
          <TextField
            label="Target branch"
            value={s.target ?? ""}
            disabled={off}
            placeholder={view.target?.ref ?? "origin/main"}
            help="What every branch is compared with. Empty: origin/main, main or master, whichever is there."
            onChange={(e) => set({ target: e.target.value.trim() || null })}
          />
          <Checkbox
            label="Follow GitHub Actions"
            help="Read through your own GitHub CLI, about once a minute. No model is used."
            checked={s.github}
            disabled={off}
            onChange={(e) => set({ github: e.target.checked })}
          />
          {s.mode === "coordinate" && (
            <Checkbox
              label="Wake sessions for this"
              help="A conflict or a failed check may start a turn of the session it is for, within your messaging limits. Off: it waits until the session looks."
              checked={s.wake}
              disabled={off}
              onChange={(e) => set({ wake: e.target.checked })}
            />
          )}
          <div className="ui-form-grid">
            <NumberField
              label="Corrections before it is yours"
              min={1}
              max={10}
              disabled={off}
              value={s.corrections}
              onChange={(e) => set({ corrections: Number(e.target.value) })}
            />
            {s.github && (
              <NumberField
                label="Run a failed run again"
                unit="times"
                min={0}
                max={2}
                disabled={off}
                help="It uses GitHub minutes."
                value={s.reruns}
                onChange={(e) => set({ reruns: Number(e.target.value) })}
              />
            )}
          </div>
          {checks}
        </>
      )}
      {moved && <Notice tone="warning">These settings were changed elsewhere since you began. Discard your changes to see them.</Notice>}
      {draft && problem && <Notice tone="warning">{problem}</Notice>}
      <Outcome of="settings" said={said} />
      {draft && (
        <Actions align="end">
          <Button onClick={() => change(null)}>Discard</Button>
          <Button type="submit" variant="primary" busy={busy === "settings"} disabled={!!problem || moved || off}>
            Save
          </Button>
        </Actions>
      )}
      {view.settings.mode !== "off" && !draft && !off && (
        <Actions>
          <Confirm
            label="Turn off"
            question="Branches aren’t looked at any more, and agents are told nothing. What was found stays on record."
            subject={String(revision)}
            onConfirm={() => act("settings", () => api.saveDevelopment(project, { ...saved, mode: "off" }, revision), "Turned off.")}
          />
        </Actions>
      )}
    </form>
  );
}
