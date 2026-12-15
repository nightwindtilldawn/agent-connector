// Settings, opened from the gear beside the app's name. A modal dialog with a
// category list on the left (General, Conversations, Notifications, Agents; a new category is
// one entry in SECTIONS) and the chosen category on the right. Escape or the
// backdrop closes it; focus starts inside, stays inside, and goes back to
// where it came from.
//
// The switch shows each hook's own state (On, Off, Update, Can't read).
// Agents: one card per agent, the same layout for each, showing only what
// that agent supports: its state, read from the engine (hooks, trust, plugins),
// "Receive approval requests" where a switch exists, what it can do here, and
// its setup details behind a disclosure. Turning approvals on only routes an
// agent's requests here too; nothing is approved on anyone's behalf.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject, type ReactNode } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { BillingSettings } from "./BillingSettings.tsx";
import { KnowledgeSettings } from "./KnowledgeSettings.tsx";
import type { LauncherView, SessionLimits } from "../../src/api-types.ts";
import { api, messaging, type HookStatus, type Hooks, type Integrations } from "./api.ts";
import { prettyShortcut, shortcutFromKey, type ShortcutStatus } from "./shortcut.ts";
import { setStripPrefs, useStripPrefs, type StripPosition, type StripShowWhen } from "./stripPrefs.ts";
import { setViewPrefs, useViewPrefs, type DisplayMode, type Width } from "./viewPrefs.ts";
import type { StripMode } from "./waiting.ts";

type Theme = "system" | "light" | "dark";
const THEMES: Array<[Theme, string]> = [
  ["system", "System"],
  ["light", "Light"],
  ["dark", "Dark"],
];
const THEME_KEY = "theme";

function readTheme(): Theme {
  try {
    return (localStorage.getItem(THEME_KEY) as Theme) || "system";
  } catch {
    return "system";
  }
}

/** Applies the remembered theme as the page loads, before Settings is ever opened. */
export function useTheme() {
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    if (theme === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(THEME_KEY, theme);
    } catch {} // storage off: the theme lasts this visit
    // In the app, the title bar's controls take the theme the page shows; System follows Windows as it changes.
    const bridge = (window as { agentConnector?: { theme?: { set: (t: "light" | "dark") => void } } }).agentConnector?.theme;
    if (!bridge) return;
    const dark = window.matchMedia("(prefers-color-scheme: dark)");
    const tell = () => bridge.set(theme === "system" ? (dark.matches ? "dark" : "light") : theme);
    tell();
    if (theme !== "system") return;
    dark.addEventListener("change", tell);
    return () => dark.removeEventListener("change", tell);
  }, [theme]);
  return [theme, setTheme] as const;
}

import { MessagingSettings } from "./MessagingSettings.tsx";

/** A subpage inside a Settings section: shown as "Section / Title" in the header, with a back button. */
export interface Subpage {
  title: string;
  back: () => void;
  /** False while the page holds unsaved changes (the page then says so); leaving it is refused. */
  canLeave?: () => boolean;
}

export type SettingsSection = "billing" | "messaging" | "general" | "conversations" | "notifications" | "agents" | "knowledge";
const SECTIONS: Array<[SettingsSection, string]> = [
  ["general", "General"],
  ["conversations", "Conversations"],
  ["notifications", "Notifications"],
  ["agents", "Agents"],
  ["billing", "Usage & Billing"],
  ["messaging", "Messaging"],
  ["knowledge", "Knowledge"],
];

/**
 * The selected category's background and accent bar: one element that slides to the selected tab. Its place
 * and size are read from the tab itself, so they follow the layout (fonts, scaling, the narrow row layout).
 * A change of section moves it with a CSS transition, which picks up from wherever it is when a newer change
 * comes; a change of layout (resizing, scaling) puts it in place at once. Nothing waits for it.
 */
function useNavIndicator(list: RefObject<HTMLDivElement | null>, indicator: RefObject<HTMLSpanElement | null>, open: boolean, section: string) {
  const placed = useRef(false);
  const place = useCallback(
    (animate: boolean) => {
      const bar = indicator.current;
      const tabs = list.current;
      const tab = tabs?.querySelector<HTMLElement>("[role=tab][aria-selected=true]");
      if (!bar || !tab || !tabs) return;
      // Keep the current tab visible when the category list scrolls horizontally.
      if (tab.offsetLeft < tabs.scrollLeft || tab.offsetLeft + tab.offsetWidth > tabs.scrollLeft + tabs.clientWidth)
        tabs.scrollLeft = tab.offsetLeft - (tabs.clientWidth - tab.offsetWidth) / 2;
      // offset* are layout positions within the list, untouched by transforms (the dialog's, or the bar's own).
      const style = `translate(${tab.offsetLeft}px, ${tab.offsetTop}px)`;
      if (!animate || !placed.current) {
        bar.style.transition = "none";
        bar.style.transform = style;
        bar.style.width = `${tab.offsetWidth}px`;
        bar.style.height = `${tab.offsetHeight}px`;
        void bar.offsetWidth; // apply the jump before the transition comes back
        bar.style.transition = "";
        placed.current = true;
        bar.dataset.ready = "";
        return;
      }
      bar.style.transform = style;
      bar.style.width = `${tab.offsetWidth}px`;
      bar.style.height = `${tab.offsetHeight}px`;
    },
    [list, indicator],
  );
  useLayoutEffect(() => {
    if (!open) {
      placed.current = false;
      return;
    }
    place(true);
  }, [open, section, place]);
  useEffect(() => {
    if (!open || !list.current) return;
    // The list resized (window, scaling, the narrow layout): jump. Only a tab resized (the selected one turns
    // bold in the row layout): keep moving towards it.
    const box = list.current;
    let size = "";
    const watch = new ResizeObserver(() => {
      const now = `${box.clientWidth}x${box.clientHeight}`;
      place(now === size);
      size = now;
    });
    watch.observe(box);
    for (const tab of box.querySelectorAll("[role=tab]")) watch.observe(tab);
    return () => watch.disconnect();
  }, [open, place, list]);
}

