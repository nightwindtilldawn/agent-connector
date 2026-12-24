// Buttons. One component for every text button, one for every icon-only button, and the row that spaces
// adjacent controls. Variants carry meaning, not decoration: primary for the one main action of a form or card,
// danger for a confirmed destructive action, danger-quiet for a destructive action that will be confirmed,
// quiet for an inline action in text. A busy button keeps its width and focus, says so (aria-busy) and ignores
// clicks; a disabled one can't be focused. One whose meaning can change while it is held names it in `subject`.
import { type ButtonHTMLAttributes, type ReactNode, type Ref, useRef } from "react";
import { type Press, type PressEvent, pressStep } from "./press-state.ts";
import { useTooltip } from "./Tooltip.tsx";

export type ButtonVariant = "secondary" | "primary" | "danger" | "danger-quiet" | "quiet";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> {
  variant?: ButtonVariant;
  size?: "sm" | "md";
  /** The action is running: a spinner replaces the icon, clicks are ignored, focus stays. */
  busy?: boolean;
  /** Shown before the label. */
  icon?: ReactNode;
  type?: "button" | "submit" | "reset";
  /**
   * What a press does, and to what, where the page can come to show another under it. A press then acts only if this is
   * the same at its release as at its start, by pointer, touch, Space or Enter (press-state.ts).
   */
  subject?: string;
  ref?: Ref<HTMLButtonElement>;
}

const cls = (...names: Array<string | false | undefined>) => names.filter(Boolean).join(" ");

export function Button({
  variant = "secondary",
  size = "md",
  busy = false,
  icon,
  type = "button",
  className,
  children,
  onClick,
  subject,
  ref,
  ...rest
}: ButtonProps) {
  const press = useRef<Press | null>(null);
  const step = (event: PressEvent) => {
    const next = pressStep(press.current, event, subject ?? "");
    press.current = next.press;
    return next.acts;
  };
  const pressed: ButtonHTMLAttributes<HTMLButtonElement> =
    subject === undefined
      ? {}
      : {
          onPointerDown: (e) => {
            step({ type: "pointer" });
            rest.onPointerDown?.(e);
          },
          onKeyDown: (e) => {
            if (e.key === " " || e.key === "Enter") step({ type: "key", repeat: e.repeat });
            rest.onKeyDown?.(e);
          },
          onKeyUp: (e) => {
            if (e.key === "Enter") step({ type: "enter-up" });
            rest.onKeyUp?.(e);
          },
          onBlur: (e) => {
            step({ type: "blur" });
            rest.onBlur?.(e);
          },
          onClick: (e) => {
            const acts = step({ type: "click", detail: e.detail });
            if (busy || !acts) e.preventDefault();
            else onClick?.(e);
          },
        };
  return (
    <button
      ref={ref}
      type={type}
      className={cls("ui-button", variant !== "secondary" && `ui-button--${variant}`, size === "sm" && "ui-button--sm", className)}
      aria-busy={busy || undefined}
      aria-disabled={busy || undefined}
      onClick={busy ? (e) => e.preventDefault() : onClick}
      {...rest}
      {...pressed}
    >
      {busy ? <span className="ui-spinner" aria-hidden="true" /> : icon}
      {children}
    </button>
  );
}

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type" | "aria-label" | "title"> {
  /** The accessible name, also shown as the tooltip. */
  label: string;
  icon: ReactNode;
  size?: "sm" | "md";
  busy?: boolean;
  /** Rotate the icon while busy (a refresh), instead of replacing it with a spinner. */
  spinIcon?: boolean;
  type?: "button" | "submit";
}

/** An icon-only button: always named, always with a tooltip, the same 28px target everywhere. */
export function IconButton({ label, icon, size = "md", busy = false, spinIcon = false, type = "button", className, onClick, ...rest }: IconButtonProps) {
  const { triggerProps, tooltip } = useTooltip(label);
  return (
    <>
      <button
        type={type}
        className={cls("ui-icon-button", size === "sm" && "ui-icon-button--sm", className)}
        aria-label={label}
        aria-busy={busy || undefined}
        aria-disabled={busy || undefined}
        onClick={busy ? (e) => e.preventDefault() : onClick}
        {...triggerProps}
        {...rest}
      >
        {busy && !spinIcon ? <span className="ui-spinner" aria-hidden="true" /> : <span className={cls("ui-icon-slot", busy && "ui-spin")}>{icon}</span>}
      </button>
      {tooltip}
    </>
  );
}

/** Adjacent controls: always --gap-controls apart, wrapping on a narrow window. */
export function Actions({ children, align = "start", block = false }: { children: ReactNode; align?: "start" | "end"; block?: boolean }) {
  return <div className={cls("ui-actions", align === "end" && "ui-actions--end", block && "ui-actions--block")}>{children}</div>;
}

/** A spinner for a region that is loading (a button shows its own with `busy`). */
export function Spinner({ label }: { label?: string }) {
  return label ? (
    <span role="status" className="ui-loading">
      <span className="ui-spinner" aria-hidden="true" />
      <span>{label}</span>
    </span>
  ) : (
    <span className="ui-spinner" aria-hidden="true" />
  );
}
