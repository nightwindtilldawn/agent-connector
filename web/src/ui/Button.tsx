// Buttons. One component for every text button, one for every icon-only button, and the row that spaces
// adjacent controls. Variants carry meaning, not decoration: primary for the one main action of a form or card,
// danger for a confirmed destructive action, danger-quiet for a destructive action that will be confirmed,
// quiet for an inline action in text. A busy button keeps its width and focus, says so (aria-busy) and ignores
// clicks; a disabled one can't be focused. One whose meaning can change while it is held names it in `subject`.
import { type ButtonHTMLAttributes, type ReactNode, type Ref, useRef } from "react";
import { type Press, type PressEvent, pressStep } from "./press-state.ts";
import { RefreshIcon } from "./icons.tsx";
import { useTooltip } from "./Tooltip.tsx";

export type ButtonVariant = "secondary" | "primary" | "danger" | "danger-quiet" | "quiet";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> {
  /** Let a long action or rule wrap inside its available width. */
  wrap?: boolean;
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

/** The handlers of a button that follows its press (`subject`), around the button's own; none for one that doesn't. */
export function usePress(subject: string | undefined, busy: boolean, own: ButtonHTMLAttributes<HTMLButtonElement>): ButtonHTMLAttributes<HTMLButtonElement> {
  const press = useRef<Press | null>(null);
  if (subject === undefined) return {};
  const step = (event: PressEvent) => {
    const next = pressStep(press.current, event, subject);
    press.current = next.press;
    return next.acts;
  };
  return {
    onPointerDown: (e) => {
      step({ type: "pointer" });
      own.onPointerDown?.(e);
    },
    onKeyDown: (e) => {
      if (e.key === " " || e.key === "Enter") step({ type: "key", repeat: e.repeat });
      own.onKeyDown?.(e);
    },
    onKeyUp: (e) => {
      if (e.key === "Enter") step({ type: "enter-up" });
      own.onKeyUp?.(e);
    },
    onBlur: (e) => {
      step({ type: "blur" });
      own.onBlur?.(e);
    },
    onClick: (e) => {
      const acts = step({ type: "click", detail: e.detail });
      if (busy || !acts) e.preventDefault();
      else own.onClick?.(e);
    },
  };
}

export function Button({
  wrap = false,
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
  const pressed = usePress(subject, busy, { ...rest, onClick });
  return (
    <button
      ref={ref}
      type={type}
      className={cls("ui-button", variant !== "secondary" && `ui-button--${variant}`, size === "sm" && "ui-button--sm", wrap && "ui-button--wrap", className)}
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
  ref?: Ref<HTMLButtonElement>;
  /** The accessible name, also shown as the tooltip. */
  label: string;
  icon: ReactNode;
  size?: "sm" | "md";
  busy?: boolean;
  /** Rotate the icon while busy (a refresh), instead of replacing it with a spinner. */
  spinIcon?: boolean;
  type?: "button" | "submit";
  /** As a `Button`'s: what a press does and to what, where the page can come to show another under it. */
  subject?: string;
}

/** An icon-only button: always named, always with a tooltip, the same 28px target everywhere. */
export function IconButton({
  label,
  icon,
  size = "md",
  busy = false,
  spinIcon = false,
  type = "button",
  className,
  onClick,
  subject,
  ...rest
}: IconButtonProps) {
  const { triggerProps, tooltip } = useTooltip(label);
  const pressed = usePress(subject, busy, { ...triggerProps, ...rest, onClick });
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
        {...pressed}
      >
        {busy && !spinIcon ? <span className="ui-spinner" aria-hidden="true" /> : <span className={cls("ui-icon-slot", busy && "ui-spin")}>{icon}</span>}
      </button>
      {tooltip}
    </>
  );
}

/** Use the same hit area and busy treatment for page and section reads. */
export function RefreshButton(props: Omit<IconButtonProps, "icon" | "size" | "spinIcon">) {
  return <IconButton {...props} icon={<RefreshIcon />} spinIcon />;
}

/** Adjacent controls: always --gap-controls apart, wrapping on a narrow window. */
export function Actions({
  children,
  align = "start",
  block = false,
  peers = false,
}: {
  children: ReactNode;
  align?: "start" | "end";
  block?: boolean;
  peers?: boolean;
}) {
  return <div className={cls("ui-actions", align === "end" && "ui-actions--end", block && "ui-actions--block", peers && "ui-peers")}>{children}</div>;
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
