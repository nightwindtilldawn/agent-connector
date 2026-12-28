// The turns of a run in its overview: how many were used and are left, what counts as one, and the dialog the owner
// changes the limit in. It sends the one change the engine takes for that (`limit`, by the run's id) and decides
// nothing: what is counted, what is held and which limits are taken are the engine's (docs/team.md, "The turn limit").
import { type RefObject, useEffect, useRef, useState } from "react";
import type { TeamRun } from "../../src/api-types.ts";
import { MOVED } from "./team-pick.ts";
import { runMeter, runOpen, turnsCounted } from "./team-view.ts";
import { PressButton, PressIcon, pressSends, type Shared, usePick } from "./TeamParts.tsx";
import { LIMIT_ADDS, LIMIT_MAX, leastLimit, limitDraft, limitReviewed, stepLimit, turnCosts, turnsLeft } from "./turn-limit.ts";
import { Actions, Dialog, EditIcon, FieldMessage, InfoIcon, NumberField, ProgressBar } from "./ui/index.ts";

export function AgentTurns(shared: Shared) {
  const { data } = shared;
  const run = data.run;
  const meter = runMeter(data);
  const live = runOpen(data);
  /** The run whose limit is being edited: a dialog opened for one never comes to be about another. */
  const [editing, setEditing] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const edit = useRef<HTMLButtonElement>(null);
  const place = useRef<HTMLHeadingElement>(null);
  if (!run || !meter) return null;
  const { left, parts, says, tone } = turnsLeft(meter, live);
  const change = () => {
    setAsking(false);
    setEditing(run.id);
  };
  return (
    <div className="team-turns">
      <div className="team-turns-head">
        <h3 ref={place} tabIndex={-1}>
          Agent turns
        </h3>
        <PressIcon size="sm" label="What counts as a turn?" icon={<InfoIcon />} subject="turns" onPress={() => setAsking(true)} />
        {live && (
          <PressButton ref={edit} size="sm" variant="quiet" className="team-turns-edit" icon={<EditIcon />} subject={run.id} onPress={change}>
            Edit limit
          </PressButton>
        )}
      </div>
      <div className="team-turns-count">
        <span>
          <strong>{meter.used}</strong> / {meter.limit} used
        </span>
        {live && <span>{left} left</span>}
      </div>
      <ProgressBar value={meter.used} max={meter.limit} segments={parts} tone={tone} label={`Agent turns used: ${meter.text}`} />
      {says && <FieldMessage tone={tone}>{says}</FieldMessage>}
      <Dialog
        open={asking}
        title="What counts as a turn?"
        onClose={() => setAsking(false)}
        footer={
          live && (
            <PressButton variant="primary" subject={run.id} onPress={change}>
              Edit limit
            </PressButton>
          )
        }
      >
        <p>{turnsCounted(data)}</p>
        <dl className="team-costs">
          {turnCosts(data).map((c) => (
            <div key={c.what}>
              <dt>{c.what}</dt>
              <dd>{c.turns === 1 ? "1 turn" : "0 turns"}</dd>
            </div>
          ))}
        </dl>
        <p className="team-meta">Work in progress can finish at the limit. Only you can change it. This counts turns, not spending.</p>
      </Dialog>
      {editing !== null && (
        <LimitDialog {...shared} run={live && run.id === editing ? run : null} close={() => setEditing(null)} opener={live ? edit : place} />
      )}
    </div>
  );
}

/** `run`: the one it was opened for, as it stands now, or null once that has ended or another took its place. */
export function LimitDialog({
  run,
  close,
  opener,
  ...shared
}: Shared & { run: Pick<TeamRun, "id" | "turnLimit" | "turnsUsed"> | null; close: () => void; opener: RefObject<HTMLElement | null> }) {
  const { control, outcome } = shared;
  const input = useRef<HTMLInputElement>(null);
  // What was refused before this dialog was opened is said where the page says it, and isn't about what is typed here.
  const [tried, setTried] = useState(false);
  // A limit typed for one run, over the limit it had, is never set on another or over a newer one. Where turns move
  // between runs it was also typed over the project's total as it was then: when any run's limit changed since, what
  // was typed is dropped and said to be, so it is never sent with a version the owner didn't review it over.
  const typed = usePick(limitReviewed(run, shared.data.turnsTotal?.revision), String(run?.turnLimit ?? ""), null);
  const { busy, disabled } = control("limit");
  // The button waits while it is saved, and one that waits loses the keyboard: after a save that failed the number has it.
  useEffect(() => {
    if (tried && !busy) input.current?.focus();
  }, [tried, busy]);
  if (!run)
    return (
      // Another dialog than the one with the number: the keyboard, which was in it, has somewhere to be.
      <Dialog key="ended" open title="Edit turn limit" onClose={close} returnFocus={opener}>
        <FieldMessage tone="info" urgent>
          This run has ended, so its limit can't be changed any more.
        </FieldMessage>
        {tried && outcome("limit")}
      </Dialog>
    );
  const { wanted, says } = limitDraft(typed.value, run.turnsUsed);
  const step = (by: number) => typed.choose(stepLimit(typed.value, by, run.turnsUsed, run.turnLimit));
  // With the limit this dialog shows and the version of the project's turns it was read at: where turns can move
  // between runs, a limit typed over one total is never set over another.
  const seen = shared.data.turnsTotal && { limit: run.turnLimit, revision: shared.data.turnsTotal.revision };
  const turnLimit = wanted ?? run.turnLimit;
  const save = pressSends(shared, "limit", { to: "runs", change: { action: "limit", run: run.id, turnLimit, ...(seen && { seen }) } }, undefined, close);
  const press = () => {
    setTried(true);
    save.onPress();
  };
  const saves = !busy && !disabled && wanted !== null && wanted !== run.turnLimit;
  return (
    <Dialog
      open
      title="Edit turn limit"
      onClose={close}
      initialFocus={input}
      returnFocus={opener}
      footer={
        <>
          {/* A save that was sent can't be taken back. The dialog can still be closed: the page then says how it went. */}
          <PressButton subject="cancel" disabled={busy} onPress={close}>
            Cancel
          </PressButton>
          <PressButton variant="primary" busy={busy} disabled={!busy && !saves} subject={save.subject} onPress={press}>
            Save limit
          </PressButton>
        </>
      }
    >
      <p>Set the total number of agent turns for this run. Your messages don't count.</p>
      <NumberField
        ref={input}
        label="Turn limit"
        min={leastLimit(run.turnsUsed)}
        max={LIMIT_MAX}
        step={1}
        value={typed.value}
        readOnly={busy}
        help={typed.dropped ? MOVED : undefined}
        error={wanted === null ? says : undefined}
        onStep={busy ? () => {} : step}
        onFocus={(e) => e.target.select()}
        onChange={(e) => typed.choose(e.target.value)}
        onKeyDown={(e) => {
          // A key that is still held from opening the dialog saves nothing.
          if (e.key === "Enter" && !e.repeat && saves) press();
        }}
      />
      <Actions>
        {LIMIT_ADDS.map((by) => (
          <PressButton key={by} subject={String(by)} aria-disabled={busy || Number(typed.value) >= LIMIT_MAX || undefined} onPress={() => !busy && step(by)}>
            +{by}
          </PressButton>
        ))}
      </Actions>
      {/* Read out as it changes: the number that is typed says nothing of what it leaves. */}
      <p className="team-limit-says" role="status">
        {wanted === null ? "" : says}
      </p>
      {tried && outcome("limit")}
    </Dialog>
  );
}