export function SettingsDialog({
  open,
  onClose,
  section,
  onSection,
  onOpenSession,
  changes,
  theme,
  setTheme,
  hooks,
  setHooks,
}: {
  open: boolean;
  onClose: () => void;
  section: SettingsSection;
  onOpenSession: (key: string) => void;
  onSection: (s: SettingsSection) => void;
  changes: EventTarget;
  theme: Theme;
  setTheme: (t: Theme) => void;
  hooks: Hooks | null;
  setHooks: (h: Hooks) => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const tabList = useRef<HTMLDivElement>(null);
  const indicator = useRef<HTMLSpanElement>(null);
  useNavIndicator(tabList, indicator, open, section);
  // A section's subpage (Messaging's Session pairs, …): its title and the way back, shown in the fixed header.
  const [sub, setSub] = useState<Subpage | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new section starts at its own top level
  useEffect(() => setSub(null), [section]);
  // Switching section or closing waits for a subpage with unsaved changes, as its back button does.
  const subRef = useRef(sub);
  subRef.current = sub;
  const mayLeave = useCallback(() => subRef.current?.canLeave?.() ?? true, []);
  const close = useCallback(() => {
    if (mayLeave()) onClose();
  }, [mayLeave, onClose]);
  const choose = (s: SettingsSection) => {
    if (s !== section && mayLeave()) onSection(s);
  };
  // A subpage's title takes the focus when it opens, so the keyboard and screen readers follow the page.
  const subHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (sub?.title) subHeading.current?.focus();
  }, [sub?.title]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each page starts scrolled to the top
  useEffect(() => {
    if (panel.current) panel.current.scrollTop = 0;
  }, [section, sub?.title]);
  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement;
    dialog.current?.querySelector<HTMLElement>("[role=tab][aria-selected=true]")?.focus();
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      } else if (e.key === "Tab" && dialog.current) {
        // Keep Tab inside the dialog.
        const items = [
          ...dialog.current.querySelectorAll<HTMLElement>(
            "a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), summary, [tabindex='0']",
          ),
        ].filter((el) => el.tabIndex >= 0 && el.offsetParent !== null);
        if (!items.length) return;
        const first = items[0];
        const last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) {
          e.preventDefault();
          last.focus();
        } else if (!e.shiftKey && document.activeElement === last) {
          e.preventDefault();
          first.focus();
        }
      }
    };
    document.addEventListener("keydown", keys);
    return () => {
      document.removeEventListener("keydown", keys);
      (opener.current as HTMLElement | null)?.focus?.();
    };
  }, [open, close]);
  if (!open) return null;
  // Up/Down (and Home/End) move between categories, as in a list of tabs.
  const navKeys = (e: ReactKeyboardEvent) => {
    const at = SECTIONS.findIndex(([s]) => s === section);
    const to =
      e.key === "ArrowDown"
        ? (at + 1) % SECTIONS.length
        : e.key === "ArrowUp"
          ? (at + SECTIONS.length - 1) % SECTIONS.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? SECTIONS.length - 1
              : -1;
    if (to < 0) return;
    e.preventDefault();
    if (!mayLeave()) return;
    onSection(SECTIONS[to][0]);
    requestAnimationFrame(() => dialog.current?.querySelector<HTMLElement>(`#settings-tab-${SECTIONS[to][0]}`)?.focus());
  };
  const title = SECTIONS.find(([s]) => s === section)?.[1] ?? "";
  return (
    <div className="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal settings" role="dialog" aria-modal="true" aria-labelledby="settings-title" ref={dialog}>
        <nav className="settings-nav" aria-label="Settings categories">
          <h2 id="settings-title">Settings</h2>
          <div role="tablist" aria-orientation="vertical" onKeyDown={navKeys} ref={tabList}>
            <span className="settings-nav-indicator" ref={indicator} aria-hidden="true" />
            {SECTIONS.map(([value, label]) => (
              <button
                key={value}
                id={`settings-tab-${value}`}
                role="tab"
                aria-selected={section === value}
                aria-controls="settings-panel"
                tabIndex={section === value ? 0 : -1}
                className={section === value ? "on" : ""}
                onClick={() => choose(value)}
              >
                {label}
              </button>
            ))}
          </div>
        </nav>
        <div className="settings-main">
          <div className="settings-head">
            {sub ? (
              <div className="settings-crumbs">
                <button type="button" className="settings-back" onClick={sub.back} aria-label={`Back to ${title}`} title={`Back to ${title}`}>
                  <span aria-hidden="true">‹</span>
                </button>
                <span className="settings-crumb-parent">{title}</span>
                <span className="settings-crumb-sep" aria-hidden="true">
                  /
                </span>
                <h3 ref={subHeading} tabIndex={-1} className="settings-sub-title">
                  {sub.title}
                </h3>
              </div>
            ) : (
              <h3>{title}</h3>
            )}
            <button type="button" className="icon-button" onClick={close} aria-label="Close settings" title="Close">
              ✕
            </button>
          </div>
          <div className="settings-panel" id="settings-panel" role="tabpanel" aria-labelledby={`settings-tab-${section}`} ref={panel}>
            {section === "general" && <General theme={theme} setTheme={setTheme} />}
            {section === "conversations" && <Conversations />}
            {section === "notifications" && <Notifications />}
            {section === "messaging" && <MessagingSettings onSubpage={setSub} />}
            {section === "billing" && <BillingSettings />}
            {section === "knowledge" && <KnowledgeSettings changes={changes} />}
            {section === "agents" && <Agents changes={changes} hooks={hooks} setHooks={setHooks} onOpenSession={onOpenSession} />}
          </div>
        </div>
      </div>
    </div>
  );
}

