// What a team run may do without asking (docs/team-autonomy.md): the owner reads how it stands and what was done
// under it, and allows it for a night, changes it or withdraws it. The engine checks every step itself: this panel
// shows and asks, and decides nothing. Allowing is the desktop app's alone, as the engine says. The project's report
// is beside it (TeamReport.tsx).
import { useEffect, useRef, useState } from "react";
import type { AutonomyBrief } from "../../src/api-types.ts";
import { api } from "./api.ts";
import {
  type AutonomyDraft,
  AUTONOMY_FORM,
  AUTONOMY_UNREAD,
  autonomyActs,
  autonomyAllows,
  autonomyKept,
  autonomyRead,
  autonomyState,
  autonomyStatus,
  autonomyTitle,
  draftOf,
  draftStays,
  handoffLines,
  leaderAdoptions,
  leadershipSays,
  leftOut,
  type NumberTerm,
  policyStands,
  REVIEWER_RULE,
  successionLines,
  writeOf,
} from "./team-autonomy-view.ts";
import { clock } from "./team-view.ts";
import { askAgain } from "./watchQuery.ts";
import { Actions, Badge, Button, CardHelp, CardSection, Checkbox, Disclosure, FieldMessage, Notice, NumberField, Select } from "./ui/index.ts";

type View = Awaited<ReturnType<typeof api.teamAutonomy>>;
type Props = {
  /** `autonomy`: how what it may do stands, as the runs' answer has it, so it can be said before this is opened. */
  run: { id: string; autonomy?: AutonomyBrief | null };
  /** The project's sessions the owner can name, and how each is written. */
  sessions: readonly string[];
  /** Who leads and which sessions are open, as the page has it now: a change of it asks for another read. */
  presences: string;
  nameOf: (session: string) => string;
  disabled?: boolean;
  onChange?: () => void;
};

const ACTS_SHOWN = 12;
/** How often an open section is read again by itself. */
const REREAD = 30_000;

type Reading = Awaited<ReturnType<typeof api.teamLeadership>>;

/**
 * Under a choice of who leads: what the session lacks to lead this now and who could instead, as the engine reads it
 * (docs/team-autonomy.md, "Who can lead"). It says nothing of a session that meets everything, and nothing where the
 * reading can't be had: naming a leader is checked by its own write either way.
 */
export function CanLead({
  of,
  session,
  nameOf,
}: {
  of: { run: string } | { project: string; scope: string | null };
  session: string;
  nameOf: (session: string) => string;
}) {
  const key = JSON.stringify([of, session]);
  const [read, setRead] = useState<{ key: string; view: Reading }>();
  // biome-ignore lint/correctness/useExhaustiveDependencies: the key is what is asked about
  useEffect(() => {
    const stop = new AbortController();
    api.teamLeadership(of, session, stop.signal).then(
      (view) => setRead({ key, view }),
      () => {},
    );
    return () => stop.abort();
  }, [key]);
  const said = read?.key === key ? leadershipSays(read.view, nameOf) : null;
  return said && <FieldMessage tone={said.tone}>{said.text}</FieldMessage>;
}

/** One draft per run. Nothing is read until the owner opens it. */
export function TeamAutonomy(props: Props) {
  return <Panel key={props.run.id} {...props} />;
}

