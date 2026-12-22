// States: badges, status lines with a dot, and notices. Colour follows docs/ui-color-theme-spec.md §4: warning
// for something to do, danger for something broken or destructive, info for information, success only where it
// needs confirming; neutral otherwise. Colour is never the only cue: a badge and a status line say the state in
// words, and a notice has an icon.
import type { ReactNode } from "react";
import { AgentLogo } from "../AgentLogo.tsx";
import { CheckIcon, ErrorIcon, InfoIcon, WarningIcon } from "./icons.tsx";

export type Tone = "neutral" | "info" | "success" | "warning" | "danger";

const ICONS = { neutral: InfoIcon, info: InfoIcon, success: CheckIcon, warning: WarningIcon, danger: ErrorIcon } as const;

/** A short state beside a name: "Needs attention", "Open", "Closed". With `icon`, the tone's icon goes first. */
export function Badge({ tone = "neutral", icon, children }: { tone?: Tone; icon?: boolean; children: ReactNode }) {
  const Icon = ICONS[tone];
  return (
    <span className={`ui-badge${tone === "neutral" ? "" : ` ui-badge--${tone}`}`}>
      {icon && <Icon />}
      {children}
    </span>
  );
}

/** A status dot: success, warning, danger, info, off (an empty ring) or neutral. Always next to words. */
export type DotTone = Exclude<Tone, "neutral"> | "off" | "neutral";
export function StatusDot({ tone }: { tone: DotTone }) {
  return <span className={`ui-dot${tone === "neutral" ? "" : ` ui-dot--${tone}`}`} aria-hidden="true" />;
}

/** A list of status lines. */
export function StatusList({ children, wrap }: { children: ReactNode; wrap?: boolean }) {
  return <ul className={wrap ? "ui-status-list ui-status-list--wrap" : "ui-status-list"}>{children}</ul>;
}

/**
 * One status line: a dot, what it is about, and its state in words. `note` adds a sentence under the line that
 * wraps, for why the state is what it is; keep `value` to a few words.
 */
export function StatusItem({ tone, label, value, note }: { tone: DotTone; label: ReactNode; value: ReactNode; note?: ReactNode }) {
  return (
    <li className={`ui-status${note ? " ui-status--noted" : ""}`}>
      <StatusDot tone={tone} />
      <span className="ui-status-label">{label}</span>
      <span className="ui-status-value">{value}</span>
      {note && <span className="ui-status-note">{note}</span>}
    </li>
  );
}

/**
 * A message in the page: information, success, a warning or an error, with its icon. Errors are alerts and
 * the others statuses, so a change is announced; `live={false}` for one that is part of the page from the start.
 */
export function Notice({
  tone = "info",
  title,
  children,
  actions,
  live = true,
}: {
  tone?: Tone;
  title?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  live?: boolean;
}) {
  const Icon = ICONS[tone];
  return (
    <div className={`ui-notice ui-notice--${tone}`} role={live ? (tone === "danger" ? "alert" : "status") : undefined}>
      <Icon className="ui-notice-icon" />
      <div className="ui-notice-body">
        {title && <span className="ui-notice-title">{title}</span>}
        {children && <div>{children}</div>}
        {actions && <div className="ui-actions">{actions}</div>}
      </div>
    </div>
  );
}

/** An agent or a session as people read it: its mark, its name and what it is. Unknown agents show their id. */
export function Identity({ agent, title, meta, missing }: { agent: string; title: ReactNode; meta?: ReactNode; missing?: boolean }) {
  return (
    <span className="ui-identity">
      <AgentLogo agent={agent} size={18} />
      <span className="ui-identity-text">
        <span className={`ui-identity-title${missing ? " missing" : ""}`}>{title}</span>
        {meta && <span className="ui-identity-meta">{meta}</span>}
      </span>
    </span>
  );
}