/** One labeled setting: its name and what it does on the left, its control on the right (or below, `stack`). */
function Row({ label, help, children, stack, id }: { label: ReactNode; help?: ReactNode; children?: ReactNode; stack?: boolean; id?: string }) {
  return (
    <div className={`set-row ${stack ? "stack" : ""}`}>
      <div className="set-text">
        <div className="set-label" id={id}>
          {label}
        </div>
        {help && <div className="set-help">{help}</div>}
      </div>
      {children && <div className="set-control">{children}</div>}
    </div>
  );
}

/** A segmented choice: one of a few options, the chosen one marked. */
function Segmented<T extends string>({
  value,
  options,
  onChange,
  labelledBy,
}: {
  value: T;
  options: Array<[T, string]>;
  onChange: (v: T) => void;
  labelledBy: string;
}) {
  return (
    <div className="segmented" role="radiogroup" aria-labelledby={labelledBy}>
      {options.map(([v, label]) => (
        <button key={v} role="radio" aria-checked={value === v} className={value === v ? "on" : ""} onClick={() => onChange(v)}>
          {label}
        </button>
      ))}
    </div>
  );
}

function General({ theme, setTheme }: { theme: Theme; setTheme: (t: Theme) => void }) {
  return (
    <>
      <Row id="set-appearance" label="Appearance" help="System follows Windows' light or dark setting. Changes apply at once.">
        <Segmented value={theme} options={THEMES} onChange={setTheme} labelledBy="set-appearance" />
      </Row>
      <p className="set-foot">Appearance and conversation settings are saved in this browser.</p>
      <h4 className="set-section">Security</h4>
      <BrowserSignOut />
    </>
  );
}

/** Ends every paired browser's workbench session. The desktop app, agents and approval hooks keep working. */
function BrowserSignOut() {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const signOut = async () => {
    setBusy(true);
    setNotice("");
    try {
      await messaging.post("sign-out-browsers", { confirmed: true });
      setNotice("Browsers signed out.");
    } catch (e) {
      setNotice((e as Error).message);
    } finally {
      setBusy(false);
      setConfirming(false);
    }
  };
  return (
    <Row
      id="set-browsers"
      label="Signed-in browsers"
      help={
        <>
          Sign out every browser paired with this workbench; each needs a fresh sign-in link from the desktop app. The desktop app, agents and approval hooks
          aren't affected.
          {notice && <span role="status"> {notice}</span>}
        </>
      }
    >
      {confirming ? (
        <span className="set-confirm">
          <button type="button" className="set-button" disabled={busy} onClick={signOut}>
            Confirm sign out
          </button>
          <button type="button" className="set-button" disabled={busy} onClick={() => setConfirming(false)}>
            Cancel
          </button>
        </span>
      ) : (
        <button type="button" className="set-button" onClick={() => setConfirming(true)}>
          Sign out browsers
        </button>
      )}
    </Row>
  );
}

const MODES: Array<[DisplayMode, string, string]> = [
  ["default", "Default", "Readable summaries; a finished stretch of work folds into one line you can open."],
  ["compact", "Compact", "The same as Default with tighter spacing, for long coding sessions."],
  ["raw", "Raw logs", "Every tool call on its own, open, with its own name, input and output."],
];
const WIDTHS: Array<[Width, string]> = [
  ["default", "Default"],
  ["wide", "Wide"],
];

/** How conversations are shown (the same data in every mode), and how wide their column is. */
function Conversations() {
  const { mode, width } = useViewPrefs();
  return (
    <>
      <Row id="set-activity" label="Activity display" help="How much of each turn's work the conversation shows." stack>
        <div className="choice-list" role="radiogroup" aria-labelledby="set-activity">
          {MODES.map(([value, label, help]) => (
            <button
              key={value}
              role="radio"
              aria-checked={mode === value}
              className={`choice ${mode === value ? "on" : ""}`}
              onClick={() => setViewPrefs({ mode: value })}
            >
              <span className="choice-mark" aria-hidden="true" />
              <span className="choice-text">
                <span className="choice-label">{label}</span>
                <span className="choice-help">{help}</span>
              </span>
            </button>
          ))}
        </div>
      </Row>
      <Row
        id="set-width"
        label="Conversation width"
        help={`The maximum width of messages, code blocks, activity, and the composer: ${width === "wide" ? "1120px, on a wide window" : "820px, for easy reading"}.`}
      >
        <Segmented value={width} options={WIDTHS} onChange={(v) => setViewPrefs({ width: v })} labelledBy="set-width" />
      </Row>
    </>
  );
}