function Panel({ run, sessions, presences, nameOf, disabled, onChange }: Props) {
  const [reading, setReading] = useState(AUTONOMY_UNREAD);
  const { view, unread } = reading;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // What the owner changed in the form, with whether the policy it was opened over stood then.
  const [edited, setDraft] = useState<{ form: AutonomyDraft; over: boolean }>();
  // The latest that was asked. An answer to anything before it is out of date and is dropped.
  const asked = useRef(0);
  const take = (next: View, changed: boolean) => {
    setReading((last) => autonomyRead(last, { view: next, at: Date.now() }));
    // A plain re-read of the same policy is not a discard. Never carry choices over a change of authority.
    if (changed || !draftStays(view, next)) setDraft(undefined);
  };
  const act = async (work: () => Promise<View>, changed = true) => {
    if (busy) return;
    asked.current++;
    setBusy(true);
    setError("");
    try {
      const next = await work();
      if (next.run !== run.id) return;
      take(next, changed);
      if (changed) onChange?.();
    } catch (e) {
      setError((e as Error).message);
      if (!changed) setReading((last) => autonomyRead(last, null));
    } finally {
      setBusy(false);
    }
  };
  const refresh = () => act(() => api.teamAutonomy(run.id), false);
  // Read again by itself: nothing is disabled meanwhile, and one that fails leaves what is shown for the next, marked
  // as not updated until then.
  const again = async () => {
    if (busy) return;
    const mine = ++asked.current;
    const next = await api.teamAutonomy(run.id).catch(() => null);
    if (mine !== asked.current) return;
    if (!next) setReading((last) => autonomyRead(last, null));
    else if (next.run === run.id) take(next, false);
  };
  const latest = useRef(again);
  useEffect(() => {
    latest.current = again;
  });
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const details = box.current?.querySelector("details");
    if (!details) return;
    const toggled = () => {
      setOpen(details.open);
      if (details.open) void (view ? again() : refresh());
    };
    details.addEventListener("toggle", toggled);
    return () => details.removeEventListener("toggle", toggled);
  });
  const policy = view?.policy ?? null;
  const status = view && autonomyStatus(view, clock);
  // Before it is opened, by the run's own numbers, which are read with the page. A run that says null was never allowed anything.
  const brief = run.autonomy;
  const state = autonomyState(view ? view.why : brief === null ? "none" : brief?.why);
  const order = view && successionLines(view, nameOf);
  const kept = autonomyKept(reading, clock);
  // Once it is read, it is read again when the page learns that it stands otherwise: the run was paused, its time
  // passed, a step was taken, another session leads, or a session opened or closed.
  const told = JSON.stringify([brief?.why, brief?.revision, brief?.actsUsed, presences]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only a change of what the page was told asks for another read
  useEffect(() => {
    if (view) void again();
  }, [told]);
  // What a gone leader's handoff says also changes with time alone, of which the page is told nothing.
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => void latest.current(), REREAD);
    return () => clearInterval(timer);
  }, [open]);
  useEffect(() => (unread ? askAgain(() => void latest.current()) : undefined), [unread]);
  // A form changed over a policy that stood is dropped once that policy is withdrawn or its time passes: saving it
  // would put back everything that ended. The form then opens empty, and the engine refuses the earlier one anyway.
  const stands = policyStands(policy, Date.now());
  const draft = edited && edited.over === stands ? edited.form : undefined;
  // For a workstream's run: the role a handoff of it would give, as the engine reads it of the run's leader now.
  const scoped = view?.scoped;
  const form = draft ?? draftOf(policy, Date.now(), scoped);
  const change = (part: Partial<AutonomyDraft>) => setDraft({ form: { ...form, ...part }, over: stands });
  const toggle = (list: "workers" | "standby", session: string, on: boolean) =>
    change({ [list]: on ? [...form[list], session] : form[list].filter((s) => s !== session) });
  const write = writeOf(form, run, policy?.revision ?? 0, stands, scoped);
  /** What is wrong with one number, said at its field too: the notice beside "Allow" may be out of view from there. */
  const wrong = (term: NumberTerm) => (draft && "error" in write && write.field === term ? write.error : undefined);
  const acts = view ? autonomyActs(view.acts) : [];
  // What the run's leader brought into the run, and what it asked for that stays where it is until the owner decides.
  const adoptions = leaderAdoptions(view?.adoptions, nameOf, clock);
  // The leader is gone and nobody leads in its place yet: said where the owner reads what is allowed.
  const waits = view?.handoff && handoffLines(view.handoff, nameOf, clock);
  // Every session the form would send is one the owner can see and take out: one the policy names that the page no
  // longer lists (closed, moved, or leading now) is offered with the rest, by its key where it has no name here.
  const offered = (list: "workers" | "standby") => [...sessions, ...form[list].filter((s) => !sessions.includes(s))];
  return (
    <div ref={box} style={{ overflowWrap: "anywhere" }}>
      <Disclosure section summary="Without asking" meta={autonomyTitle(state, reading)}>
        <CardHelp>
          Off until you allow it. What you allow has an end, and each step taken under it is listed here. The run's turn limit stays yours to set, and nothing
          here spends anything: each provider's own billing settings still decide that.
        </CardHelp>
        <Actions>
          <Button busy={busy} size="sm" onClick={refresh}>
            Refresh
          </Button>
        </Actions>
        {error && <Notice tone="danger">{error}</Notice>}
        {kept && (
          <Notice tone="warning" title="Not updated">
            {kept}
          </Notice>
        )}
        {view && status && (
          <>
            <CardSection>
              <strong>
                <Badge tone={state?.tone ?? "neutral"}>{state?.label}</Badge>
              </strong>
              <CardHelp>{status.text}</CardHelp>
              {policy && view.stands && autonomyAllows(policy, nameOf, scoped).map((line) => <CardHelp key={line}>{line}</CardHelp>)}
              {/* Once they were tried, the notice below says the same of each of them. */}
              {order && view.handoff?.state !== "no-successor" && (
                <>
                  <CardHelp>If the leader is gone, tried in this order:</CardHelp>
                  <ol className="team-reasons">
                    {order.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ol>
                </>
              )}
              {waits && (
                <Notice tone={view.handoff?.state === "grace" ? "info" : "warning"} title={waits.title}>
                  {/* Each session that was passed over on a line of its own, as the page lists reasons elsewhere, and
                      then what the owner can do: run together, nobody could tell where one session ends. */}
                  {waits.lines.length > 1 && (
                    <ul className="team-reasons">
                      {waits.lines.slice(0, -1).map((line) => (
                        <li key={line}>{line}</li>
                      ))}
                    </ul>
                  )}
                  {waits.lines.at(-1)}
                </Notice>
              )}
              {policy && policy.withdrawnAt === null && view.why !== "run-ended" && (
                <Actions>
                  <Button
                    disabled={busy || !!disabled}
                    subject={`withdraw:${policy.revision}`}
                    onClick={() => act(async () => (await api.changeTeamAutonomy({ action: "withdraw", run: run.id, revision: policy.revision })).result)}
                  >
                    Withdraw
                  </Button>
                </Actions>
              )}
            </CardSection>
            {acts.length > 0 && (
              <CardSection>
                <strong>Done without asking</strong>
                {acts.slice(0, ACTS_SHOWN).map((a) => (
                  <CardHelp key={a.seq}>
                    {clock(a.at)} · {a.what} · Agent Connector: {a.reason}
                  </CardHelp>
                ))}
                {acts.length > ACTS_SHOWN && (
                  <CardHelp>{leftOut(acts.length - ACTS_SHOWN, "earlier step", "earlier steps", "in the project's report")}</CardHelp>
                )}
              </CardSection>
            )}
            {adoptions.waiting.length > 0 && (
              <CardSection>
                <Notice tone="warning" live={false} title="Work the leader asked to adopt waits for you">
                  Each task stays where it is, with its holder, until you settle what is disputed or adopt it yourself. The rest of the run goes on.
                </Notice>
                {adoptions.waiting.slice(0, ACTS_SHOWN).map((a) => (
                  <CardHelp key={a.task}>
                    {a.title} · {a.says}
                  </CardHelp>
                ))}
                {adoptions.waiting.length > ACTS_SHOWN && (
                  <CardHelp>{leftOut(adoptions.waiting.length - ACTS_SHOWN, "more", "more", "in the project's report")}</CardHelp>
                )}
              </CardSection>
            )}
            {adoptions.adopted.length > 0 && (
              <CardSection>
                <strong>Adopted by the leader</strong>
                {adoptions.adopted.slice(0, ACTS_SHOWN).map((a) => (
                  <CardHelp key={a.task}>
                    {a.title} · {a.says}
                  </CardHelp>
                ))}
                {adoptions.adopted.length > ACTS_SHOWN && (
                  <CardHelp>{leftOut(adoptions.adopted.length - ACTS_SHOWN, "earlier one", "earlier ones", "among the run's tasks")}</CardHelp>
                )}
              </CardSection>
            )}
            {view.why !== "run-ended" && (
              <Disclosure summary={policy && view.stands ? "Change what is allowed" : "Allow for a night"}>
                <NumberField
                  label={policy && stands ? "A new end, from now" : "For"}
                  help={policy && stands ? `Leave empty to keep the end at ${clock(policy.until)}. A change to anything else never lengthens it.` : undefined}
                  unit="hours"
                  min={AUTONOMY_FORM.hours.min}
                  max={AUTONOMY_FORM.hours.max}
                  error={wrong("hours")}
                  value={form.hours}
                  onChange={(e) => change({ hours: e.target.value })}
                />
                <Select
                  label="Reviewers appointed without asking"
                  value={form.reviewers}
                  onChange={(e) => change({ reviewers: e.target.value as AutonomyDraft["reviewers"] })}
                >
                  {Object.entries(REVIEWER_RULE).map(([rule, words]) => (
                    <option key={rule} value={rule}>
                      {words}
                    </option>
                  ))}
                </Select>
                {offered("workers").length > 0 && (
                  <>
                    <CardHelp>May stand in for a worker that is gone:</CardHelp>
                    {offered("workers").map((s) => (
                      <Checkbox key={`w:${s}`} label={nameOf(s)} checked={form.workers.includes(s)} onChange={(e) => toggle("workers", s, e.target.checked)} />
                    ))}
                    <Checkbox
                      label="End a gone worker's claim, so another can take its task"
                      help="Off, the task waits for you or until the claim lapses by the project's own rule."
                      checked={form.endGoneClaims && form.workers.length > 0}
                      disabled={form.workers.length === 0}
                      onChange={(e) => change({ endGoneClaims: e.target.checked })}
                    />
                  </>
                )}
                {offered("standby").length > 0 && (
                  <>
                    <CardHelp>May lead if the leader is gone, in the order you tick them:</CardHelp>
                    {offered("standby").map((s) => (
                      <Checkbox key={`s:${s}`} label={nameOf(s)} checked={form.standby.includes(s)} onChange={(e) => toggle("standby", s, e.target.checked)} />
                    ))}
                    {/* The boxes stand in the page's order: the order they are tried in is the one they were ticked in. */}
                    {form.standby.length > 1 && <CardHelp>{form.standby.map((s, i) => `${i + 1}. ${nameOf(s)}`).join("\u2002")}</CardHelp>}
                    {/* One that couldn't lead now is passed over when the time comes: said while it can still be changed. */}
                    {form.standby.map((s) => (
                      <CanLead key={`can:${s}`} of={{ run: run.id }} session={s} nameOf={nameOf} />
                    ))}
                  </>
                )}
                <Checkbox
                  label="Then a session that knows the run's work"
                  help="One that led this run before, or works on its tasks, and can lead it now. Never a reviewer of its work. No session is created: with nobody left, the run waits for you."
                  checked={form.familiar}
                  onChange={(e) => change({ familiar: e.target.checked })}
                />
                {/* A workstream's run is handed on only on the owner's word for it, with the role and what it ends named. */}
                {scoped && (
                  <>
                    <Checkbox
                      label="This workstream's run may be handed on"
                      help={`Its successor is given the role ${scoped.label} for this workstream (${scoped.actions.join(", ")}), and the gone leader's role for it ends. Off, this run waits for you when its leader is gone, whoever is listed above.`}
                      checked={form.handOn}
                      onChange={(e) => change({ handOn: e.target.checked, ...(!e.target.checked && { endOpen: false }) })}
                    />
                    <Checkbox
                      label="Also when the leader has open offers or undecided reviews"
                      help="They end with its role. Off, the run waits for you while any is open."
                      checked={form.handOn && form.endOpen}
                      disabled={!form.handOn}
                      onChange={(e) => change({ endOpen: e.target.checked })}
                    />
                  </>
                )}
                <Checkbox
                  label="Also replace a worker or leader that has stopped"
                  help="It is there, but a usage limit or its provider's errors keep it from working, it left the same work twice, or it gives no sign of life with a message that may not have reached it. Only sessions you allowed above take its place, after the time below. A task its worker turned down is offered to it again, up to three times, once it has nothing else. Off, it is asked again by itself and the work waits for it."
                  checked={form.replaceStopped}
                  onChange={(e) => change({ replaceStopped: e.target.checked })}
                />
                <Checkbox
                  label="Let the leader manage review rounds"
                  help="Off, two change requests in a row wait for you. On, they don't: a task is held for the leader once its rounds stop making progress, and the leader may ask a session you made an arbiter to rule. A ruling approves nothing."
                  checked={form.leaderRounds}
                  onChange={(e) => change({ leaderRounds: e.target.checked })}
                />
                {form.leaderRounds && (
                  <NumberField
                    label="Hold a task after"
                    help="Review rounds in a row in which no finding was closed, no criterion newly shown met and no finding newly answered."
                    unit="rounds"
                    min={AUTONOMY_FORM.rounds.min}
                    max={AUTONOMY_FORM.rounds.max}
                    error={wrong("rounds")}
                    value={form.rounds}
                    onChange={(e) => change({ rounds: e.target.value })}
                  />
                )}
                {form.leaderRounds && (
                  <Checkbox
                    label="Wake an arbiter the leader asks"
                    help="Off, a request waits until the arbiter works next. On, the arbiter is woken for it, and the leader once it was ruled on or nobody did in time. Each wake-up uses one of this run's turns."
                    checked={form.wakeArbiter}
                    onChange={(e) => change({ wakeArbiter: e.target.checked })}
                  />
                )}
                {form.leaderRounds && form.wakeArbiter && (
                  <NumberField
                    label="Wake arbiters, at most"
                    help="Requests that come close together go in one wake-up. One that never arrived isn't counted, nor is telling the leader."
                    unit="times"
                    min={AUTONOMY_FORM.arbiterWakes.min}
                    max={AUTONOMY_FORM.arbiterWakes.max}
                    error={wrong("arbiterWakes")}
                    value={form.arbiterWakes}
                    onChange={(e) => change({ arbiterWakes: e.target.value })}
                  />
                )}
                {/* A project without workstreams has no coordinator: nothing is offered there. */}
                {scoped && (
                  <Checkbox
                    label="Wake the project's coordinator for this run"
                    help="Off, what needs the coordinator waits until it works next. On, it is woken only for a decision that is its to make: a leader's request, a plan it may approve, or this run being nearly out of turns. Each wake-up uses one of this run's turns."
                    checked={form.wakeCoordinator}
                    onChange={(e) => change({ wakeCoordinator: e.target.checked })}
                  />
                )}
                {scoped && form.wakeCoordinator && (
                  <NumberField
                    label="Wake it, at most"
                    help="Decisions that come close together go in one wake-up. One that never arrived isn't counted."
                    unit="times"
                    min={AUTONOMY_FORM.wakes.min}
                    max={AUTONOMY_FORM.wakes.max}
                    error={wrong("wakes")}
                    value={form.wakes}
                    onChange={(e) => change({ wakes: e.target.value })}
                  />
                )}
                <Checkbox
                  label="Let the leader adopt work that is already under way"
                  help="A task somebody holds in this run's part of the project can join the run as it is: its holder, its claim and its reviews stay, and you confirm its completion. Anything disputed stays where it is and is listed here for you. Off, the leader can only read what is under way."
                  checked={form.adoption}
                  onChange={(e) => change({ adoption: e.target.checked })}
                />
                <NumberField
                  label="A session counts as gone after"
                  help="How long a worker, a reviewer or the leader must be gone before another is named in its place."
                  unit="minutes"
                  min={AUTONOMY_FORM.grace.min}
                  max={AUTONOMY_FORM.grace.max}
                  error={wrong("grace")}
                  value={form.grace}
                  onChange={(e) => change({ grace: e.target.value })}
                />
                <NumberField
                  label="Steps without asking, at most"
                  help="Each replacement and appointment is one step. When they are used, the run waits for you."
                  unit="steps"
                  min={AUTONOMY_FORM.acts.min}
                  max={AUTONOMY_FORM.acts.max}
                  error={wrong("acts")}
                  value={form.acts}
                  onChange={(e) => change({ acts: e.target.value })}
                />
                {"error" in write && draft && <Notice tone="warning">{write.error}</Notice>}
                <Actions>
                  <Button
                    variant="primary"
                    disabled={busy || !!disabled || "error" in write}
                    subject={`allow:${policy?.revision ?? 0}`}
                    onClick={() => {
                      if ("body" in write) void act(async () => (await api.changeTeamAutonomy(write.body)).result);
                    }}
                  >
                    {policy && view.stands ? "Change" : "Allow"}
                  </Button>
                </Actions>
              </Disclosure>
            )}
          </>
        )}
      </Disclosure>
    </div>
  );
}
