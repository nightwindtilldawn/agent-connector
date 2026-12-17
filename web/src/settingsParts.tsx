// What the Settings pages share beyond the components in ./ui: the header's
// page controls (PageRefresh), filters, how a session or an agent is shown, and
// session keys. Kept free of any one provider: a session is shown by its agent's
// mark and name from the registry, and an agent the registry doesn't know falls back to its id.
import { createContext, useContext, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AGENTS, type Session } from "./api.ts";
import { CopyButton } from "./markdown.tsx";
import { Badge, Disclosure, IconButton, Identity, RefreshIcon, SettingsGroup } from "./ui/index.ts";

/** Where a page's header controls go: the Settings dialog's header, right before Close. Settings provides it. */
export const SettingsHeaderSlot = createContext<HTMLElement | null>(null);

/** Controls a settings page shows in the dialog's header, right before Close. Icon buttons only; a refresh is PageRefresh. */
export function SettingsHeaderActions({ children }: { children: ReactNode }) {
  const slot = useContext(SettingsHeaderSlot);
  return slot ? createPortal(children, slot) : null;
}

/**
 * A page's refresh (docs/ui-components.md, "Page refresh"): one icon button in the Settings header, right before
 * Close, for a page whose state changes outside it. The page reads its state when it opens and passes `busy`
 * while a read runs, the first one included, so the icon turns. `refresh` reads it again and resolves true once
 * the page shows the new state. On a failure it resolves false, and the page keeps what it showed, drafts
 * included, and says why in a danger notice. Screen readers hear `progress` while a read runs, and `done` after
 * a refresh the person asked for.
 */
export function PageRefresh({
  label,
  busy,
  disabled,
  refresh,
  progress,
  done,
}: {
  /** What the button does, as its tooltip and accessible name: "Refresh agent status". */
  label: string;
  busy: boolean;
  /** Not now, for another reason than a read (a save in progress). */
  disabled?: boolean;
  refresh: () => Promise<boolean>;
  progress: string;
  done: string;
}) {
  const [announce, setAnnounce] = useState("");
  return (
    <SettingsHeaderActions>
      <IconButton
        label={label}
        icon={<RefreshIcon />}
        busy={busy}
        spinIcon
        disabled={disabled && !busy}
        onClick={async () => {
          setAnnounce("");
          if (await refresh()) setAnnounce(done);
        }}
      />
      <span className="ui-visually-hidden" role="status">
        {busy ? progress : announce}
      </span>
    </SettingsHeaderActions>
  );
}

/** An agent's name as the user knows it; an unknown (future) agent by its id. */
export const providerName = (agent: string) => AGENTS[agent]?.name ?? agent;

/** The last part of a folder path, for a short name ("C:\\x\\web-app" → "web-app"). */
export const folderName = (path: string) =>
  path
    .replace(/[\\/]+$/, "")
    .split(/[\\/]/)
    .pop() || path;

/** The shared controls these pages are built from (./ui, docs/ui-components.md). */
export { Confirm, NavRow, SettingRow, Switch } from "./ui/index.ts";

/** How a summary or a group reads: something to do (warn), something wrong (danger), done (ok). */
export type Tone = "warn" | "danger" | "ok";
const TONES = { warn: "warning", danger: "danger", ok: "success" } as const;
/** The shared tone for one of these. */
export const uiTone = (tone: Tone | undefined) => (tone ? TONES[tone] : undefined);

/** A titled group of rows, with a short description under its title. */
export function Group({ id, title, help, children, tone }: { id: string; title: string; help?: ReactNode; children?: ReactNode; tone?: Tone }) {
  return (
    <SettingsGroup id={id} title={title} help={help} tone={tone === "warn" ? "warning" : undefined}>
      {children}
    </SettingsGroup>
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
        className="ui-input ms-search"
        placeholder={placeholder}
        aria-label={placeholder}
        value={query}
        onChange={(e) => onQuery(e.target.value)}
      />
      <select className="ui-input" aria-label="Filter by agent" value={provider} onChange={(e) => onProvider(e.target.value)}>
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
    <Identity
      agent={who.agent}
      missing={!who.found}
      title={<span title={sessionTitle(who)}>{sessionTitle(who)}</span>}
      meta={
        <>
          {providerName(who.agent)}
          {!who.found && <Badge tone="warning">Not found</Badge>}
          {who.found && who.state === "closed" && <Badge>Closed</Badge>}
        </>
      }
    />
  );
}

/** An agent as a whole (every one of its sessions). */
export function AgentIdentity({ agent, note }: { agent: string; note: string }) {
  return <Identity agent={agent} title={providerName(agent)} meta={note} />;
}

/** The full identifiers behind a row, each with a copy button; closed until asked for. */
export function TechnicalDetails({ rows, note }: { rows: Array<[string, string]>; note?: ReactNode }) {
  return (
    <Disclosure className="ms-tech" summary="Details">
      <dl>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>
              <code title={value}>{value}</code>
              <CopyButton text={value} label="Copy" className="ui-button ui-button--sm" />
            </dd>
          </div>
        ))}
      </dl>
      {note && <p className="ms-tech-note">{note}</p>}
    </Disclosure>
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
    <label className="ui-field" htmlFor={id}>
      <span className="ui-field-label">{label}</span>
      <input
        id={id}
        className="ui-input"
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