const SHOW_WHEN: Array<[StripShowWhen, string]> = [
  ["background", "Workbench in the background"],
  ["always", "Always"],
];
const POSITIONS: Array<[StripPosition, string]> = [
  ["top-left", "Top left"],
  ["top-right", "Top right"],
  ["bottom-left", "Bottom left"],
  ["bottom-right", "Bottom right"],
];
const STRIP_MODES: Array<[StripMode, string, string]> = [
  ["adaptive", "Adaptive", "One waiting session as a single row; more as a list of up to five, the rest counted."],
  ["compact", "Compact counter", "A small counter of sessions waiting; open it into the list when you want."],
  ["expanded", "Expanded list", "Always the list with its header, even for one session; still at most five rows."],
];

/**
 * The app's waiting strip (stripPrefs.ts): on or off, when it shows, which
 * corner, and how. Saved like the other display settings and applied at once.
 * Collapsing or expanding the strip by hand holds until you pick a display
 * mode here again.
 */
/** An on/off switch with its state in words, as the strip's own switch. */
function Toggle({ on, labelledBy, onChange }: { on: boolean; labelledBy: string; onChange: () => void }) {
  return (
    <span className="switch-wrap">
      <span className="small muted">{on ? "On" : "Off"}</span>
      <button className={`switch ${on ? "on" : ""}`} role="switch" aria-checked={on} aria-labelledby={labelledBy} onClick={onChange}>
        <span className="knob" />
      </button>
    </span>
  );
}

function Notifications() {
  const prefs = useStripPrefs();
  return (
    <>
      <Row
        id="set-strip"
        label="Desktop waiting strip"
        help="Show sessions that need you outside Agent Connector, above your other windows. Turning it off hides the strip only: nothing waiting is answered or dismissed."
      >
        <span className="switch-wrap">
          <span className="small muted">{prefs.enabled ? "On" : "Off"}</span>
          <button
            className={`switch ${prefs.enabled ? "on" : ""}`}
            role="switch"
            aria-checked={prefs.enabled}
            aria-labelledby="set-strip"
            onClick={() => setStripPrefs({ enabled: !prefs.enabled })}
          >
            <span className="knob" />
          </button>
        </span>
      </Row>
      <fieldset className="set-group" disabled={!prefs.enabled}>
        <Row id="set-strip-when" label="Show when" help="While the workbench is in front, its own top bar already shows what's waiting.">
          <Segmented value={prefs.showWhen} options={SHOW_WHEN} onChange={(v) => setStripPrefs({ showWhen: v })} labelledBy="set-strip-when" />
        </Row>
        <Row id="set-strip-position" label="Screen position" help="A corner of the main screen, inside the taskbar." stack>
          <Segmented value={prefs.position} options={POSITIONS} onChange={(v) => setStripPrefs({ position: v })} labelledBy="set-strip-position" />
        </Row>
        <Row
          id="set-strip-mode"
          label="Display mode"
          help={`How the strip opens.${prefs.manual ? ` You ${prefs.manual} it by hand; picking a mode starts over from that mode.` : ""}`}
          stack
        >
          <div className="choice-list" role="radiogroup" aria-labelledby="set-strip-mode">
            {STRIP_MODES.map(([value, label, help]) => (
              <button
                key={value}
                role="radio"
                aria-checked={prefs.mode === value}
                className={`choice ${prefs.mode === value ? "on" : ""}`}
                onClick={() => setStripPrefs({ mode: value })}
              >
                <span className="choice-mark" aria-hidden="true" />
                <span className="choice-text">
                  <span className="choice-label">{label}</span>
                  <span className="choice-help">{help}</span>
                </span>
              </button>
            ))}
          </div>
        </Row>
        <Row
          id="set-strip-working"
          label="Working sessions"
          help="Also list the sessions at work now, below what's waiting, and show the strip while any are, even with nothing waiting."
        >
          <Toggle on={prefs.showWorking} labelledBy="set-strip-working" onChange={() => setStripPrefs({ showWorking: !prefs.showWorking })} />
        </Row>
        <Row
          id="set-strip-finished"
          label="Finished turns"
          help="List sessions that finished a turn while you were elsewhere, until you open them or dismiss them. Only noticed while the app runs."
        >
          <Toggle on={prefs.showFinished} labelledBy="set-strip-finished" onChange={() => setStripPrefs({ showFinished: !prefs.showFinished })} />
        </Row>
        <Row id="set-strip-limits" label="Plan limits" help="A line at the strip's foot with each plan's fullest limit. It never shows the strip on its own.">
          <Toggle on={prefs.showLimits} labelledBy="set-strip-limits" onChange={() => setStripPrefs({ showLimits: !prefs.showLimits })} />
        </Row>
      </fieldset>
      <ShortcutRow />
      <p className="set-foot">
        The strip and the shortcut are part of the Agent Connector app (start.cmd). It only shows what's waiting, working and finished; you answer in the
        workbench. Saved in this browser, which the app shares.
      </p>
    </>
  );
}

