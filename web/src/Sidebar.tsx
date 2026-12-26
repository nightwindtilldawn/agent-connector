// The left column: one bar per project (projectName(cwd)) holding its
// sessions, and whether only open ones are listed. Bars and sessions can be renamed,
// hidden and reordered; bars fold; the column can be resized or collapsed to a
// rail with flyouts. All of it is this browser's own arrangement, kept in
// localStorage: nothing on disk or in the engine changes. A bar's id stays the
// engine's project name, and a session's its key.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { AGENTS, formatTokens, projectName, timeAgo, type Session } from "./api.ts";
import { SessionTitle } from "./SessionTitle.tsx";
import { ResizeHandle } from "./ResizeHandle.tsx";
import { sortGesture } from "./sortable.ts";
import { AgentLogo } from "./AgentLogo.tsx";
import { counted } from "./words.ts";
import {
  ancestorsOf,
  byStart,
  descendantCount,
  distinctLabels,
  nextShown,
  withDepth,
  pruneTree,
  rowLabel,
  rowState,
  sessionTree,
  withoutSubtrees,
  type RowLabel,
} from "./sessionTree.ts";

// ---- Remembered arrangement ----

interface BarPref {
  name?: string;
  hidden?: boolean;
  folded?: boolean;
  /** Session keys in the order the user put them; sessions not listed (new ones) come first, newest first. */
  order?: string[];
}
interface SessionPref {
  name?: string;
  hidden?: boolean;
  /** Its subordinate sessions (sub-agents) are shown; they're folded until the user opens them. */
  expanded?: boolean;
}
interface Prefs {
  width: number;
  collapsed: boolean;
  order: string[];
  bars: Record<string, BarPref>;
  sessions: Record<string, SessionPref>;
}
const STORE = "agent-connector.sidebar.v1";
export const WIDTH = { min: 200, max: 480, reset: 300, rail: 48, step: 16 };
const clampWidth = (w: number) => Math.round(Math.min(WIDTH.max, Math.max(WIDTH.min, w)));
const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

function loadPrefs(): Prefs {
  const base: Prefs = { width: WIDTH.reset, collapsed: false, order: [], bars: {}, sessions: {} };
  try {
    const v = JSON.parse(localStorage.getItem(STORE) ?? "null");
    if (!isObject(v)) return base;
    return {
      width: typeof v.width === "number" ? clampWidth(v.width) : base.width,
      collapsed: v.collapsed === true,
      order: Array.isArray(v.order) ? v.order.filter((x: unknown) => typeof x === "string") : [],
      bars: isObject(v.bars) ? v.bars : {},
      sessions: isObject(v.sessions) ? v.sessions : {},
    };
  } catch {
    return base;
  }
}

/** Another tab may have changed the device's hidden branches since this window loaded. */
export function archiveChoicesCurrent(sessions: readonly { key: string; archived: boolean }[]) {
  try {
    const raw = localStorage.getItem(STORE);
    const saved = raw === null ? {} : JSON.parse(raw).sessions;
    return isObject(saved) && sessions.every((s) => !!saved[s.key]?.hidden === s.archived);
  } catch {
    return false;
  }
}

export function useSidebarPreferences() {
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  useEffect(() => {
    try {
      localStorage.setItem(STORE, JSON.stringify(prefs));
    } catch {} // storage off: changes last this visit
  }, [prefs]);
  const setBar = useCallback(
    (id: string, change: Partial<BarPref>) => setPrefs((p) => ({ ...p, bars: { ...p.bars, [id]: { ...p.bars[id], ...change } } })),
    [],
  );
  const setSession = useCallback(
    (key: string, change: Partial<SessionPref>) => setPrefs((p) => ({ ...p, sessions: { ...p.sessions, [key]: { ...p.sessions[key], ...change } } })),
    [],
  );
  return { prefs, setPrefs, setBar, setSession };
}

/** `id` moved next to `target` (before or after it) in `order`. */
function moveIn(order: string[], id: string, target: string, before: boolean): string[] {
  if (id === target) return order;
  const rest = order.filter((x) => x !== id);
  const at = rest.indexOf(target);
  if (at < 0) return order;
  rest.splice(before ? at : at + 1, 0, id);
  return rest;
}

/** Sessions in the user's order: unlisted ones (new) first, as the engine sorts them (newest first). */
function inOrder(list: Session[], order?: string[]): Session[] {
  if (!order?.length) return list;
  const at = new Map(order.map((k, i) => [k, i]));
  return [...list.filter((s) => !at.has(s.key)), ...list.filter((s) => at.has(s.key)).sort((a, b) => at.get(a.key)! - at.get(b.key)!)];
}

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
const sel = (key: string) => `[data-key="${CSS.escape(key)}"]`;

// ---- The sliding selection box ----

/** Where `el` sits inside `box`, through any positioned wrappers between them. */
function offsetIn(el: HTMLElement, box: HTMLElement) {
  let top = 0;
  let left = 0;
  let at: HTMLElement | null = el;
  while (at && at !== box) {
    top += at.offsetTop;
    left += at.offsetLeft;
    at = at.offsetParent as HTMLElement | null;
  }
  return { top, left };
}

