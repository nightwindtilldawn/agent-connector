// The building blocks of the Messaging settings pages: rows, switches, groups,
// two-step confirmations, filters and how a session or an agent is shown. Kept
// free of any one provider: a session is shown by its agent's mark and name
// from the registry, and an agent the registry doesn't know falls back to its id.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS, type Session } from "./api.ts";
import { CopyButton } from "./markdown.tsx";

/** An agent's name as the user knows it; an unknown (future) agent by its id. */
export const providerName = (agent: string) => AGENTS[agent]?.name ?? agent;

/** The last part of a folder path, for a short name ("C:\\x\\web-app" → "web-app"). */
export const folderName = (path: string) =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() || path;

/** An on/off switch that acts at once. */
export function Switch({
  checked,
  onChange,
  labelledBy,
  describedBy,
  disabled,
}: {
  checked: boolean;
  onChange: (on: boolean) => void;
  labelledBy: string;
  describedBy?: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={labelledBy}
      aria-describedby={describedBy}
      className={`switch ${checked ? "on" : ""}`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="knob" />
    </button>
  );
}

/** One setting: its name and what it does on the left, its control on the right. */
export function SettingRow({ id, label, help, children }: { id: string; label: ReactNode; help?: ReactNode; children?: ReactNode }) {
  return (
    <div className="ms-row">
      <div className="ms-row-text">
        <div className="ms-label" id={id}>
          {label}
        </div>
        {help && (
          <div className="ms-help" id={`${id}-help`}>
            {help}
          </div>
        )}
      </div>
      {children && <div className="ms-row-control">{children}</div>}
    </div>
  );
}

export type Tone = "warn" | "danger" | "ok";

/** A row that opens a subpage, with a one-line summary of what's there. */
export function NavRow({ id, label, summary, tone, onOpen }: { id?: string; label: string; summary?: ReactNode; tone?: Tone; onOpen: () => void }) {
  return (
    <button type="button" id={id} className="ms-nav-row" onClick={onOpen}>
      <span className="ms-nav-text">
        <span className="ms-label">{label}</span>
        {summary && <span className={`ms-help ${tone ? `tone-${tone}` : ""}`}>{summary}</span>}
      </span>
      <span className="ms-chevron" aria-hidden="true">
        ›
      </span>
    </button>
  );
}

/** A titled group of rows, with a short description under its title. */
export function Group({ id, title, help, children, tone }: { id: string; title: string; help?: ReactNode; children?: ReactNode; tone?: Tone }) {
  return (
    <section className={`ms-group ${tone ? `tone-${tone}` : ""}`} aria-labelledby={id}>
      <h4 id={id} className="ms-group-title">
        {title}
      </h4>
      {help && <p className="ms-group-help">{help}</p>}
      {children && <div className="ms-group-body">{children}</div>}
    </section>
  );
}

/**
 * An action asked twice: the button, then in its place what it will do with Cancel and the action. Cancel
 * takes the focus, so a second Enter doesn't confirm by accident; Escape still closes Settings.
 */
export function Confirm({
  label,
  question,
  confirmLabel,
  onConfirm,
  danger,
  disabled,
}: {
  label: string;
  question: ReactNode;
  confirmLabel?: string;
  onConfirm: () => Promise<unknown> | unknown;
  danger?: boolean;
  disabled?: boolean;
}) {
  const [asking, setAsking] = useState(false);
  const [working, setWorking] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (asking) cancel.current?.focus();
  }, [asking]);
  if (!asking)
    return (
      <button type="button" ref={opener} className={`ms-button ${danger ? "danger-quiet" : ""}`} disabled={disabled} onClick={() => setAsking(true)}>
        {label}
      </button>
    );
  return (
    // biome-ignore lint/a11y/useSemanticElements: a fieldset's border and legend would fight the row's layout
    <div className={`ms-confirm ${danger ? "danger" : ""}`} role="group" aria-label={label}>
      <span className="ms-confirm-text">{question}</span>
      <span className="ms-actions">
        <button type="button" ref={cancel} className="ms-button" disabled={working} onClick={() => setAsking(false)}>
          Cancel
        </button>
        <button
          type="button"
          className={`ms-button ${danger ? "danger" : "primary"}`}
          disabled={working}
          onClick={async () => {
            setWorking(true);
            try {
              await onConfirm();
            } finally {
              setWorking(false);
              setAsking(false);
            }
          }}
        >
          {working ? "Working…" : (confirmLabel ?? label)}
        </button>
      </span>
    </div>
  );
}