/** What went wrong with a shortcut, in words, and what still works. */
function shortcutProblem(status: ShortcutStatus): string | null {
  if (!status.error) return null;
  const still = status.accelerator ? ` ${prettyShortcut(status.accelerator)} still works.` : " There's no shortcut now.";
  if (status.error === "taken") return `Windows didn't give Agent Connector ${prettyShortcut(status.tried)}: another app is probably using it.${still}`;
  return `${prettyShortcut(status.tried)} isn't a shortcut Agent Connector can use.${still}`;
}

/**
 * The app's global shortcut: shows the one that works, records a new one, or
 * turns it off. The app keeps the current one until the new one is
 * registered, and says so when Windows refuses it (app/shortcut.mjs).
 */
function ShortcutRow() {
  const bridge = typeof window !== "undefined" ? window.agentConnector?.shortcut : undefined;
  const [status, setStatus] = useState<ShortcutStatus | null>(null);
  const [recording, setRecording] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    bridge
      ?.get()
      .then((s) => live && setStatus(s))
      .catch(() => {}); // the app didn't answer: shown as unknown
    return () => {
      live = false;
    };
  }, [bridge]);

  const apply = async (accelerator: string | null) => {
    if (!bridge) return;
    setBusy(true);
    try {
      setStatus(await bridge.set(accelerator));
    } finally {
      setBusy(false);
    }
  };

  // While recording, the next full combination is the new shortcut; Escape cancels.
  useEffect(() => {
    if (!recording) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape" && !e.ctrlKey && !e.altKey) {
        setRecording(false);
        setHint(null);
        return;
      }
      const got = shortcutFromKey(e);
      if (got === "modifiers") return;
      if (got === "needs-ctrl-or-alt") return setHint("Use Ctrl or Alt with it, so it never takes a key you type.");
      if (got === "unsupported") return setHint("That key can't be used. Try a letter, a number or an F-key.");
      setRecording(false);
      setHint(null);
      apply(got);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording]);

  if (!bridge) {
    return <Row id="set-shortcut" label="Keyboard shortcut" help="Opens the most urgent waiting session from any app. Available in the Agent Connector app." />;
  }
  const problem = status && shortcutProblem(status);
  return (
    <Row
      id="set-shortcut"
      label="Keyboard shortcut"
      help="From any app: opens the most urgent waiting session, the same one the strip lists first. With nothing waiting, it brings the workbench forward as you left it."
      stack
    >
      <div className="shortcut-control">
        <kbd className={`shortcut-keys ${recording ? "recording" : ""}`} aria-live="polite">
          {recording ? "Press the new shortcut…" : status ? prettyShortcut(status.accelerator) : "…"}
        </kbd>
        {recording ? (
          <button
            type="button"
            className="set-button"
            onClick={() => {
              setRecording(false);
              setHint(null);
            }}
          >
            Cancel
          </button>
        ) : (
          <>
            <button
              type="button"
              className="set-button"
              disabled={busy}
              onClick={() => {
                setRecording(true);
                setHint(null);
              }}
            >
              Change
            </button>
            {status?.accelerator && (
              <button type="button" className="set-button" disabled={busy} onClick={() => apply(null)}>
                Turn off
              </button>
            )}
            {!status?.accelerator && (
              <button type="button" className="set-button" disabled={busy} onClick={() => apply("Control+Alt+A")}>
                Use Ctrl+Alt+A
              </button>
            )}
          </>
        )}
      </div>
      {(hint || problem) && (
        <p className="set-warn" role="status">
          {hint ?? problem}
        </p>
      )}
    </Row>
  );
}

/** A copyable value (a path or a command) with its copy button. */
function Copyable({ label, value }: { label: string; value: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <div className="copyable">
      <span className="copyable-label">{label}</span>
      <code title={value}>{value}</code>
      <button
        className="copyable-button"
        aria-label={`Copy ${label.toLowerCase()}`}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
          } catch {} // no clipboard access: the button stays as it was
        }}
      >
        {copied ? "Copied" : "Copy"}
      </button>
    </div>
  );
}

type Tone = "ok" | "off" | "warn" | "neutral";
/** One state line on a card: a dot, the thing, and its state. */
function State({ tone, what, state }: { tone: Tone; what: string; state: string }) {
  return (
    <li className="state">
      <span className={`dot ${tone}`} aria-hidden="true" />
      <span className="state-what">{what}</span>
      <span className="state-value">{state}</span>
    </li>
  );
}

const hookState = (h: HookStatus | undefined | null): [Tone, string] =>
  !h
    ? ["neutral", "Checking…"]
    : h.error
      ? ["warn", "Settings can't be read"]
      : h.installed && h.outdated
        ? ["warn", "Needs an update"]
        : h.installed
          ? ["ok", "On"]
          : ["off", "Off"];

const TRUST: Record<NonNullable<HookStatus["trust"]>, [Tone, string]> = {
  trusted: ["ok", "Trusted"],
  untrusted: ["warn", "Waiting for you to trust it in Codex"],
  modified: ["warn", "Changed since you trusted it"],
  unknown: ["neutral", "Unknown"],
};

