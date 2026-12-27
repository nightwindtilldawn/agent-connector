import { type ReactNode, useRef, useState } from "react";
import { Button, ChevronRightIcon, Dialog, Notice, RadioChoices } from "./ui/index.ts";

export type PolicyAction = (run: () => Promise<unknown>, local: (reason: string | null) => void) => void;

export function DetailRow({ label, value, open, disabled }: { label: string; value: ReactNode; open?: () => void; disabled?: boolean }) {
  const cells = (
    <>
      <span>{label}</span>
      <strong>{value}</strong>
      {open && <ChevronRightIcon />}
    </>
  );
  return open ? (
    <Button variant="quiet" wrap className="project-row" disabled={disabled} onClick={open}>
      {cells}
    </Button>
  ) : (
    <div className="project-row">{cells}</div>
  );
}

/** The button always shows the last board reading. Discard an unconfirmed choice if its baseline changes. */
export function PolicyRow<T extends string>({
  label,
  project,
  value,
  options,
  act,
  disabled,
  preview,
  save,
  checking,
  details,
}: {
  label: string;
  project: string;
  value: T;
  options: { value: T; label: string; description: string }[];
  act: PolicyAction;
  checking?: (check: boolean) => void;
  disabled?: boolean;
  details?: ReactNode;
  preview?: (next: T) => { effects: ReactNode; blocked?: boolean; expected?: unknown };
  save: (next: T) => Promise<unknown>;
}) {
  const [draft, set] = useState<{ from: T; next: T; stale?: boolean }>();
  const [feedback, report] = useState<string | null>();
  const writing = useRef(false);
  const [busy, wait] = useState(false);
  const current = options.find((o) => o.value === value)!;
  // Discard the old choice permanently, even if another refresh returns to the old value.
  if (draft && (draft.from !== value || (disabled && draft.next !== value))) {
    set({ from: value, next: value, stale: true });
    report(undefined);
  }
  const next = draft?.next ?? value;
  const changed = next !== value;
  const review = changed ? preview?.(next) : undefined;
  const close = () => {
    if (!writing.current) {
      checking?.(false);
      set(undefined);
      report(undefined);
    }
  };
  function apply() {
    if (!changed || disabled || review?.blocked || writing.current) return;
    writing.current = true;
    wait(true);
    report(undefined);
    act(
      () => save(next),
      (reason) => {
        writing.current = false;
        wait(false);
        report(reason);
        if (!reason) {
          checking?.(false);
          set(undefined);
        }
      },
    );
  }
  return (
    <>
      <DetailRow
        label={label}
        value={current.label}
        disabled={disabled}
        open={() => {
          checking?.(true);
          report(undefined);
          set({ from: value, next: value });
        }}
      />
      {feedback === null && <Notice tone="success">Changes saved.</Notice>}
      <Dialog
        stepEscape
        open={!!draft}
        title={label}
        className="decision-sheet"
        onClose={close}
        footer={
          <div className="decision-pair">
            <Button disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button
              wrap
              variant="primary"
              busy={busy}
              disabled={!changed || disabled || review?.blocked}
              subject={JSON.stringify([project, label, value, next, review?.expected])}
              onClick={apply}
            >
              Confirm change
            </Button>
          </div>
        }
      >
        <span className="decision-context">{project}</span>
        <strong>Current · {current.label}</strong>
        {disabled && <Notice tone="warning">Set Agent claims to Ask or Allow before changing this policy.</Notice>}
        {draft?.stale && <Notice tone="warning">This setting changed. Review the current value and choose again.</Notice>}
        <RadioChoices
          stacked
          label={label}
          value={next}
          disabled={busy || disabled}
          options={options}
          onChoose={(choice) => {
            report(undefined);
            set({ from: value, next: choice });
          }}
        />
        {details}
        {review?.effects && (
          <div className="policy-effects" role="status">
            {review.effects}
          </div>
        )}
        {feedback && <Notice tone="danger">{feedback}</Notice>}
      </Dialog>
    </>
  );
}

export function policyOptions<T extends string>(values: readonly T[], descriptions: Record<T, { label: string; says: string }>) {
  return values.map((value) => ({ value, label: descriptions[value].label, description: descriptions[value].says }));
}