/**
 * Puts `box` (a rounded, inset highlight) behind the selected row inside
 * `container`. It slides when the selection changes, and moves without
 * sliding when the rows merely shift, or when the user prefers reduced
 * motion. Measured from the layout after every render, so a refresh that
 * moves rows keeps it in place; a render that moved nothing leaves a slide
 * running.
 */
function useSelectionBox(container: RefObject<HTMLElement | null>, box: RefObject<HTMLElement | null>, selected: string | null) {
  const shown = useRef<{ key: string; top: number; left: number; width: number; height: number } | null>(null);
  useLayoutEffect(() => {
    const c = container.current;
    const b = box.current;
    if (!c || !b) return;
    const position = () => {
      const row = selected ? c.querySelector<HTMLElement>(sel(selected)) : null;
      if (!row?.offsetParent) {
        b.style.opacity = "0";
        shown.current = null;
        return;
      }
      const { top, left } = offsetIn(row, c);
      const next = { key: selected!, top, left, width: row.offsetWidth, height: row.offsetHeight };
      const was = shown.current;
      if (was && was.key === next.key && was.top === top && was.left === left && was.width === next.width && was.height === next.height) return;
      const slide = was !== null && was.key !== selected && !reducedMotion();
      b.style.transition = slide ? "transform 180ms ease-out, height 180ms ease-out" : "none";
      b.style.transform = `translate(${left}px, ${top}px)`;
      b.style.width = `${next.width}px`;
      b.style.height = `${next.height}px`;
      b.style.opacity = "1";
      shown.current = next;
    };
    position();
    // The pane may have been hidden during this render. Measure again once
    // the native drawer is visible, or its grid column changes size.
    const observer = new ResizeObserver(position);
    observer.observe(c);
    return () => observer.disconnect();
  });
}

// ---- Rename and hide a bar or archive a session ----