const PLUGIN: Record<Integrations["deepseekPlugin"]["state"], [Tone, string]> = {
  installed: ["ok", "Installed"],
  outdated: ["warn", "Older version: reinstall"],
  off: ["off", "Not installed"],
  "no-harness": ["off", "DeepSeek Harness isn't on this PC"],
};

/** Every agent, one card each, the same layout; only what each supports. */
function Agents({
  changes,
  hooks,
  setHooks,
  onOpenSession,
}: {
  changes: EventTarget;
  hooks: Hooks | null;
  setHooks: (h: Hooks) => void;
  onOpenSession: (key: string) => void;
}) {
  const [integrations, setIntegrations] = useState<Integrations | null>(null);
  const [checking, setChecking] = useState(false);
  const check = useCallback(async () => {
    setChecking(true);
    try {
      const [h, i] = await Promise.all([api.hooks(), api.integrations()]);
      setHooks(h);
      setIntegrations(i);
    } catch {
    } finally {
      setChecking(false);
    }
  }, [setHooks]);
  useEffect(() => {
    check();
  }, [check]);

  const claude = hooks?.claude;
  const codex = hooks?.codex;
  const codexTrust = codex?.installed && codex.trust ? TRUST[codex.trust] : null;
  const claudePlugin: [Tone, string] = !integrations
    ? ["neutral", "Checking…"]
    : integrations.claudePlugin.installed === null
      ? ["neutral", "Claude Code couldn't be asked"]
      : integrations.claudePlugin.installed
        ? ["ok", "Installed"]
        : ["off", "Not installed"];
  const dsh = integrations ? PLUGIN[integrations.deepseekPlugin.state] : (["neutral", "Checking…"] as [Tone, string]);

  return (
    <>
      <p className="set-intro">
        Approval requests from an agent can show here as well as in the agent. Answer on either side; the first answer counts. Agent Connector never approves
        anything by itself, and each agent's own permission rules stay as they are.
      </p>

      <AgentCard
        agent="claude"
        name="Claude Code"
        warn={hookState(claude)[0] === "warn"}
        states={<State tone={claudePlugin[0]} what="Reply plugin" state={claudePlugin[1]} />}
        approvals={<HookSwitch agent="claude" name="Claude Code" status={claude ?? null} onChange={setHooks} />}
        can={["Sessions and usage", "Permission requests, questions and plans", "Replies (with the reply plugin)"]}
        details={
          <>
            <p>Approval requests come through a hook in Claude Code's settings. Off, Claude Code asks only in its terminal.</p>
            {claude?.settings && <Copyable label="Settings file" value={claude.settings} />}
            <p>
              Replies need Agent Connector's plugin in Claude Code. Sessions that were already open load it after <code>/reload-plugins</code>.
            </p>
            {integrations && <Copyable label="Install command" value={integrations.claudePlugin.install} />}
          </>
        }
      />

      <AgentCard
        agent="codex"
        name="Codex"
        warn={hookState(codex)[0] === "warn" || codexTrust?.[0] === "warn"}
        states={
          <>
            {codexTrust && <State tone={codexTrust[0]} what="Hook trust in Codex" state={codexTrust[1]} />}
            <State tone="ok" what="Questions and replies" state="Always on" />
          </>
        }
        notice={
          codexTrust?.[0] === "warn"
            ? `${codex?.trust === "modified" ? "The hook changed since you trusted it" : "Codex hasn't been told to trust the hook"}, so Codex skips it and its requests don't show here. In Codex, open a chat, click Review hooks above the message box, then Allow all.`
            : undefined
        }
        approvals={<HookSwitch agent="codex" name="Codex" status={codex ?? null} onChange={setHooks} />}
        can={["Sessions and usage", "Permission requests (app and CLI)", "Questions", "Replies"]}
        details={
          <>
            <p>
              Approval requests come through a hook in Codex's hooks file. Codex runs a hook only once you trust it: in Codex, click{" "}
              <strong>Review hooks</strong> above the message box, then <strong>Allow all</strong>. It asks again whenever the hook changes. A turn whose
              approvals go to another reviewer is never held here.
            </p>
            {codex?.settings && <Copyable label="Hooks file" value={codex.settings} />}
            <p>Questions and replies need no setup: questions are read from Codex's session logs, and replies are queued through Codex itself.</p>
          </>
        }
      />

      <AgentCard
        agent="deepseek"
        name="DeepSeek Harness"
        warn={dsh[0] === "warn"}
        states={<State tone={dsh[0]} what="Agent Connector plugin" state={dsh[1]} />}
        approvalsNote={
          integrations?.deepseekPlugin.state === "installed" || integrations?.deepseekPlugin.state === "outdated"
            ? "Permission requests and questions show here while the plugin is installed."
            : "Permission requests and questions show here once the plugin is installed (see Integration details)."
        }
        can={["Sessions and balance", "Permission requests and questions (plugin)", "Replies (plugin)"]}
        details={
          <>
            <p>
              One plugin brings permission requests, questions and replies. Installing adds one marked row to the Harness's patch file, which loads the plugin
              in every Harness window. Run the command once, and again after updating Agent Connector if this says to reinstall.
            </p>
            {integrations && (
              <>
                <Copyable label="Install command" value={integrations.deepseekPlugin.install} />
                <Copyable label="Patch file" value={integrations.deepseekPlugin.file} />
              </>
            )}
          </>
        }
      />

      <Launchers changes={changes} onOpenSession={onOpenSession} />
      <AgentCard
        agent="grok"
        name="Grok CLI and Grok Bot"
        states={<State tone="ok" what="Sessions and usage" state="Read automatically" />}
        can={["Sessions and usage (read-only)"]}
      />

      <div className="set-actions">
        <button className="set-button" onClick={check} disabled={checking}>
          {checking ? "Checking…" : "Check again"}
        </button>
      </div>
    </>
  );
}

