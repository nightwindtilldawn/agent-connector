import { type ReactNode, useId, useRef, useEffect, useCallback } from "react";
import { IconButton } from "./Button.tsx";
import { InfoIcon } from "./icons.tsx";

/** Light dismissal and Escape belong to the topmost native popover, even inside a modal. */
export function InfoHelp({ label, children }: { label: string; children: ReactNode }) {
  const id = useId();
  const anchor = useRef<HTMLButtonElement>(null);
  const position = useCallback((tip: HTMLElement) => {
    const b = anchor.current?.getBoundingClientRect();
    if (!b) return;
    tip.style.left = Math.max(8, Math.min(innerWidth - tip.offsetWidth - 8, b.left - 8)) + "px";
    tip.style.top =
      Math.max(8, Math.min(innerHeight - tip.offsetHeight - 8, b.bottom + tip.offsetHeight + 12 > innerHeight ? b.top - tip.offsetHeight - 4 : b.bottom + 4)) +
      "px";
  }, []);
  useEffect(() => {
    const button = anchor.current;
    const tip = document.getElementById(id);
    if (!tip || !button) return;
    const relocate = () => {
      if (tip.matches(":popover-open")) position(tip);
    };
    const dismissHelp = (e: KeyboardEvent) => {
      if (e.key === "Escape" && tip.matches(":popover-open")) {
        e.preventDefault();
        e.stopPropagation();
        tip.hidePopover();
        button.focus();
      }
    };
    window.addEventListener("keydown", dismissHelp, true);
    window.addEventListener("resize", relocate);
    document.addEventListener("scroll", relocate, true);
    return () => {
      window.removeEventListener("keydown", dismissHelp, true);
      window.removeEventListener("resize", relocate);
      document.removeEventListener("scroll", relocate, true);
    };
  }, [id, position]);
  return (
    <>
      <IconButton ref={anchor} label={label} className="ui-info-trigger" icon={<InfoIcon />} popoverTarget={id} />
      <span
        onToggle={(e) => {
          if (e.newState === "open") position(e.currentTarget);
        }}
        className="ui-info-note"
        popover="auto"
        id={id}
        role="note"
      >
        {children}
      </span>
    </>
  );
}

export function RadioChoices<T extends string>({
  label,
  options,
  value,
  onChoose,
  disabled,
  peers,
  stacked,
}: {
  label: string;
  options: readonly { value: T; label: string; description?: string; disabled?: boolean }[];
  value: T | undefined;
  onChoose: (value: T) => void;
  disabled?: boolean;
  peers?: boolean;
  stacked?: boolean;
}) {
  const name = useId();
  return (
    <div role="radiogroup" aria-label={label} className={stacked ? "ui-choices ui-choices--list" : peers ? "ui-choices ui-peers" : "ui-choices"}>
      {options.map((o) => (
        <label key={o.value}>
          <input
            type="radio"
            name={name}
            value={o.value}
            checked={value === o.value}
            disabled={disabled || o.disabled}
            onChange={() => onChoose(o.value)}
            // Chromium may skip click for Space on a radio that's already checked.
            onKeyDown={(e) => {
              if (e.key === " " && value === o.value) {
                e.preventDefault();
                if (!e.repeat) onChoose(o.value);
              }
            }}
            onClick={() => {
              if (value === o.value) onChoose(o.value);
            }}
          />
          <span>
            {o.label}
            {o.description && <small>{o.description}</small>}
          </span>
        </label>
      ))}
    </div>
  );
}
