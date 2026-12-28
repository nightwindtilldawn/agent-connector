// On/off and one-of-a-few choices. A switch acts at once (it's never part of a form that is saved later); a
// segmented control picks one of two to four short options; choice cards pick one of a few options that each
// need a line of explanation. Arrow keys move between options, as in any radio group.
import type { KeyboardEvent, ReactNode, Ref } from "react";
import { usePress } from "./Button.tsx";

/** An on/off switch that acts at once. `state` shows the state in words beside it (On, Off, Update, …). */
export function Switch({
  ref,
  subject,
  checked,
  onChange,
  labelledBy,
  describedBy,
  disabled,
  state,
  title,
}: {
  ref?: Ref<HTMLButtonElement>;
  /** Bind a press to the decision that was visible when it began. */
  subject?: string;
  checked: boolean;
  onChange: (on: boolean) => void;
  labelledBy: string;
  describedBy?: string;
  disabled?: boolean;
  /** The state in words; true for the default On/Off. */
  state?: ReactNode | true;
  title?: string;
}) {
  const onClick = () => onChange(!checked);
  const pressed = usePress(subject, !!disabled, { onClick });
  const button = (
    <button
      type="button"
      ref={ref}
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      className="ui-switch"
      disabled={disabled}
      title={title}
      onClick={onClick}
      {...pressed}
    >
      <span className="ui-switch-knob" />
    </button>
  );
  if (state === undefined) return button;
  return (
    <span className="ui-switch-field">
      <span className="ui-switch-state" aria-hidden="true">
        {state === true ? (checked ? "On" : "Off") : state}
      </span>
      {button}
    </span>
  );
}

/** Arrow keys, Home and End move the choice within a radio group, and focus with it. */
function radioKeys<T>(e: KeyboardEvent, options: readonly T[], at: number, choose: (to: number) => void) {
  const n = options.length;
  const to =
    e.key === "ArrowRight" || e.key === "ArrowDown"
      ? (at + 1) % n
      : e.key === "ArrowLeft" || e.key === "ArrowUp"
        ? (at + n - 1) % n
        : e.key === "Home"
          ? 0
          : e.key === "End"
            ? n - 1
            : -1;
  if (to < 0) return;
  e.preventDefault();
  choose(to);
  const group = e.currentTarget as HTMLElement;
  requestAnimationFrame(() => group.querySelectorAll<HTMLElement>("[role=radio]")[to]?.focus());
}

/** One of a few short options, the chosen one marked. */
export function Segmented<T extends string>({
  value,
  options,
  onChange,
  labelledBy,
  label,
  peers,
  size = "md",
  disabled,
}: {
  value: T;
  options: ReadonlyArray<readonly [T, string]>;
  onChange: (v: T) => void;
  /** The id of the setting's visible label; or `label` when there is none. */
  labelledBy?: string;
  label?: string;
  peers?: boolean;
  size?: "sm" | "md";
  disabled?: boolean;
}) {
  const at = Math.max(
    0,
    options.findIndex(([v]) => v === value),
  );
  return (
    <div
      className={(size === "sm" ? "ui-segmented ui-segmented--sm" : "ui-segmented") + (peers ? " ui-peers" : "")}
      role="radiogroup"
      aria-labelledby={labelledBy}
      aria-label={labelledBy ? undefined : label}
      onKeyDown={(e) => radioKeys(e, options, at, (to) => onChange(options[to][0]))}
    >
      {options.map(([v, label], i) => (
        // biome-ignore lint/a11y/useSemanticElements: a segmented control is a radio group drawn as buttons (docs/ui-components.md)
        <button key={v} type="button" role="radio" aria-checked={value === v} tabIndex={i === at ? 0 : -1} disabled={disabled} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

/** One of a few options that each need a line of explanation. */
export function ChoiceList<T extends string>({
  value,
  options,
  onChange,
  labelledBy,
}: {
  value: T;
  /** Label and help may include figures or other non-interactive inline content. */
  options: ReadonlyArray<readonly [T, ReactNode, ReactNode]>;
  onChange: (v: T) => void;
  labelledBy: string;
}) {
  const at = Math.max(
    0,
    options.findIndex(([v]) => v === value),
  );
  return (
    <div
      className="ui-choice-list"
      role="radiogroup"
      aria-labelledby={labelledBy}
      onKeyDown={(e) => radioKeys(e, options, at, (to) => onChange(options[to][0]))}
    >
      {options.map(([v, label, help], i) => (
        // biome-ignore lint/a11y/useSemanticElements: each choice is a radio drawn as a button, with its own help line (docs/ui-components.md)
        <button key={v} type="button" role="radio" aria-checked={value === v} tabIndex={i === at ? 0 : -1} className="ui-choice" onClick={() => onChange(v)}>
          <span className="ui-choice-mark" aria-hidden="true" />
          <span className="ui-choice-text">
            <span className="ui-choice-label">{label}</span>
            <span className="ui-choice-help">{help}</span>
          </span>
        </button>
      ))}
    </div>
  );
}