/** The sessions this engine can start and own, one card each, from the engine's own list: no agent is named here. */
function Launchers({ changes, onOpenSession }: { changes: EventTarget; onOpenSession: (key: string) => void }) {
  const [launchers, setLaunchers] = useState<LauncherView[]>([]);
  const request = useRef(0);
  const load = useCallback(async () => {
    const version = ++request.current;
    try {
      const result = await api.launchers();
      if (request.current === version) setLaunchers(result.launchers);
    } catch {
      // A transient refresh failure must not unmount a card or discard its draft.
    }
  }, []);
  useEffect(() => {
    changes.addEventListener("change", load);
    void load();
    return () => {
      ++request.current;
      changes.removeEventListener("change", load);
    };
  }, [changes, load]);
  return (
    <>
      {launchers.map((launcher) => (
        <LauncherCard key={launcher.id} launcher={launcher} onOpenSession={onOpenSession} onChanged={load} />
      ))}
    </>
  );
}

function ReviewLimits({ launcher, onChanged }: { launcher: LauncherView; onChanged: () => void }) {
  const { bounds, values, editable, defaults } = launcher.limits!;
  const [draft, setDraft] = useState(values);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  const { modelTurns, turnMs, approvalMs, windowMs } = values;
  useEffect(() => {
    setDraft({ modelTurns, turnMs, approvalMs, windowMs });
  }, [modelTurns, turnMs, approvalMs, windowMs]);
  const fields: [keyof SessionLimits, string][] = [
    ["modelTurns", "Model turns"],
    ["turnMs", "Working minutes"],
    ["approvalMs", "Minutes per approval"],
    ["windowMs", "Total minutes"],
  ];
  return (
    <details className="review-limits">
      <summary>
        Review limits · {values.modelTurns} turns · {values.windowMs / 60000} min total
      </summary>
      <p className="set-help">
        Each message starts a new timer. Waiting for approval pauses working time. The total includes all waits and ends the session when reached. Unanswered
        requests are declined.
      </p>
      <p className="set-help">
        A model turn is one response. If the last allowed response requests tools, Connector cancels the session. Calls may already be in flight. These limits
        do not control spending.
      </p>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (saving || !editable) return;
          setSaving(true);
          try {
            await api.saveLauncherLimits(launcher.id, draft);
            setNotice("Saved for the next session.");
            onChanged();
          } catch (e) {
            setNotice((e as Error).message);
          } finally {
            setSaving(false);
          }
        }}
      >
        <div className="review-fields">
          {fields.map(([key, label]) => {
            const unit = key === "modelTurns" ? 1 : 60000;
            const [min, max] = bounds[key].map((n) => n / unit);
            return (
              <label key={key}>
                {label} ({min}–{max})
                <input
                  required
                  type="number"
                  min={min}
                  max={max}
                  step={1}
                  disabled={saving || !editable}
                  value={draft[key] ? draft[key] / unit : ""}
                  onChange={(e) => {
                    setNotice("");
                    setDraft({ ...draft, [key]: Number(e.target.value) * unit });
                  }}
                />
              </label>
            );
          })}
        </div>
        {editable ? (
          <>
            <button type="submit" className="set-button" disabled={saving}>
              Save limits
            </button>{" "}
            <button
              type="button"
              className="set-button"
              disabled={saving}
              onClick={() => {
                setDraft(defaults);
                setNotice("Save to apply defaults.");
              }}
            >
              Use defaults
            </button>
          </>
        ) : (
          <p className="set-help">{launcher.session ? "Close the session to edit limits." : "Use the desktop app to change limits."}</p>
        )}
        <span role="status" className="set-help">
          {" "}
          {notice}
        </span>
      </form>
    </details>
  );
}

