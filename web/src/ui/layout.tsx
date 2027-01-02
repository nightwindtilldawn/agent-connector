// How a settings page is put together: rows (a setting and its control), groups (a titled set of rows), rows
// that open a subpage, disclosures (more on request), cards (one agent or provider each), footnotes and empty
// states. A page composes these; it adds layout of its own only for what none of them covers.
import type { ReactNode } from "react";
import { InfoHelp } from "./Choices.tsx";
import { ChevronRightIcon } from "./icons.tsx";
import type { Tone } from "./status.tsx";

const cls = (...names: Array<string | false | undefined>) => names.filter(Boolean).join(" ");

/** One setting: its name and what it does on the left, its control on the right (or below it, `stack`). */
export function SettingRow({ id, label, help, children, stack }: { id: string; label: ReactNode; help?: ReactNode; children?: ReactNode; stack?: boolean }) {
  return (
    <div className={cls("ui-row", stack && "ui-row--stack")}>
      <div className="ui-row-text">
        <div className="ui-row-label" id={id}>
          {label}
        </div>
        {help && (
          <div className="ui-row-help" id={`${id}-help`}>
            {help}
          </div>
        )}
      </div>
      {children && <div className="ui-row-control">{children}</div>}
    </div>
  );
}

/**
 * A titled group of rows, with a short description under its title and optional actions beside it. `about` is a longer
 * explanation behind a mark after the title. A cost, a risk or a blocker stays visible in the group instead.
 */
export function SettingsGroup({
  id,
  title,
  help,
  about,
  className,
  actions,
  framed,
  tone,
  children,
}: {
  id: string;
  title: string;
  help?: ReactNode;
  about?: ReactNode;
  className?: string;
  actions?: ReactNode;
  framed?: boolean;
  tone?: Extract<Tone, "warning">;
  children?: ReactNode;
}) {
  return (
    <section className={cls("ui-group", framed && "ui-group--framed", tone && `ui-group--${tone}`, className)} aria-labelledby={id}>
      <div className="ui-group-head">
        <div>
          <div className={about ? "ui-topic" : undefined}>
            <h4 id={id} className="ui-group-title">
              {title}
            </h4>
            {about && <InfoHelp label={`About ${title}`}>{about}</InfoHelp>}
          </div>
          {help && <p className="ui-group-help">{help}</p>}
        </div>
        {actions}
      </div>
      {children && <div className="ui-group-body">{children}</div>}
    </section>
  );
}

/** A row that opens a subpage, with a one-line summary of what's there. */
export function NavRow({
  id,
  opensDialog,
  disabled,
  icon,
  label,
  summary,
  tone,
  onOpen,
}: {
  id?: string;
  opensDialog?: boolean;
  disabled?: boolean;
  icon?: ReactNode;
  label: string;
  summary?: ReactNode;
  tone?: Tone;
  onOpen: () => void;
}) {
  return (
    <button type="button" id={id} className="ui-nav-row" aria-haspopup={opensDialog ? "dialog" : undefined} disabled={disabled} onClick={onOpen}>
      {icon}
      <span className="ui-nav-text">
        <span className="ui-row-label">{label}</span>
        {summary && <span className={cls("ui-row-help", tone && tone !== "neutral" && tone !== "info" && `tone-${toneClass[tone]}`)}>{summary}</span>}
      </span>
      <ChevronRightIcon className="ui-chevron" />
    </button>
  );
}
const toneClass: Record<Tone, string> = { neutral: "", info: "", success: "ok", warning: "warn", danger: "danger" };

/**
 * More on request: a summary that opens what most people don't need every time. `meta` is a short current
 * value shown after the title (6 turns · 30 min). `section` makes the title read as a part of a card. `chevron="end"`
 * is for a line that begins with something of its own (an icon, a time) and reads as a line first.
 */
export function Disclosure({
  name,
  summary,
  meta,
  section,
  chevron = "start",
  open,
  className,
  children,
}: {
  name?: string;
  summary: ReactNode;
  meta?: ReactNode;
  section?: boolean;
  chevron?: "start" | "end";
  open?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <details name={name} className={cls("ui-disclosure", section && "ui-disclosure--section", className)} open={open}>
      <summary>
        {chevron === "start" && <ChevronRightIcon className="ui-disclosure-icon" />}
        <span>{summary}</span>
        {meta && <span className="ui-disclosure-meta">{meta}</span>}
        {chevron === "end" && <ChevronRightIcon className="ui-disclosure-icon ui-disclosure-icon--end" />}
      </summary>
      <div className="ui-disclosure-body">{children}</div>
    </details>
  );
}

/**
 * A row that opens in place, among the rows of a group: the same size, hover and chevron as `NavRow`. `meta` is its
 * short current value, in the warning colour when there is something to look at.
 */
export function DisclosureRow({
  icon,
  label,
  help,
  meta,
  tone,
  open,
  className,
  children,
}: {
  icon?: ReactNode;
  label: ReactNode;
  help?: ReactNode;
  meta?: ReactNode;
  tone?: Extract<Tone, "warning">;
  open?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <details className={cls("ui-disclosure-row", className)} open={open}>
      <summary>
        {icon}
        <span className="ui-nav-text">
          <span className="ui-row-label">{label}</span>
          {help && <span className="ui-row-help">{help}</span>}
        </span>
        {meta !== undefined && <span className={cls("ui-disclosure-row-meta", tone && `ui-disclosure-row-meta--${tone}`)}>{meta}</span>}
        <ChevronRightIcon className="ui-chevron" />
      </summary>
      <div className="ui-disclosure-row-body">{children}</div>
    </details>
  );
}

/** One agent, provider or launched session: its identity and status first, then its parts in the same order everywhere. */
export function Card({
  title,
  mark,
  status,
  label,
  children,
}: {
  title: string;
  /** The agent's logo, or another mark. */
  mark?: ReactNode;
  /** A Badge to the right of the title: only for something to know at a glance (attention needed, open). */
  status?: ReactNode;
  /** The card's accessible name; the title by default. */
  label?: string;
  children?: ReactNode;
}) {
  return (
    <section className="ui-card" aria-label={label ?? title}>
      <div className="ui-card-head">
        {mark}
        <h4 className="ui-card-title">{title}</h4>
        {status && <span className="ui-card-status">{status}</span>}
      </div>
      {children}
    </section>
  );
}

/** A part of a card under a rule: a setting, a form, the details. */
export function CardSection({ children }: { children: ReactNode }) {
  return <div className="ui-card-section">{children}</div>;
}

/** Help under a card's title. */
export function CardHelp({ children }: { children: ReactNode }) {
  return <p className="ui-card-help">{children}</p>;
}

/** A short line about the page, at its top (`intro`) or foot. */
export function Footnote({ children, intro }: { children: ReactNode; intro?: boolean }) {
  return <p className={intro ? "ui-intro" : "ui-footnote"}>{children}</p>;
}

/** Nothing to list yet: what would be here, and how to get some. */
export function EmptyState({ children, action }: { children: ReactNode; action?: ReactNode }) {
  return (
    <div className="ui-empty">
      <p>{children}</p>
      {action && <div className="ui-actions">{action}</div>}
    </div>
  );
}