function ItemMenu({ label, onRename, onHide, session }: { label: string; onRename: () => void; onHide: () => void; session?: boolean }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    menu.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const outside = (e: PointerEvent) => {
      if (!menu.current?.contains(e.target as Node) && !button.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const keys = (e: ReactKeyboardEvent) => {
    e.stopPropagation();
    const items = [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]") ?? [])];
    const at = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      items[(at + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setOpen(false);
      button.current?.focus();
    } else if (e.key === "Tab") setOpen(false);
  };
  const pick = (action: () => void) => {
    setOpen(false);
    action();
  };
  return (
    <span className={`item-menu ${open ? "open" : ""}`}>
      <button
        type="button"
        ref={button}
        className="item-menu-button"
        aria-label={`Actions for ${label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
      >
        ⋯
      </button>
      {open && (
        <div ref={menu} className="item-menu-list" role="menu" aria-label={`Actions for ${label}`} onKeyDown={keys}>
          <button type="button" role="menuitem" onClick={() => pick(onRename)}>
            Rename
          </button>
          <button type="button" role="menuitem" onClick={() => pick(onHide)}>
            {session ? "Archive session" : "Hide bar"}
          </button>
        </div>
      )}
    </span>
  );
}

// ---- The rename field ----

function RenameField({ initial, label, onDone }: { initial: string; label: string; onDone: (name: string | null) => void }) {
  const [value, setValue] = useState(initial);
  const done = useRef(false);
  const finish = (name: string | null) => {
    if (done.current) return;
    done.current = true;
    onDone(name);
  };
  return (
    <input
      className="rename"
      aria-label={label}
      autoFocus
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onFocus={(e) => e.target.select()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter")
          finish(value.trim() || null); // empty: the old name stays
        else if (e.key === "Escape") {
          e.preventDefault();
          finish(null);
        }
      }}
      onBlur={() => finish(value.trim() || null)}
    />
  );
}

// ---- Rows: one line each; when, which agent and how much are in the tooltip and the details panel ----

interface RowProps {
  s: Session;
  /** What the row reads: its primary label, and what tells it apart. */
  label: RowLabel;
  active: boolean;
  onSelect: () => void;
  onKeyDown?: (e: ReactKeyboardEvent<HTMLButtonElement>) => void;
  /** Rename and delete, in the expanded column (not in flyouts). */
  edit?: {
    renaming: boolean;
    initial: string;
    onRename: () => void;
    onRenamed: (name: string | null) => void;
    onArchive: () => void;
  };
  /** A press that may become a drag within its bar. */
  onPointerDown?: (e: ReactPointerEvent<HTMLDivElement>) => void;
  /** Keep the disclosure column, so rows in one list line up whether or not they have sub-agents. */
  slot?: boolean;
  /** Its sub-agents: the total under it, whether they're shown, how many need the user, and whether the open session is among them. */
  branch?: { total: number; open: boolean; attention: number; holdsCurrent: boolean; controls: string; onToggle: () => void };
  /** A sub-agent: its owner's name, and whether its provider is the owner's (then its mark is smaller). */
  owner?: { name: string; sameProvider: boolean };
  /** Shown only so a sub-agent that matches the filter keeps its place. */
  context?: boolean;
}

function Row({ s, label, active, onSelect, onKeyDown, edit, onPointerDown, slot, branch, owner, context }: RowProps) {
  const renaming = !!edit?.renaming;
  const state = rowState(s.state);
  const provider = AGENTS[s.agent]?.name ?? s.agent;
  const known = !!AGENTS[s.agent];
  const tag = label.tag && !label.primary.includes(label.tag) && !label.secondary?.includes(label.tag) ? label.tag : undefined;
  const text = [label.primary, label.secondary, tag].filter(Boolean).join(" · ");
  const hidden = branch && !branch.open ? branch.attention : 0;
  // Everything the row shows, in words: the accessible name and the first lines of the tooltip.
  const full = [
    text,
    owner ? `${provider} sub-agent of ${owner.name}` : provider,
    state.label,
    branch && `${counted(branch.total, "sub-agent session")} in total`,
    hidden > 0 && `${counted(hidden, "sub-agent")} below need${hidden === 1 ? "s" : ""} you`,
    branch?.holdsCurrent && !branch.open && "contains the open session",
    context && "shown for its sub-agents",
  ]
    .filter(Boolean)
    .join(", ");
  const tip = [
    full,
    `${timeAgo(s.updatedAt)} · ${AGENTS[s.agent]?.tokens === false ? "Token usage unavailable" : `${formatTokens(s.tokens.total)} tokens`}`,
  ].join("\n");
  // The mark's dot says running or idle; needing the user gets words instead, and an unknown state a "?".
  const dot = state.kind === "running" || state.kind === "idle" ? state.kind : undefined;
  const mark = <AgentLogo agent={s.agent} size={owner?.sameProvider ? 14 : 18} status={dot} label={provider} />;
  const classes = ["row-wrap", active && "active", branch?.holdsCurrent && !branch.open && "holds-current", owner && "sub", context && "context"];
  return (
    <div data-key={s.key} className={classes.filter(Boolean).join(" ")} onPointerDown={renaming ? undefined : onPointerDown}>
      {onPointerDown && !renaming && (
        <span className="grip" aria-hidden="true">
          ⠿
        </span>
      )}
      {branch ? (
        <button
          type="button"
          className="disclosure"
          aria-expanded={branch.open}
          aria-controls={branch.open ? branch.controls : undefined}
          aria-label={`${branch.open ? "Collapse" : "Expand"} ${text}: ${counted(branch.total, "sub-agent session")}${branch.holdsCurrent && !branch.open ? ", contains the open session" : ""}`}
          title={`${branch.open ? "Hide" : "Show"} ${counted(branch.total, "sub-agent session")}`}
          data-no-drag
          onClick={branch.onToggle}
        >
          <span className="chev" aria-hidden="true">
            ▸
          </span>
        </button>
      ) : (
        slot && <span className="disclosure-slot" aria-hidden="true" />
      )}
      {renaming ? (
        <div className="row renaming">
          {mark}
          <RenameField initial={edit!.initial} label="Session name" onDone={edit!.onRenamed} />
        </div>
      ) : (
        <button
          type="button"
          className={`row ${active ? "active" : ""}`}
          aria-current={active ? "true" : undefined}
          aria-label={full}
          aria-keyshortcuts={onPointerDown ? "Alt+ArrowUp Alt+ArrowDown" : undefined}
          title={tip}
          onClick={onSelect}
          onKeyDown={onKeyDown}
        >
          {mark}
          <span className="row-title">
            <SessionTitle className="row-primary" title={label.primary} cue={label.tag} />
            {label.secondary && <SessionTitle className="row-secondary" title={label.secondary} cue={label.tag} />}
            {tag && <span className="row-tag">{tag}</span>}
            {/* A provider the registry doesn't know: its neutral mark, and its name in words. */}
            {!known && <span className="row-provider">{s.agent}</span>}
          </span>
          {state.kind === "unknown" && (
            <span className="state-unknown" aria-hidden="true">
              ?
            </span>
          )}
          {state.kind === "attention" && (
            <span className="attention-pill" aria-hidden="true">
              Needs you
            </span>
          )}
          {hidden > 0 && (
            <span className="attention-pill summary" aria-hidden="true">
              <span className="attention-icon">!</span>
              {hidden}
            </span>
          )}
          {branch && (
            <span className="sub-total" aria-hidden="true">
              <svg viewBox="0 0 12 12" width="10" height="10" aria-hidden="true">
                <path d="M3 3.5v6h4M3 6h4" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
                <circle cx="3" cy="2.5" r="1.6" fill="currentColor" />
                <circle cx="9" cy="6" r="1.6" fill="currentColor" />
                <circle cx="9" cy="9.5" r="1.6" fill="currentColor" />
              </svg>
              {branch.total}
            </span>
          )}
        </button>
      )}
      {edit && !renaming && <ItemMenu session label={text} onRename={edit.onRename} onHide={edit.onArchive} />}
    </div>
  );
}

// ---- The column ----

interface Bar {
  id: string;
  name: string;
  sessions: Session[];
  agents: string[];
  folded: boolean;
}

export function Sidebar({
  arrangement,
  drawer = false,
  maxWidth = WIDTH.max,
  sessions,
  onlyOpen,
  setOnlyOpen,
  selected,
  onSelect,
}: {
  arrangement: ReturnType<typeof useSidebarPreferences>;
  drawer?: boolean;
  maxWidth?: number;
  sessions: Session[];
  onlyOpen: boolean;
  setOnlyOpen: (v: boolean) => void;
  selected: string | null;
  onSelect: (key: string | null, replace?: boolean) => void;
}) {
  const { prefs, setPrefs, setBar, setSession } = arrangement;
  // A row's words: the user's name for it, else a sub-agent's task, else its title; a sub-agent's nickname follows.
  const labelOf = useCallback((s: Session) => rowLabel(s, prefs.sessions[s.key]?.name), [prefs.sessions]);
  const nameOf = useCallback(
    (s: Session) => {
      const l = labelOf(s);
      return [l.primary, l.secondary].filter(Boolean).join(" · ");
    },
    [labelOf],
  );

  // Said to screen readers: picking up, moving and dropping.
  const [said, setSaid] = useState("");
  const announce = useCallback((text: string) => setSaid(text), []);

  // Sub-agents sit under the session that owns them, in their owner's bar, whatever their own folder.
  const tree = useMemo(() => sessionTree(sessions), [sessions]);
  const byKey = useMemo(() => new Map(sessions.map((s) => [s.key, s])), [sessions]);
  const ownersOf = useCallback((key: string) => ancestorsOf(tree, key), [tree]);
  const barIdOf = useCallback(
    (s: Session) => {
      const top = ownersOf(s.key).at(-1);
      return projectName((top ? byKey.get(top) : undefined)?.cwd ?? s.cwd);
    },
    [ownersOf, byKey],
  );

  // Every project the engine knows, newest first, whatever the filter, and each one's top-level sessions.
  const all = useMemo(() => {
    const byBar = new Map<string, Session[]>();
    for (const s of tree.roots) {
      const id = projectName(s.cwd);
      byBar.set(id, [...(byBar.get(id) ?? []), s]);
    }
    return byBar;
  }, [tree]);
  const known = useMemo(() => [...all.keys()], [all]);
  // What's shown: hiding a session hides its sub-agents; the filter keeps an owner while a sub-agent of it shows.
  // Sub-agents keep the order they were started in, so a row stays put as updates arrive.
  const shown = useMemo(() => {
    const t = pruneTree(
      withoutSubtrees(tree, (s) => !!prefs.sessions[s.key]?.hidden),
      (s) => !onlyOpen || s.state !== "closed",
    );
    return { ...t, children: new Map([...t.children].map(([k, list]) => [k, [...list].sort(byStart)])) };
  }, [tree, prefs.sessions, onlyOpen]);

  // New projects join at the end; the order of the others stays as it was.
  useEffect(() => {
    const missing = known.filter((id) => !prefs.order.includes(id));
    if (missing.length) setPrefs((p) => ({ ...p, order: [...p.order, ...missing.filter((id) => !p.order.includes(id))] }));
  }, [known, prefs.order, setPrefs]);

  const visible = useCallback(
    (s: Session) => ![s.key, ...ownersOf(s.key)].some((k) => prefs.sessions[k]?.hidden) && !prefs.bars[barIdOf(s)]?.hidden,
    [prefs.sessions, prefs.bars, ownersOf, barIdOf],
  );

  const bars: Bar[] = useMemo(() => {
    const order = [...prefs.order, ...known.filter((id) => !prefs.order.includes(id))];
    const top = new Set(shown.roots.map((s) => s.key));
    return order
      .filter((id) => all.has(id) && !prefs.bars[id]?.hidden)
      .map((id) => {
        const list = inOrder(all.get(id)!, prefs.bars[id]?.order).filter((s) => top.has(s.key));
        return { id, name: prefs.bars[id]?.name ?? id, sessions: list, agents: [...new Set(list.map((s) => s.agent))], folded: !!prefs.bars[id]?.folded };
      })
      .filter((b) => b.sessions.length);
  }, [all, shown, prefs, known]);

  const barOf = useCallback(
    (key: string | null) => {
      const session = key ? byKey.get(key) : undefined;
      return session ? barIdOf(session) : null;
    },
    [byKey, barIdOf],
  );

  // Keep the same cue in the expanded list and rail, including through filtering and reordering.
  const labels = useMemo(() => distinctLabels(sessions, labelOf), [sessions, labelOf]);

  /** For the rail's flyout: a bar's rows and every sub-agent shown under them, with how deep each sits. */
  const railRows = useCallback((b: Bar) => withDepth(b.sessions, shown.children), [shown]);

  /** A session and the sub-agents shown under it (unfolded), in the order they appear. */
  const rowsUnder = useCallback(
    (s: Session): Session[] => [s, ...(prefs.sessions[s.key]?.expanded ? (shown.children.get(s.key) ?? []).flatMap(rowsUnder) : [])],
    [shown, prefs.sessions],
  );

  // The first session shown, once, when the page opens: the most recent one the user didn't hide.
  const picked = useRef(false);
  useEffect(() => {
    if (picked.current || !sessions.length) return;
    picked.current = true;
    if (selected) return;
    const first = sessions.find(visible);
    if (first) onSelect(first.key, true);
  }, [sessions, selected, visible, onSelect]);

  // A selection made outside the column (the "waiting" jump) opens its bar.
  const ownPick = useRef<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!selected || selected === ownPick.current) return;
    const id = barOf(selected);
    if (!id) return;
    ownPick.current = selected;
    if (id && prefs.bars[id]?.folded) setBar(id, { folded: false });
    // A sub-agent's owners unfold so its row is there.
    for (const owner of ownersOf(selected)) if (!prefs.sessions[owner]?.expanded) setSession(owner, { expanded: true });
    requestAnimationFrame(() => scroller.current?.querySelector(sel(selected))?.scrollIntoView({ block: "nearest" }));
  }, [selected, barOf, prefs.bars, prefs.sessions, setBar, setSession, ownersOf]);
  const choose = useCallback(
    (key: string | null) => {
      ownPick.current = key;
      onSelect(key);
    },
    [onSelect],
  );

  // The grid's first column follows the column's width.
  const width = drawer ? 0 : prefs.collapsed ? WIDTH.rail : Math.min(prefs.width, maxWidth);
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--side-w", `${width}px`);
  }, [width]);

  // ---- Focus that must survive a reorder or a rename ----
  const refocus = useRef<string | null>(null); // a CSS selector
  useLayoutEffect(() => {
    if (!refocus.current) return;
    scroller.current?.querySelector<HTMLElement>(refocus.current)?.focus();
    refocus.current = null;
  });
  const headSel = (id: string) => `[data-bar="${CSS.escape(id)}"] .bar-toggle`;
  const rowSel = (key: string) => `${sel(key)} .row`;

  // ---- Reordering bars ----
  const list = useRef<HTMLDivElement>(null);
  const barOrder = () => [...prefs.order, ...known.filter((x) => !prefs.order.includes(x))];
  const moveBar = (id: string, target: string, before: boolean) => setPrefs((p) => ({ ...p, order: moveIn(barOrder(), id, target, before) }));
  const barName = (id: string) => bars.find((b) => b.id === id)?.name ?? id;
  const headKeys = (bar: Bar) => (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    const at = bars.findIndex((b) => b.id === bar.id);
    const to = at + (e.key === "ArrowUp" ? -1 : 1);
    const next = bars[to];
    if (!next) return;
    refocus.current = headSel(bar.id);
    moveBar(bar.id, next.id, e.key === "ArrowUp");
    announce(`${bar.name} moved to position ${to + 1} of ${bars.length}.`);
  };

  // ---- Reordering sessions within their bar ----
  const moveSession = (barId: string, key: string, target: string, before: boolean) => {
    // The bar's whole list, filtered or not, so the filter never loses a place.
    const order = inOrder(all.get(barId) ?? [], prefs.bars[barId]?.order).map((s) => s.key);
    setBar(barId, { order: moveIn(order, key, target, before) });
  };
  const rowKeys = (bar: Bar, s: Session) => (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    const at = bar.sessions.findIndex((x) => x.key === s.key);
    const to = at + (e.key === "ArrowUp" ? -1 : 1);
    const next = bar.sessions[to];
    if (!next) return;
    refocus.current = rowSel(s.key);
    moveSession(bar.id, s.key, next.key, e.key === "ArrowUp");
    announce(`${nameOf(s)} moved to position ${to + 1} of ${bar.sessions.length}.`);
  };

  // ---- Rename and delete ----
  const [renaming, setRenaming] = useState<string | null>(null); // "bar:<id>" or "session:<key>"
  /** After hiding `gone`, the session to select instead: the next shown, else the one before, else none. */
  const nextAfterHiding = (gone: (s: Session) => boolean) => {
    if (!selected) return undefined;
    const current = byKey.get(selected);
    if (!current || !gone(current)) return undefined;
    const flat = bars.flatMap((b) => (b.folded ? b.sessions : b.sessions.flatMap(rowsUnder)));
    return nextShown(flat, [selected, ...ownersOf(selected)], gone);
  };
  // Hiding is undoable, so it happens at once and offers Undo (no confirm box).
  const [toast, setToast] = useState<{ id: number; text: string; detail: string; undo: () => void } | null>(null);
  const closeToast = useCallback(() => setToast(null), []);
  const hideBar = (bar: Bar) => {
    const was = selected;
    const next = nextAfterHiding((s) => barIdOf(s) === bar.id);
    if (next !== undefined) choose(next);
    setBar(bar.id, { hidden: true });
    const n = bar.sessions.length;
    setToast({
      id: Date.now(),
      text: `Hidden "${bar.name}"`,
      detail: `Its ${n} session${n === 1 ? "" : "s"} aren't deleted.`,
      undo: () => {
        setBar(bar.id, { hidden: false });
        if (next !== undefined) choose(was);
      },
    });
  };
  const hideSession = (s: Session) => {
    const was = selected;
    const next = nextAfterHiding((x) => x.key === s.key || ownersOf(x.key).includes(s.key));
    if (next !== undefined) choose(next);
    setSession(s.key, { hidden: true });
    setToast({
      id: Date.now(),
      text: `Archived "${nameOf(s)}"`,
      detail: shown.children.has(s.key) ? "The conversation isn't deleted. Its sub-agents are hidden with it." : "The conversation isn't deleted.",
      undo: () => {
        setSession(s.key, { hidden: false });
        if (next !== undefined) choose(was);
      },
    });
  };
  const undoToast = toast && (
    <UndoToast
      key={toast.id}
      text={toast.text}
      detail={toast.detail}
      onUndo={() => {
        toast.undo();
        setToast(null);
      }}
      onClose={closeToast}
    />
  );
  const hiddenBars = Object.entries(prefs.bars).filter(([, b]) => b.hidden);
  const hiddenSessions = Object.entries(prefs.sessions)
    .filter(([, p]) => p.hidden)
    .map(([key, p]) => {
      const s = byKey.get(key);
      return { key, name: s ? nameOf(s) : (p.name ?? "Untitled session") };
    });
  const unavailable = hiddenSessions.filter((s) => !byKey.has(s.key)).length;
  const hiddenCount = hiddenBars.length + hiddenSessions.length - unavailable;
  const hiddenLabel = hiddenBars.length ? (hiddenSessions.length ? "Hidden and archived" : "Hidden bars") : "Archived sessions";

  /**
   * A session's row and, unfolded, its sub-agents' rows beneath it, indented, to any depth. Only top-level rows
   * are reordered (sub-agents keep the order they were started in); a row drags with its sub-agents. Unfolding
   * and opening are separate controls: the disclosure on the leading edge, and the row itself.
   */
  const node = (bar: Bar, s: Session, top: boolean, slot: boolean, owner?: Session): ReactNode => {
    const kids = shown.children.get(s.key) ?? [];
    const open = !!prefs.sessions[s.key]?.expanded;
    const label = labels.get(s.key) ?? labelOf(s);
    const subtree = `subagents-${s.key}`;
    const kidsSlot = kids.some((k) => (shown.children.get(k.key)?.length ?? 0) > 0);
    const under = (key: string, test: (x: Session) => boolean): number =>
      (shown.children.get(key) ?? []).reduce((n, c) => n + (test(c) ? 1 : 0) + under(c.key, test), 0);
    return (
      <div key={s.key} className="session-node" data-sort-id={top ? s.key : undefined}>
        <Row
          s={s}
          label={label}
          active={s.key === selected}
          onSelect={() => choose(s.key)}
          onKeyDown={top ? rowKeys(bar, s) : undefined}
          onPointerDown={
            top
              ? (e) =>
                  sortGesture(e, s.key, {
                    container: e.currentTarget.closest("section.bar"),
                    items: ":scope > .session-node",
                    scroller: scroller.current,
                    label: (key) => nameOf(bar.sessions.find((x) => x.key === key) ?? s),
                    onMove: (key, target, before) => moveSession(bar.id, key, target, before),
                    announce,
                  })
              : undefined
          }
          slot={slot}
          branch={
            kids.length
              ? {
                  total: descendantCount(tree, s.key),
                  open,
                  attention: under(s.key, (x) => x.state === "waiting"),
                  holdsCurrent: !!selected && ownersOf(selected).includes(s.key),
                  controls: subtree,
                  onToggle: () => setSession(s.key, { expanded: !open }),
                }
              : undefined
          }
          owner={owner && { name: nameOf(owner), sameProvider: owner.agent === s.agent }}
          context={onlyOpen && s.state === "closed"}
          edit={{
            renaming: renaming === `session:${s.key}`,
            initial: label.primary,
            onRename: () => setRenaming(`session:${s.key}`),
            onRenamed: (name) => {
              setRenaming(null);
              if (name) setSession(s.key, { name: name === rowLabel(s).primary ? undefined : name });
              refocus.current = rowSel(s.key);
            },
            onArchive: () => hideSession(s),
          }}
        />
        {open && kids.length > 0 && (
          <div className="subtree" id={subtree} role="group" aria-label={`Sub-agents of ${nameOf(s)}`}>
            {kids.map((k) => node(bar, k, false, kidsSlot, s))}
          </div>
        )}
      </div>
    );
  };

  // ---- The sliding selection box (expanded column) ----
  const box = useRef<HTMLSpanElement>(null);
  useSelectionBox(list, box, selected);

  const toggle = (
    <button
      type="button"
      className="side-toggle"
      aria-label={prefs.collapsed ? "Expand sidebar" : "Collapse sidebar"}
      aria-expanded={!prefs.collapsed}
      title={prefs.collapsed ? "Expand sidebar" : "Collapse sidebar"}
      onClick={() => setPrefs((p) => ({ ...p, collapsed: !p.collapsed }))}
    >
      {prefs.collapsed ? "»" : "«"}
    </button>
  );
  const live = (
    <div className="sr-only" aria-live="assertive" aria-atomic="true">
      {said}
    </div>
  );

  if (prefs.collapsed && !drawer) {
    return (
      <nav className="sidebar rail" aria-label="Sessions">
        <div className="side-head">{toggle}</div>
        <Rail bars={bars} rowsOf={railRows} labelOf={(s) => labels.get(s.key) ?? labelOf(s)} selected={selected} onSelect={choose} />
        {live}
        {undoToast}
      </nav>
    );
  }

  return (
    <nav className="sidebar" aria-label="Sessions">
      <div className="side-head">
        <label className="filter">
          <input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} /> Open sessions only
        </label>
        {!drawer && toggle}
      </div>
      <div className="side-scroll" ref={scroller}>
        {bars.length === 0 && <p className="muted pad">No sessions found yet.</p>}
        <div className="bars" ref={list}>
          <span className="selection-box" ref={box} aria-hidden="true" />
          {bars.map((bar) => (
            <section key={bar.id} data-bar={bar.id} data-sort-id={bar.id} className="bar">
              <div
                className="bar-head"
                onPointerDown={(e) =>
                  renaming !== `bar:${bar.id}` &&
                  sortGesture(e, bar.id, {
                    container: list.current,
                    items: ":scope > section.bar",
                    scroller: scroller.current,
                    label: barName,
                    onMove: moveBar,
                    announce,
                  })
                }
              >
                <span className="grip" aria-hidden="true">
                  ⠿
                </span>
                {renaming === `bar:${bar.id}` ? (
                  <RenameField
                    initial={bar.name}
                    label="Bar name"
                    onDone={(name) => {
                      setRenaming(null);
                      if (name) setBar(bar.id, { name: name === bar.id ? undefined : name });
                      refocus.current = headSel(bar.id);
                    }}
                  />
                ) : (
                  <button
                    type="button"
                    className="bar-toggle"
                    aria-expanded={!bar.folded}
                    aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                    title={bar.name === bar.id ? bar.id : `${bar.name} (${bar.id})`}
                    onClick={() => setBar(bar.id, { folded: !bar.folded })}
                    onKeyDown={headKeys(bar)}
                  >
                    <span className="chev" aria-hidden="true">
                      ▸
                    </span>
                    <span className="bar-name">{bar.name}</span>
                    <span className="bar-count" aria-label={`${bar.sessions.length} sessions`}>
                      {bar.sessions.length}
                    </span>
                  </button>
                )}
                {renaming !== `bar:${bar.id}` && <ItemMenu label={bar.name} onRename={() => setRenaming(`bar:${bar.id}`)} onHide={() => hideBar(bar)} />}
              </div>
              {!bar.folded &&
                bar.sessions.map((s) =>
                  node(
                    bar,
                    s,
                    true,
                    bar.sessions.some((x) => shown.children.has(x.key)),
                  ),
                )}
            </section>
          ))}
        </div>
        {(hiddenCount > 0 || unavailable > 0) && (
          <details className="hidden-items">
            <summary>
              {hiddenLabel} ({hiddenCount}){unavailable > 0 && ` · ${unavailable} unavailable`}
            </summary>
            {hiddenBars.length > 0 && <h4>Bars</h4>}
            <ul>
              {hiddenBars.map(([id, b]) => (
                <li key={id}>
                  <span className="bar-name" title={id}>
                    {b.name ?? id}
                  </span>
                  <button type="button" className="link" onClick={() => setBar(id, { hidden: false })} aria-label={`Restore bar ${b.name ?? id}`}>
                    Restore
                  </button>
                </li>
              ))}
            </ul>
            {hiddenSessions.length > 0 && <h4>Sessions</h4>}
            <ul>
              {hiddenSessions.map(({ key, name }) => (
                <li key={key}>
                  <span className="bar-name" title={key}>
                    {name}
                    {!byKey.has(key) && " · Unavailable"}
                  </span>
                  <button type="button" className="link" onClick={() => setSession(key, { hidden: false })} aria-label={`Restore session ${name}`}>
                    Restore
                  </button>
                </li>
              ))}
            </ul>
          </details>
        )}
      </div>
      {!drawer && (
        <ResizeHandle
          width={width}
          bounds={{ ...WIDTH, max: Math.min(WIDTH.max, maxWidth) }}
          onReset={() => setPrefs((p) => ({ ...p, width: WIDTH.reset }))}
          onWidth={(w) => {
            const next = Math.min(maxWidth, clampWidth(w));
            if (next !== width) setPrefs((p) => ({ ...p, width: next }));
          }}
        />
      )}
      {live}
      {undoToast}
    </nav>
  );
}

// ---- Undo hiding a bar or archiving a session ----

/**
 * A short notice after a hide, with Undo. It goes after 8 seconds, waits while
 * the pointer or focus is on it, and is announced politely to screen readers.
 */
function UndoToast({ text, detail, onUndo, onClose }: { text: string; detail: string; onUndo: () => void; onClose: () => void }) {
  const [held, setHeld] = useState(false);
  useEffect(() => {
    if (held) return;
    const t = window.setTimeout(onClose, 8000);
    return () => clearTimeout(t);
  }, [held, onClose]);
  return (
    <div
      className="undo-toast"
      role="status"
      aria-live="polite"
      onMouseEnter={() => setHeld(true)}
      onMouseLeave={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={() => setHeld(false)}
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          onClose();
        }
      }}
    >
      <span className="undo-text">
        <strong>{text}</strong>
        <span>{detail}</span>
      </span>
      <button type="button" className="undo-button" onClick={onUndo}>
        Undo
      </button>
      <button type="button" className="undo-close" onClick={onClose} aria-label="Dismiss">
        ✕
      </button>
    </div>
  );
}