function LauncherCard({ launcher, onOpenSession, onChanged }: { launcher: LauncherView; onOpenSession: (key: string) => void; onChanged: () => void }) {
  const { session, recovery } = launcher;
  const [workspace, setWorkspace] = useState(session?.workspace ?? "");
  const [busy, setBusy] = useState<"open" | "close" | "recover" | "discard" | null>(null);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const run = async (kind: "open" | "close" | "recover" | "discard", action: () => Promise<void>) => {
    if (busy) return;
    setBusy(kind);
    setError("");
    try {
      await action();
    } catch (e) {
      if (mounted.current) setError((e as Error).message);
    } finally {
      if (mounted.current) {
        setBusy(null);
        onChanged();
      }
    }
  };
  const open = session?.state === "open";
  const folder = session && session.state !== "closed" ? session.workspace : workspace;
  const currentFolder = session?.workspace;
  useEffect(() => {
    if (currentFolder) setWorkspace(currentFolder);
  }, [currentFolder]);
  return (
    <section className="agent-card" aria-label={launcher.name}>
      <div className="agent-head">
        <AgentLogo agent={launcher.id} size={18} />
        <h4>{launcher.name}</h4>
      </div>
      <p className="set-help">{launcher.help}</p>
      {launcher.limits && <ReviewLimits key={String(launcher.limits.editable)} launcher={launcher} onChanged={onChanged} />}
      {recovery && (
        <div>
          <p className="set-help">
            A conversation is available in <bdi>{recovery.workspace}</bdi>. Recovery loads native history with a new Connector identity. Permissions and task
            roles must be granted again. To start fresh, discard the bookmark. Native history stays on disk.
          </p>
          <button
            type="button"
            className="set-button"
            disabled={busy !== null}
            onClick={() =>
              void run("recover", async () => {
                const { key } = await api.recoverLaunched(launcher.id, recovery.token);
                if (mounted.current) onOpenSession(key);
              })
            }
          >
            {busy === "recover" ? "Recovering…" : "Recover session"}
          </button>
          <button
            type="button"
            className="set-button"
            disabled={busy !== null}
            onClick={() =>
              void run("discard", async () => {
                await api.discardLaunched(launcher.id, recovery.token);
              })
            }
          >
            {busy === "discard" ? "Discarding…" : "Discard bookmark"}
          </button>
        </div>
      )}
      {session?.state === "closed" && (
        <p className="set-help">The last session ended. Close or open to retry cleanup. A new session can start only after shutdown is confirmed.</p>
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (open) {
            if (session.key) onOpenSession(session.key);
            return;
          }
          if (recovery || session?.state === "starting" || !workspace.trim()) return;
          void run("open", async () => {
            const { key } = await api.openLaunched(launcher.id, workspace.trim());
            if (mounted.current) onOpenSession(key);
          });
        }}
      >
        <label>
          Workspace folder{" "}
          <input value={folder} onChange={(event) => setWorkspace(event.target.value)} disabled={busy !== null || open || session?.state === "starting"} />
        </label>
        <button type="submit" className="set-button" disabled={!!recovery || busy !== null || session?.state === "starting" || !folder.trim()}>
          {busy === "open" || session?.state === "starting" ? "Opening…" : open ? "Go to session" : `Open ${launcher.name}`}
        </button>
        {session && (
          <button
            type="button"
            className="set-button"
            disabled={busy !== null}
            onClick={() => void run("close", async () => void (await api.closeLaunched(launcher.id)))}
          >
            {busy === "close" ? "Closing…" : "Close session"}
          </button>
        )}
      </form>
      {error && (
        <p className="agent-notice" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}

/** One agent: its name, its states, approvals where it has a switch, what it can do here, and details on request. */
function AgentCard({
  agent,
  name,
  states,
  warn,
  notice,
  approvals,
  approvalsNote,
  can,
  details,
}: {
  agent: string;
  name: string;
  states: ReactNode;
  warn?: boolean;
  notice?: string;
  approvals?: ReactNode;
  approvalsNote?: string;
  can: string[];
  details?: ReactNode;
}) {
  const labelId = `agent-${agent}-approvals`;
  return (
    <section className={`agent-card ${warn ? "warn" : ""}`} aria-label={name}>
      <div className="agent-head">
        <AgentLogo agent={agent} size={18} />
        <h4>{name}</h4>
      </div>
      <ul className="states">{states}</ul>
      {notice && (
        <p className="agent-notice" role="status">
          {notice}
        </p>
      )}
      {approvals && (
        <Row id={labelId} label="Receive approval requests" help="Respond to this agent's permission requests in Agent Connector.">
          {approvals}
        </Row>
      )}
      {approvalsNote && <p className="set-help agent-note">{approvalsNote}</p>}
      <p className="agent-can">
        <span className="agent-can-label">Here:</span> {can.join(" · ")}
      </p>
      {details && (
        <details className="agent-details">
          <summary>Integration details</summary>
          <div className="agent-details-body">{details}</div>
        </details>
      )}
    </section>
  );
}

/** Turns an agent's approval hook on or off (Claude Code's settings.json, Codex's hooks.json). */
function HookSwitch({ agent, name, status, onChange }: { agent: "claude" | "codex"; name: string; status: HookStatus | null; onChange: (h: Hooks) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status) return <span className="muted small">Reading…</span>;
  const on = status.installed && !status.outdated;
  const flip = async () => {
    const enable = !on;
    setBusy(true);
    setError(null);
    try {
      onChange(await api.setHook(agent, enable));
    } catch (e) {
      setError(`Could not change ${name}'s settings: ${(e as Error).message}`);
    } finally {
      setBusy(false);
    }
  };
  const label = status.error ? "Can't read" : status.outdated ? "Update" : on ? "On" : "Off";
  return (
    <span className="switch-wrap">
      <span className="small muted">{label}</span>
      <button
        className={`switch ${on ? "on" : ""}`}
        role="switch"
        aria-checked={on}
        aria-labelledby={`agent-${agent}-approvals`}
        disabled={busy || !!status.error}
        onClick={flip}
        title={status.error ?? (status.outdated ? "Turn on to update the hook" : undefined)}
      >
        <span className="knob" />
      </button>
      {error && <span className="limits-error small">{error}</span>}
    </span>
  );
}