/** Search and a provider filter, above a list. */
export function Filters({
  query,
  onQuery,
  provider,
  onProvider,
  providers,
  placeholder,
}: {
  query: string;
  onQuery: (q: string) => void;
  provider: string;
  onProvider: (p: string) => void;
  providers: string[];
  placeholder: string;
}) {
  return (
    // biome-ignore lint/a11y/useSemanticElements: the <search> element isn't in React's DOM types yet
    <div className="ms-filters" role="search">
      <input
        type="search"
        className="ms-input ms-search"
        placeholder={placeholder}
        aria-label={placeholder}
        value={query}
        onChange={(e) => onQuery(e.target.value)}
      />
      <select className="ms-input" aria-label="Filter by agent" value={provider} onChange={(e) => onProvider(e.target.value)}>
        <option value="">All agents</option>
        {providers.map((p) => (
          <option key={p} value={p}>
            {providerName(p)}
          </option>
        ))}
      </select>
    </div>
  );
}

/** A session named by "<agent>:<id>", resolved through the workbench's session list. */
export interface SessionRef {
  key: string;
  agent: string;
  sessionId: string;
  title: string | null;
  /** In the session list now. A session that ended long ago, or is hidden (a Codex review thread, an archived chat), isn't. */
  found: boolean;
  state?: Session["state"];
}

export function resolveSession(key: string, sessions: Map<string, Session>): SessionRef {
  const at = key.indexOf(":");
  const agent = at > 0 ? key.slice(0, at) : key;
  const sessionId = at > 0 ? key.slice(at + 1) : "";
  const s = sessions.get(key);
  return { key, agent, sessionId, title: s?.title ?? null, found: !!s, state: s?.state };
}

export const sessionTitle = (r: SessionRef) => (r.found ? r.title || "Untitled session" : "Unknown session");

/** A session as people read it: its agent's mark, its title and its agent; not its id. */
export function SessionIdentity({ who }: { who: SessionRef }) {
  return (
    <span className="ms-id">
      <AgentLogo agent={who.agent} size={18} />
      <span className="ms-id-text">
        <span className={`ms-id-title ${who.found ? "" : "missing"}`} title={sessionTitle(who)}>
          {sessionTitle(who)}
        </span>
        <span className="ms-id-meta">
          {providerName(who.agent)}
          {!who.found && <span className="ms-badge tone-warn">Not found</span>}
          {who.found && who.state === "closed" && <span className="ms-badge">Closed</span>}
        </span>
      </span>
    </span>
  );
}

/** An agent as a whole (every one of its sessions). */
export function AgentIdentity({ agent, note }: { agent: string; note: string }) {
  return (
    <span className="ms-id">
      <AgentLogo agent={agent} size={18} />
      <span className="ms-id-text">
        <span className="ms-id-title">{providerName(agent)}</span>
        <span className="ms-id-meta">{note}</span>
      </span>
    </span>
  );
}

/** The full identifiers behind a row, each with a copy button; closed until asked for. */
export function TechnicalDetails({ rows, note }: { rows: Array<[string, string]>; note?: ReactNode }) {
  return (
    <details className="ms-tech">
      <summary>Details</summary>
      <dl>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              <code title={value}>{value}</code>
              <CopyButton text={value} label="Copy" className="copyable-button" />
            </dd>
          </div>
        ))}
      </dl>
      {note && <p className="ms-tech-note">{note}</p>}
    </details>
  );
}

/** A text field that suggests the sessions in the list (it still takes any "<agent>:<id>"). */
export function SessionPicker({
  id,
  label,
  value,
  onChange,
  sessions,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  sessions: Session[];
}) {
  return (
    <label className="ms-field" htmlFor={id}>
      <span>{label}</span>
      <input
        id={id}
        className="ms-input"
        list={`${id}-list`}
        value={value}
        onChange={(e) => onChange(e.target.value.trim())}
        placeholder="Search sessions, or agent:session id"
      />
      <datalist id={`${id}-list`}>
        {sessions.map((s) => (
          <option key={s.key} value={s.key}>
            {`${s.title || "Untitled session"} · ${providerName(s.agent)}`}
          </option>
        ))}
      </datalist>
    </label>
  );
}

export const SESSION_KEY = /^[\w-]{1,40}:[\w-]{1,128}$/;

export const shortDate = (at: number) => new Date(at).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