// ---- The rail and its flyouts ----

function Rail({
  bars,
  rowsOf,
  labelOf,
  selected,
  onSelect,
}: {
  bars: Bar[];
  /** A bar's rows with the sub-agents shown under them: the flyout has no disclosures, so it lists them all. */
  rowsOf: (b: Bar) => { s: Session; depth: number }[];
  labelOf: (s: Session) => RowLabel;
  selected: string | null;
  onSelect: (key: string) => void;
}) {
  const [open, setOpen] = useState<{ id: string; top: number; left: number } | null>(null);
  const icons = useRef(new Map<string, HTMLButtonElement>());
  const flyout = useRef<HTMLDivElement>(null);
  const closeTimer = useRef<number | undefined>(undefined);
  const focusInto = useRef(false);
  /** The icon focus went back to on Escape: that focus doesn't reopen its flyout. */
  const quiet = useRef<string | null>(null);

  const show = (id: string) => {
    clearTimeout(closeTimer.current);
    const r = icons.current.get(id)?.getBoundingClientRect();
    if (r) setOpen((o) => (o?.id === id ? o : { id, top: r.top, left: r.right + 4 }));
  };
  const closeSoon = () => {
    clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => setOpen(null), 150);
  };
  const close = (refocus: boolean) => {
    clearTimeout(closeTimer.current);
    const id = open?.id;
    setOpen(null);
    if (refocus && id) {
      quiet.current = id;
      icons.current.get(id)?.focus();
    }
  };
  useEffect(() => () => clearTimeout(closeTimer.current), []);

  // Click outside closes; a bar that went away closes its flyout.
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => {
      const t = e.target as Node;
      if (flyout.current?.contains(t) || icons.current.get(open.id)?.contains(t)) return;
      setOpen(null);
    };
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);
  const bar = open ? bars.find((b) => b.id === open.id) : undefined;
  useEffect(() => {
    if (open && !bar) setOpen(null);
  }, [open, bar]);

  // Enter or ArrowRight moves focus into the flyout: the selected row, else the first.
  useLayoutEffect(() => {
    if (!open || !focusInto.current) return;
    focusInto.current = false;
    const rows = [...(flyout.current?.querySelectorAll<HTMLElement>(".row") ?? [])];
    (rows.find((r) => r.closest<HTMLElement>("[data-key]")?.dataset.key === selected) ?? rows[0])?.focus();
  });

  const leavesBoth = (e: ReactFocusEvent) => {
    const to = e.relatedTarget as Node | null;
    if (!to) return; // focus went nowhere focusable: the outside click handles it
    if (flyout.current?.contains(to) || (open && icons.current.get(open.id)?.contains(to))) return;
    if ([...icons.current.values()].some((icon) => icon.contains(to))) return; // the next icon opens its own
    setOpen(null);
  };

  const rowKeys = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    const rows = [...(flyout.current?.querySelectorAll<HTMLElement>(".row") ?? [])];
    const at = rows.indexOf(e.currentTarget);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      rows[Math.min(rows.length - 1, Math.max(0, at + (e.key === "ArrowDown" ? 1 : -1)))]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      rows[e.key === "Home" ? 0 : rows.length - 1]?.focus();
    }
  };

  const list = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLSpanElement>(null);
  useSelectionBox(list, box, selected);

  return (
    <div className="rail-icons" role="list">
      {bars.map((b) => {
        const hasSelected = rowsOf(b).some((r) => r.s.key === selected);
        const single = b.agents.length === 1 ? AGENTS[b.agents[0]] : undefined;
        return (
          <div role="listitem" key={b.id}>
            <button
              type="button"
              ref={(el) => {
                if (el) icons.current.set(b.id, el);
                else icons.current.delete(b.id);
              }}
              className={`rail-icon ${hasSelected ? "current" : ""}`}
              aria-label={`${b.name}, ${b.sessions.length} session${b.sessions.length === 1 ? "" : "s"}`}
              aria-haspopup="true"
              aria-expanded={open?.id === b.id}
              aria-controls={open?.id === b.id ? "side-flyout" : undefined}
              title={b.name}
              onMouseEnter={() => show(b.id)}
              onMouseLeave={closeSoon}
              onFocus={() => {
                if (quiet.current === b.id) quiet.current = null;
                else show(b.id);
              }}
              onBlur={(e) => {
                quiet.current = null;
                leavesBoth(e);
              }}
              onClick={() => show(b.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === "ArrowRight" || e.key === " ") {
                  e.preventDefault();
                  focusInto.current = true;
                  show(b.id);
                  // Already open: the layout effect won't rerun without a render.
                  if (open?.id === b.id) setOpen({ ...open });
                } else if (e.key === "Escape" && open) {
                  e.preventDefault();
                  setOpen(null);
                }
              }}
            >
              {single ? <AgentLogo agent={b.agents[0]} size={20} /> : <span className="rail-letter">{b.name.trim().charAt(0).toUpperCase() || "?"}</span>}
            </button>
          </div>
        );
      })}
      {open && bar && (
        <div
          id="side-flyout"
          ref={flyout}
          className="flyout"
          role="dialog"
          aria-label={bar.name}
          style={{ top: open.top, left: open.left, maxHeight: `calc(100vh - ${Math.round(open.top)}px - 8px)` }}
          onMouseEnter={() => clearTimeout(closeTimer.current)}
          onMouseLeave={closeSoon}
          onBlur={leavesBoth}
          onKeyDown={(e) => {
            if (e.key === "Escape" || e.key === "ArrowLeft") {
              e.preventDefault();
              close(true);
            }
          }}
        >
          <div className="flyout-title">
            <span className="bar-name">{bar.name}</span>
            <span className="bar-count">{bar.sessions.length}</span>
          </div>
          <div className="flyout-rows" ref={list}>
            <span className="selection-box" ref={box} aria-hidden="true" />
            {rowsOf(bar).map(({ s, depth }) =>
              depth ? (
                <div key={s.key} className="flyout-sub" style={{ "--depth": depth } as CSSProperties}>
                  <Row s={s} label={labelOf(s)} active={s.key === selected} onSelect={() => onSelect(s.key)} onKeyDown={rowKeys} />
                </div>
              ) : (
                <Row key={s.key} s={s} label={labelOf(s)} active={s.key === selected} onSelect={() => onSelect(s.key)} onKeyDown={rowKeys} />
              ),
            )}
          </div>
        </div>
      )}
    </div>
  );
}
