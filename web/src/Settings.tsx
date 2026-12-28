// Settings stays below the native caption. Keep the original dialog boundary to suspend the
// caller (including New session and Team forms) without unmounting it. All section changes
// share the same leave guards. Page actions still use SettingsHeaderActions.
// Every page is built from the shared components in ./ui (docs/ui-components.md).
// Agents: one card per agent, the same layout for each, showing only what
// that agent supports: its state, read from the engine (hooks, trust, plugins),
// "Receive approval requests" where a switch exists, what it can do here, and
// its setup details behind a disclosure. Turning approvals on only routes an
// agent's requests here too; nothing is approved on anyone's behalf.
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  type ReactNode,
} from "react";
import { isBuildRelease } from "./usage-sources.ts";
import { SettingsDirectory } from "./SettingsDirectory.tsx";
import { settingsRoutes, type SettingsSection } from "./settings-routes.ts";
export type { SettingsSection } from "./settings-routes.ts";
import "./settings-navigation.css";
import { modelCost, modelName } from "../../src/grok-model-info.ts";
import { AgentPage, AgentWorkspace, SessionActions, useAgentDraft } from "./AgentWorkspace.tsx";
import { nativeModes, resolveChoice, type Draft } from "./release-choice.ts";
import { NativeSetup } from "./NativeSetup.tsx";
import { ReleaseFields } from "./GrokModelPicker.tsx";
import { AgentLogo } from "./AgentLogo.tsx";
import { RegistrySettings } from "./RegistrySettings.tsx";
import { BillingSettings } from "./BillingSettings.tsx";
import { ApiAgentCard } from "./ApiRoute.tsx";
import { KnowledgeSettings } from "./KnowledgeSettings.tsx";
import { PageRefresh, SettingsHeaderSlot } from "./settingsParts.tsx";
import type { LauncherView, NativeReleaseView, SessionDuration, SessionLimits } from "../../src/api-types.ts";
import { coreCapabilities, optionalCapabilities, type ProfileDecision, type ExecutionProfileView } from "../../src/execution-profile-types.ts";
import { api, messaging, type HookStatus, type Hooks, type Integrations } from "./api.ts";
import { prettyShortcut, shortcutFromKey, type ShortcutStatus } from "./shortcut.ts";
import { setStripPrefs, useStripPrefs, type StripPosition, type StripShowWhen } from "./stripPrefs.ts";
import { setViewPrefs, useViewPrefs, type DisplayMode, type Width } from "./viewPrefs.ts";
import type { StripMode } from "./waiting.ts";
import {
  Actions,
  Badge,
  Button,
  Card,
  CardHelp,
  CardSection,
  Checkbox,
  ChevronLeftIcon,
  ChoiceList,
  CloseIcon,
  Confirm,
  CopyField,
  Disclosure,
  Dialog,
  FieldMessage,
  FolderField,
  Footnote,
  IconButton,
  NavRow,
  Notice,
  NumberField,
  Segmented,
  SettingRow,
  StatusItem,
  StatusList,
  Switch,
  tooltipOpen,
  type DotTone,
} from "./ui/index.ts";

import { pluginLine } from "./deepseek-plugin.ts";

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

/** A top-level editor can hold a destination until its unsaved changes have been resolved. */
export type LeaveGuard = (proceed: () => void) => void;

function focusCategory(list: HTMLDivElement | null) {
  const selected = list?.querySelector<HTMLButtonElement>("[role=tab][aria-selected=true]");
  selected?.focus({ preventScroll: true });
}

/**
 * The selected category's background and accent bar: one element that slides to the selected tab. Its place
 * and size are read from the tab itself, so they follow the layout (fonts, scaling, the narrow row layout).
 * A change of section moves it with a CSS transition, which picks up from wherever it is when a newer change
 * comes; a change of layout (resizing, scaling) puts it in place at once. Nothing waits for it.
 */
function useNavIndicator(list: RefObject<HTMLDivElement | null>, indicator: RefObject<HTMLSpanElement | null>, open: boolean, section: string) {
  const placed = useRef(false);
  const [orientation, setOrientation] = useState<"horizontal" | "vertical">("vertical");
  const place = useCallback(
    (animate: boolean) => {
      const bar = indicator.current;
      const tabs = list.current;
      const tab = tabs?.querySelector<HTMLElement>("[role=tab][aria-selected=true]");
      if (!bar || !tab || !tabs?.clientWidth) return;
      // Read the actual layout, including the narrow row, so assistive technology and arrows follow the same axis.
      setOrientation(getComputedStyle(tabs).flexDirection === "row" ? "horizontal" : "vertical");
      if (tab.offsetLeft < tabs.scrollLeft || tab.offsetLeft + tab.offsetWidth > tabs.scrollLeft + tabs.clientWidth)
        tabs.scrollLeft = tab.offsetLeft - (tabs.clientWidth - tab.offsetWidth) / 2;
      if (tab.offsetTop < tabs.scrollTop || tab.offsetTop + tab.offsetHeight > tabs.scrollTop + tabs.clientHeight)
        tabs.scrollTop = tab.offsetTop - (tabs.clientHeight - tab.offsetHeight) / 2;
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
  return orientation;
}

export function SettingsDialog({
  onOpenUsage,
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
  onOpenUsage?: () => void;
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
  const orientation = useNavIndicator(tabList, indicator, open, section);
  // A section's subpage (Messaging's Session pairs, …): its title and the way back, shown in the fixed header.
  const [sub, setSub] = useState<Subpage | null>(null);
  // The header's slot for the page's own controls (SettingsHeaderActions, PageRefresh).
  const [headerSlot, setHeaderSlot] = useState<HTMLElement | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new section starts at its own top level
  useEffect(() => setSub(null), [section]);
  // Tab clicks, keyboard moves, Close, Escape and the backdrop all pass the same pending destination.
  const subRef = useRef(sub);
  subRef.current = sub;
  const guard = useRef<LeaveGuard>(null);
  const leave = useCallback((proceed: () => void) => {
    if (subRef.current?.canLeave?.() === false) return;
    if (guard.current) guard.current(proceed);
    else proceed();
  }, []);
  const openUsage = onOpenUsage ? () => leave(onOpenUsage) : undefined;
  const close = useCallback(() => leave(onClose), [leave, onClose]);
  const focusTab = useRef<SettingsSection | null>(null);
  // Bound section history to this visit. Nested editors still own their own Back action.
  const [history, setHistory] = useState<{ id: SettingsSection; scroll: number }[]>([]);
  const restore = useRef(0);
  const last = history.at(-1);
  const [landing, setLanding] = useState<string>();
  const choose = (s: SettingsSection, back = false, target?: string) => {
    if (s === section) {
      if (target)
        leave(() => {
          sub?.back();
          setLanding(target);
        });
      return;
    }
    leave(() => {
      const scroll = panel.current?.scrollTop ?? 0;
      restore.current = back && last?.id === s ? last.scroll : 0;
      setHistory((stack) => (back ? stack.slice(0, -1) : [...stack.slice(-49), { id: section, scroll }]));
      if (target) setLanding(target);
      else focusTab.current = s;
      onSection(s);
    });
  };
  // A deferred navigation (after Discard or Save) can commit after the next frame. Follow the actual selection.
  useLayoutEffect(() => {
    if (focusTab.current !== section) return;
    focusTab.current = null;
    focusCategory(tabList.current);
  }, [section]);
  // A subpage's title takes the focus when it opens, so the keyboard and screen readers follow the page.
  const subHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (sub?.title) subHeading.current?.focus();
  }, [sub?.title]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each page starts scrolled to the top
  useLayoutEffect(() => {
    if (panel.current) panel.current.scrollTop = restore.current;
    restore.current = 0;
  }, [section, sub?.title]);
  useLayoutEffect(() => {
    if (!landing || sub) return;
    const row = document.getElementById(landing)?.closest(".ui-row");
    const control = row?.querySelector<HTMLElement>("button[aria-checked=true],input:checked") ?? row?.querySelector<HTMLElement>("button,input");
    control?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
    setLanding(undefined);
  }, [landing, sub]);

  useEffect(() => {
    if (!open) {
      setHistory([]);
      return;
    }
    opener.current = document.activeElement;
    focusCategory(tabList.current);
    const keys = (e: KeyboardEvent) => {
      // A native confirmation inside Settings owns its own Escape, Tab and focus return.
      if (dialog.current?.querySelector("dialog[open]")) return;
      if (e.key === "Escape") {
        // The innermost layer takes Escape first: a tooltip showing (WCAG 1.4.13), or an inline confirmation, which
        // cancels itself and consumes the key. Only the next Escape closes Settings.
        if (tooltipOpen() || e.defaultPrevented) return;
        e.preventDefault();
        const back = dialog.current?.querySelector<HTMLButtonElement>(".agent-pane:not([hidden]) [data-usage-back]");
        if (back) back.click();
        else close();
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
  const navKeys = (e: ReactKeyboardEvent) => {
    const horizontal = orientation === "horizontal";
    const available = settingsRoutes.filter(({ id }) => tabList.current?.querySelector(`#settings-tab-${id}:enabled`));
    const at = available.findIndex(({ id }) => id === section);
    if (at < 0) return;
    const to =
      e.key === (horizontal ? "ArrowRight" : "ArrowDown")
        ? (at + 1) % available.length
        : e.key === (horizontal ? "ArrowLeft" : "ArrowUp")
          ? (at + available.length - 1) % available.length
          : e.key === "Home"
            ? 0
            : e.key === "End"
              ? available.length - 1
              : -1;
    if (to < 0) return;
    e.preventDefault();
    choose(available[to].id);
  };
  const title = settingsRoutes.find((r) => r.id === section)?.title ?? "";
  return (
    <div className="modal-backdrop settings-frame" onPointerDown={(e) => e.target === e.currentTarget && close()}>
      <div className="modal settings" data-section={section} role="dialog" aria-modal="true" aria-labelledby="settings-title" ref={dialog}>
        <nav className="settings-nav" aria-label="Settings categories">
          <div className="settings-top">
            <div className="settings-origin">
              {!sub && last && (
                <IconButton
                  label={`Back to ${settingsRoutes.find((r) => r.id === last.id)?.title}`}
                  icon={<ChevronLeftIcon />}
                  onClick={() => choose(last.id, true)}
                />
              )}
              <h2 id="settings-title">Settings</h2>
            </div>
            <SettingsDirectory usage={openUsage} choose={(s, target) => choose(s, false, target)} />
          </div>
          <div role="tablist" aria-orientation={orientation} onKeyDown={navKeys} ref={tabList}>
            <span className="settings-nav-indicator" ref={indicator} aria-hidden="true" />
            {settingsRoutes.map(({ id: value, title: label, group }, index) => (
              <Fragment key={value}>
                {group !== settingsRoutes[index - 1]?.group && (
                  <span aria-hidden="true" className="settings-group-label">
                    {group}
                  </span>
                )}
                <button
                  type="button"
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
              </Fragment>
            ))}
          </div>
        </nav>
        <div className="settings-main">
          <div className="settings-head">
            {sub ? (
              <div className="settings-crumbs">
                <IconButton label={`Back to ${title}`} icon={<ChevronLeftIcon />} onClick={sub.back} />
                <span className="settings-crumb-parent">{title}</span>
                <span className="settings-crumb-sep" aria-hidden="true">
                  /
                </span>
                <h3 ref={subHeading} tabIndex={-1} className="settings-sub-title">
                  {sub.title}
                </h3>
              </div>
            ) : (
              <div className="settings-crumbs settings-back">
                <h3>{title}</h3>
              </div>
            )}
            <div className="settings-head-end">
              <div className="settings-head-actions" ref={setHeaderSlot} />
              <IconButton label="Close settings" icon={<CloseIcon />} onClick={close} />
            </div>
          </div>
          <SettingsHeaderSlot.Provider value={headerSlot}>
            <div className="settings-panel" id="settings-panel" role="tabpanel" aria-labelledby={`settings-tab-${section}`} ref={panel}>
              {section === "general" && <General theme={theme} setTheme={setTheme} />}
              {section === "notifications" && <Notifications />}
              {section === "messaging" && (
                <>
                  {!sub && <AccessOverview openIntegrations={() => choose("agents")} />}
                  <MessagingSettings onSubpage={setSub} />
                </>
              )}
              {section === "billing" && (
                <>
                  {openUsage && <NavRow label="Open Usage" summary="Compare providers, allowances and budget consumption" onOpen={openUsage} />}
                  <BillingSettings ref={guard} />
                </>
              )}
              {section === "capabilities" && <RegistrySettings changes={changes} />}
              {section === "knowledge" && <KnowledgeSettings changes={changes} />}
              {section === "agents" && (
                <Agents guard={guard} changes={changes} hooks={hooks} setHooks={setHooks} onOpenSession={(key) => leave(() => onOpenSession(key))} />
              )}
            </div>
          </SettingsHeaderSlot.Provider>
        </div>
      </div>
    </div>
  );
}

function General({ theme, setTheme }: { theme: Theme; setTheme: (t: Theme) => void }) {
  const { mode, width } = useViewPrefs();
  return (
    <div className="ui-page">
      <SettingRow id="set-appearance" label="Theme" help="System follows Windows. Changes apply in this browser." stack>
        <Segmented peers value={theme} options={THEMES} onChange={setTheme} labelledBy="set-appearance" />
      </SettingRow>
      <SettingRow id="set-activity" label="Conversation display" stack>
        <ChoiceList value={mode} options={MODES} onChange={(v) => setViewPrefs({ mode: v })} labelledBy="set-activity" />
      </SettingRow>
      <SettingRow id="set-width" label="Conversation width" stack help="Messages, code and the composer use up to 820 px by default or 1120 px in Wide.">
        <Segmented peers value={width} options={WIDTHS} onChange={(v) => setViewPrefs({ width: v })} labelledBy="set-width" />
      </SettingRow>
    </div>
  );
}

// Browser sessions are independent of the messaging read. Keep this row available even if that read fails.
function AccessOverview({ openIntegrations }: { openIntegrations: () => void }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const [notice, setNotice] = useState<{ tone: "info" | "danger"; text: string } | null>(null);
  const close = () => {
    if (!busy) setAsking(false);
  };
  async function signOut() {
    if (busy) return;
    setBusy(true);
    try {
      await messaging.post("sign-out-browsers", { confirmed: true });
      setNotice({ tone: "info", text: "Browsers signed out." });
    } catch (e) {
      setNotice({ tone: "danger", text: (e as Error).message });
    } finally {
      setBusy(false);
      setAsking(false);
    }
  }
  return (
    <>
      <SettingRow id="set-browsers" label="Browser access" help="End all paired browser sessions.">
        <Button
          onClick={() => {
            setNotice(null);
            setAsking(true);
          }}
          aria-haspopup="dialog"
        >
          Sign out browsers
        </Button>
      </SettingRow>
      {notice && <FieldMessage tone={notice.tone}>{notice.text}</FieldMessage>}
      <Dialog
        open={asking}
        title="Sign out every paired browser?"
        initialFocus={cancel}
        stepEscape
        onClose={close}
        footer={
          <Actions peers>
            <Button ref={cancel} disabled={busy} onClick={close}>
              Cancel
            </Button>
            <Button variant="danger" busy={busy} onClick={signOut}>
              Sign out
            </Button>
          </Actions>
        }
      >
        Each browser will need a fresh sign-in link from the desktop app. The desktop app, agents and approval hooks keep working.
      </Dialog>
      <NavRow label="Agent trust" summary="Review installation and startup permissions in Integrations" onOpen={openIntegrations} />
    </>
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
function Notifications() {
  const prefs = useStripPrefs();
  return (
    <div className="ui-page">
      <SettingRow
        id="set-strip"
        label="Desktop waiting strip"
        help="Show sessions that need you outside Agent Connector, above your other windows. Turning it off hides the strip only: nothing waiting is answered or dismissed."
      >
        <Switch checked={prefs.enabled} state onChange={(on) => setStripPrefs({ enabled: on })} labelledBy="set-strip" />
      </SettingRow>
      <fieldset className="ui-fieldset" disabled={!prefs.enabled}>
        <SettingRow stack id="set-strip-when" label="Show when" help="While the workbench is in front, its own top bar already shows what's waiting.">
          <Segmented peers value={prefs.showWhen} options={SHOW_WHEN} onChange={(v) => setStripPrefs({ showWhen: v })} labelledBy="set-strip-when" />
        </SettingRow>
        <SettingRow id="set-strip-position" label="Screen position" help="A corner of the main screen, inside the taskbar." stack>
          <Segmented peers value={prefs.position} options={POSITIONS} onChange={(v) => setStripPrefs({ position: v })} labelledBy="set-strip-position" />
        </SettingRow>
        <SettingRow
          id="set-strip-mode"
          label="Display mode"
          help={`How the strip opens.${prefs.manual ? ` You ${prefs.manual} it by hand; picking a mode starts over from that mode.` : ""}`}
          stack
        >
          <ChoiceList value={prefs.mode} options={STRIP_MODES} onChange={(v) => setStripPrefs({ mode: v })} labelledBy="set-strip-mode" />
        </SettingRow>
        <SettingRow
          id="set-strip-working"
          label="Working sessions"
          help="Also list the sessions at work now, below what's waiting, and show the strip while any are, even with nothing waiting."
        >
          <Switch checked={prefs.showWorking} state labelledBy="set-strip-working" onChange={(on) => setStripPrefs({ showWorking: on })} />
        </SettingRow>
        <SettingRow
          id="set-strip-finished"
          label="Finished turns"
          help="List sessions that finished a turn while you were elsewhere, until you open them or dismiss them. Only noticed while the app runs."
        >
          <Switch checked={prefs.showFinished} state labelledBy="set-strip-finished" onChange={(on) => setStripPrefs({ showFinished: on })} />
        </SettingRow>
        <SettingRow
          id="set-strip-limits"
          label="Plan limits"
          help="A line at the strip's foot with each plan's fullest limit. It never shows the strip on its own."
        >
          <Switch checked={prefs.showLimits} state labelledBy="set-strip-limits" onChange={(on) => setStripPrefs({ showLimits: on })} />
        </SettingRow>
      </fieldset>
      <ShortcutRow />
      <Footnote>
        The strip and the shortcut are part of the Agent Connector app (start.cmd). It only shows what's waiting, working and finished; you answer in the
        workbench. Saved in this browser, which the app shares.
      </Footnote>
    </div>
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
      if (e.target instanceof Element && e.target.closest("dialog")) return;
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
    const cancelForDialog = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.closest("dialog")) {
        setRecording(false);
        setHint(null);
      }
    };
    window.addEventListener("focusin", cancelForDialog, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("focusin", cancelForDialog, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [recording]);

  if (!bridge) {
    return (
      <SettingRow
        id="set-shortcut"
        label="Keyboard shortcut"
        help="Opens the most urgent waiting session from any app. Available in the Agent Connector app."
      />
    );
  }
  const problem = status && shortcutProblem(status);
  return (
    <SettingRow
      id="set-shortcut"
      label="Keyboard shortcut"
      help="From any app: opens the most urgent waiting session, the same one the strip lists first. With nothing waiting, it brings the workbench forward as you left it."
      stack
    >
      <Actions>
        <kbd className={`ui-kbd${recording ? " ui-kbd--recording" : ""}`} aria-live="polite">
          {recording ? "Press the new shortcut…" : status ? prettyShortcut(status.accelerator) : "…"}
        </kbd>
        {recording ? (
          <Button
            onClick={() => {
              setRecording(false);
              setHint(null);
            }}
          >
            Cancel
          </Button>
        ) : (
          <>
            <Button
              disabled={busy}
              onClick={() => {
                setRecording(true);
                setHint(null);
              }}
            >
              Change
            </Button>
            {status?.accelerator && (
              <Button disabled={busy} onClick={() => apply(null)}>
                Turn off
              </Button>
            )}
            {!status?.accelerator && (
              <Button disabled={busy} onClick={() => apply("Control+Alt+A")}>
                Use Ctrl+Alt+A
              </Button>
            )}
          </>
        )}
      </Actions>
      {(hint || problem) && <FieldMessage tone="warning">{hint ?? problem}</FieldMessage>}
    </SettingRow>
  );
}

const hookState = (h: HookStatus | undefined | null): [DotTone, string] =>
  !h
    ? ["neutral", "Checking…"]
    : h.error
      ? ["warning", "Settings can't be read"]
      : h.installed && h.outdated
        ? ["warning", "Needs an update"]
        : h.installed
          ? ["success", "On"]
          : ["off", "Off"];

const TRUST: Record<NonNullable<HookStatus["trust"]>, [DotTone, string]> = {
  trusted: ["success", "Trusted"],
  untrusted: ["warning", "Waiting for you to trust it in Codex"],
  modified: ["warning", "Changed since you trusted it"],
  unknown: ["neutral", "Unknown"],
};

/**
 * Each agent has one pane. Hidden panes retain their drafts. Entering the page reads every agent's
 * state; the refresh button in the header reads it again. A refresh only replaces what the engine reports: what
 * is being typed on a card (a workspace folder, review limits) stays.
 */
function Agents({
  guard,
  changes,
  hooks,
  setHooks,
  onOpenSession,
}: {
  guard: RefObject<LeaveGuard | null>;
  changes: EventTarget;
  hooks: Hooks | null;
  setHooks: (h: Hooks) => void;
  onOpenSession: (key: string) => void;
}) {
  const [integrations, setIntegrations] = useState<Integrations | null>(null);
  const [launchers, setLaunchers] = useState<LauncherView[]>([]);
  const [releases, setReleases] = useState<NativeReleaseView[]>([]);
  const [selecting, setSelecting] = useState(false);
  const [checking, setChecking] = useState(false);
  const [problem, setProblem] = useState("");
  // Each read of the launched sessions is numbered. `launcherShown` is the newest one whose answer is on the page:
  // an older answer never replaces a newer one.
  const launcherRequest = useRef(0);
  const launcherShown = useRef(0);
  // A failure never unmounts a card or discards its draft: the last good list stays. A read someone is waiting for
  // (`strict`: entering the page, the refresh) reports its failure, unless a newer read has already succeeded and
  // is shown. A newer read that only started, or failed too, answers for nothing. An update in the background
  // stays quiet.
  const loadLaunchers = useCallback(async (strict: boolean) => {
    const version = ++launcherRequest.current;
    try {
      const result = await api.launchers();
      if (version > launcherShown.current) {
        launcherShown.current = version;
        setLaunchers(result.launchers);
        setReleases(result.releaseLists ?? (result.releases ? [result.releases] : []));
      }
    } catch (e) {
      if (launcherShown.current < version) {
        setReleases((old) => old.map((r) => (r.weeklyAllowance ? { ...r, weeklyAllowance: undefined } : r)));
        if (strict) throw e;
      }
    }
  }, []);
  // Each read that succeeds is shown, even when another fails; any failure is reported, never "updated".
  const refresh = useCallback(async () => {
    setChecking(true);
    setProblem("");
    try {
      const [h, i, l] = await Promise.allSettled([api.hooks(), api.integrations(), loadLaunchers(true)]);
      if (h.status === "fulfilled") setHooks(h.value);
      if (i.status === "fulfilled") setIntegrations(i.value);
      const failed = [h, i, l].find((r) => r.status === "rejected");
      if (failed) {
        setProblem(`Couldn't read every agent's state: ${(failed.reason as Error).message}`);
        return false;
      }
      return true;
    } finally {
      setChecking(false);
    }
  }, [setHooks, loadLaunchers]);
  // Entering the page reads every agent's state.
  useEffect(() => {
    void refresh();
  }, [refresh]);
  // A launched session changes on its own (it opens, it ends): its card follows the engine.
  useEffect(() => {
    const follow = () => void loadLaunchers(false);
    changes.addEventListener("change", follow);
    return () => {
      // No answer still on its way is shown once the page has gone.
      launcherShown.current = launcherRequest.current;
      changes.removeEventListener("change", follow);
    };
  }, [changes, loadLaunchers]);

  const claude = hooks?.claude;
  const codex = hooks?.codex;
  const codexTrust = codex?.installed && codex.trust ? TRUST[codex.trust] : null;
  const claudePlugin: [DotTone, string] = !integrations
    ? ["neutral", "Checking…"]
    : integrations.claudePlugin.installed === null
      ? ["neutral", "Claude Code couldn't be asked"]
      : integrations.claudePlugin.installed
        ? ["success", "Installed"]
        : ["off", "Not installed"];
  const grok = (l: LauncherView) => (l.integration ?? l.id) === "grok-acp";
  const extras = launchers.filter((l) => grok(l) && !l.native);
  const runningHelper = extras.some((l) => l.session);
  const grokRelease = releases.find(isBuildRelease);
  const launch = (launcher: LauncherView) => (
    <LauncherCard
      embedded={grok(launcher)}
      slotBusy={grok(launcher) && !!launcher.native && runningHelper}
      key={launcher.id}
      launcher={launcher}
      selecting={selecting}
      onOpenSession={onOpenSession}
      onChanged={loadLaunchers}
    />
  );
  const otherClients = (
    <Disclosure summary="Setup instructions">
      <p>
        For a Team review, quit Agent Connector and run this from its project folder. Replace the folder with your project workspace, then restart the app after
        review.
      </p>
      <CopyField label="Team review" value={'node experiments/grok-acp/grok-setup.mjs review team --workspace "C:\\path\\to\\workspace"'} />

      <CardHelp>Grok CLI and Grok Bot sessions and usage are read automatically. These clients are read-only.</CardHelp>
    </Disclosure>
  );
  const dsh = integrations ? pluginLine(integrations.deepseekPlugin.diagnostic) : (["neutral", "Checking…"] as const);

  const antigravity = (l: LauncherView) => (l.integration ?? l.id) === "antigravity-acp";
  const anti = releases.find((r) => r.provider.startsWith("Antigravity"));
  const isMuse = (l: LauncherView) => l.integration === "muse-acp";
  const museList = releases.find((r) => r.startup?.integration === "muse-acp");
  const others = launchers.filter((l) => !grok(l) && !antigravity(l) && !isMuse(l));
  const panes = [
    {
      id: "claude",
      title: "Claude Code",
      content: (
        <AgentCard
          agent="claude"
          name="Claude Code"
          warn={hookState(claude)[0] === "warning"}
          states={
            <>
              {hookState(claude)[0] === "warning" && <StatusItem tone="warning" label="Approval hook" value={hookState(claude)[1]} />}
              <StatusItem tone={claudePlugin[0]} label="Reply plugin" value={claudePlugin[1]} />
            </>
          }
          status={"Reply plugin · " + claudePlugin[1]}
          hook={{ agent: "claude", status: claude, onChange: setHooks }}
          can={["Sessions and usage", "Permission requests, questions and plans", "Replies (with the reply plugin)"]}
          details={
            <>
              <p>Approval requests come through a hook in Claude Code's settings. Off, Claude Code asks only in its terminal.</p>
              {claude?.settings && <CopyField label="Settings file" value={claude.settings} />}
              <p>
                Replies need Agent Connector's plugin in Claude Code. Sessions that were already open load it after <code>/reload-plugins</code>.
              </p>
              {integrations && <CopyField label="Install command" value={integrations.claudePlugin.install} />}
              <ApiAgentCard />{" "}
            </>
          }
        />
      ),
    },
    {
      id: "codex",
      title: "Codex",
      content: (
        <AgentCard
          agent="codex"
          name="Codex"
          warn={hookState(codex)[0] === "warning" || codexTrust?.[0] === "warning"}
          states={
            <>
              {hookState(codex)[0] === "warning" && <StatusItem tone="warning" label="Approval hook" value={hookState(codex)[1]} />}
              {codexTrust && <StatusItem tone={codexTrust[0]} label="Hook trust in Codex" value={codexTrust[1]} />}
              <StatusItem tone="success" label="Questions and replies" value="Always on" />
            </>
          }
          notice={
            codexTrust?.[0] === "warning" ? (
              <>
                {codex?.trust === "modified" ? "The hook changed since you trusted it" : "Codex hasn't been told to trust the hook"}, so Codex skips it and its
                requests don't show here. In Codex, open a chat, click <strong>Review hooks</strong> above the message box, then <strong>Allow all</strong>.
              </>
            ) : undefined
          }
          status={"Approval hook · " + hookState(codex)[1]}
          hook={{ agent: "codex", status: codex, onChange: setHooks }}
          can={["Sessions and usage", "Permission requests (app and CLI)", "Questions", "Replies"]}
          details={
            <>
              <p>
                Approval requests come through a hook in Codex's hooks file. Codex runs a hook only once you trust it: in Codex, click{" "}
                <strong>Review hooks</strong> above the message box, then <strong>Allow all</strong>. It asks again whenever the hook changes. A turn whose
                approvals go to another reviewer is never held here.
              </p>
              {codex?.settings && <CopyField label="Hooks file" value={codex.settings} />}
              <p>Questions and replies need no setup: questions are read from Codex's session logs, and replies are queued through Codex itself.</p>
            </>
          }
        />
      ),
    },
    {
      id: "grok",
      title: "Grok Build",
      content: grokRelease ? (
        <NativeReleasePicker
          agent="grok"
          runningHelper={runningHelper}
          releases={grokRelease}
          launcher={launchers.find((l) => grok(l) && l.native)}
          busy={selecting}
          setBusy={setSelecting}
          onChanged={loadLaunchers}
          details={otherClients}
        >
          {runningHelper && <Notice tone="info">Close the helper in Offline sessions before opening a hosted session.</Notice>}
          {!!extras.length && (
            <Disclosure section summary="Offline sessions" meta={runningHelper ? "In use" : undefined}>
              {extras.map(launch)}
            </Disclosure>
          )}
          {launchers.filter((l) => grok(l) && l.native).map(launch)}
        </NativeReleasePicker>
      ) : (
        <AgentCard
          agent="grok"
          name="Grok Build"
          status="History only"
          states={<StatusItem tone="success" label="Grok CLI and Grok Bot" value="Read automatically" />}
          can={["Sessions and usage (read-only)"]}
          details={launchers.some(grok) ? launchers.filter(grok).map(launch) : undefined}
        />
      ),
    },
    {
      id: "deepseek",
      title: "DeepSeek",
      content: (
        <AgentCard
          agent="deepseek"
          name="DeepSeek"
          status={"Plugin · " + dsh[1]}
          warn={dsh[0] === "warning"}
          states={<StatusItem tone={dsh[0]} label="Agent Connector plugin" value={dsh[1]} />}
          approvalsNote="A running plugin can show questions and permission requests. Replies are disabled in every billing mode."
          can={["Sessions and balance", "Permission requests and questions (plugin)"]}
          details={
            <>
              <p>
                This checks the Connector plugin on disk. Harness updates are separate. Session activity cannot confirm which plugin version Harness loaded.
                Check the marked entry and file permissions before reinstalling a missing or different plugin.
              </p>
              {integrations && (
                <>
                  <p>
                    Connector build {integrations.deepseekPlugin.expected ?? "unknown"} · Configured build {integrations.deepseekPlugin.configured ?? "unknown"}
                  </p>
                  <CopyField label="Install command" value={integrations.deepseekPlugin.install} />
                  <CopyField label="Patch file" value={integrations.deepseekPlugin.file} />
                </>
              )}
            </>
          }
        />
      ),
    },
    {
      id: "antigravity",
      title: "Antigravity",
      content: anti ? (
        <NativeReleasePicker
          agent="antigravity"
          releases={anti}
          launcher={launchers.find(antigravity)}
          busy={selecting}
          setBusy={setSelecting}
          onChanged={loadLaunchers}
        >
          {launchers.filter(antigravity).map(launch)}
        </NativeReleasePicker>
      ) : (
        <AgentPage
          agent="antigravity"
          title="Antigravity"
          status="History only"
          details={<>Desktop activity is read from local history.{launchers.filter(antigravity).map(launch)}</>}
        />
      ),
    },
    {
      id: "muse",
      title: "Muse",
      content: museList ? (
        <NativeReleasePicker
          agent="muse"
          releases={museList}
          launcher={launchers.find(isMuse)}
          busy={selecting}
          setBusy={setSelecting}
          onChanged={loadLaunchers}
        >
          {launchers.filter(isMuse).map(launch)}
        </NativeReleasePicker>
      ) : (
        <AgentPage agent="muse" title="Muse" status="Unavailable" details="Installation checks do not authorize a session." />
      ),
    },
    ...releases
      .filter((r) => r !== anti && r !== museList && r !== grokRelease)
      .map((r) => ({
        id: r.provider,
        title: r.provider,
        content: <NativeReleasePicker agent={r.provider} releases={r} busy={selecting} setBusy={setSelecting} onChanged={loadLaunchers} />,
      })),
    ...others.map((l) => ({
      id: l.id,
      title: l.name,
      content: <AgentPage agent={l.id} title={l.name} status={l.session?.state ?? "Not connected"} details={launch(l)} />,
    })),
  ];
  return (
    <AgentWorkspace guard={guard} panes={panes} refreshing={checking}>
      <PageRefresh
        label="Refresh agent status"
        busy={checking}
        disabled={selecting}
        refresh={refresh}
        progress="Checking agents…"
        done="Agent status updated."
      />

      {problem && (
        <Notice tone="danger" title="Status not updated">
          {problem}
        </Notice>
      )}
    </AgentWorkspace>
  );
}

/** Retire an expired choice even if a background read fails or the engine is silent. */
function useReleaseClock(deadlines: number[]) {
  const [tick, refresh] = useState(0);
  const now = Date.now();
  const next = Math.min(...deadlines.filter((at) => Number.isSafeInteger(at) && at > now));
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    const timer = setTimeout(() => refresh(tick + 1), Math.min(2_147_483_647, Math.max(0, next - Date.now())));
    return () => clearTimeout(timer);
  }, [next, tick]);
  return now;
}

function NativeReleasePicker({
  agent,
  runningHelper,
  children,
  details,
  launcher,
  releases,
  busy,
  setBusy,
  onChanged,
}: {
  agent: string;
  children?: ReactNode;
  details?: ReactNode;
  runningHelper?: boolean;
  launcher?: LauncherView;
  releases: NativeReleaseView;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onChanged: (strict: boolean) => Promise<void>;
}) {
  const { provider, choices, selected, revision } = releases;
  const hasModes = choices.some((c) => c.mode);
  const releaseLabel = (c: NativeReleaseView["choices"][number]) =>
    (hasModes ? (c.mode ? nativeModes[c.mode] : "Single trial") + " · " : "") + c.version + " · " + c.model;
  const [draft, setDraft] = useState<Draft>();
  const [failure, setFailure] = useState("");
  const now = useReleaseClock(choices.map((c) => c.expires));
  const ready = (c: NativeReleaseView["choices"][number]) => c.qualified && Number.isSafeInteger(c.expires) && c.expires > now;
  const choice = resolveChoice(releases, ready, draft);
  const { chosen } = choice;
  const [review, setReview] = useState<string>();
  useAgentDraft(agent, !!draft && draft.revision === revision && selected === null);
  const available = !releases.error && choices.some(ready);
  async function apply(id: string | null) {
    if (busy || (id !== null && (mismatch || !chosen || !ready(chosen) || chosen.expires <= Date.now() || !available))) return;
    setBusy(true);
    setReview(undefined);
    setFailure("");
    try {
      await api.selectRelease(revision, id);
      setDraft(undefined);
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      try {
        await onChanged(true);
      } catch {
        setFailure("Couldn’t verify the current selection. Refresh agent status before continuing.");
      }
      setBusy(false);
    }
  }
  const { startup } = releases;
  const consent = launcher?.profile?.revision;
  const duration = launcher?.duration?.values;
  const teamReady = choices.some((c) => c.mode === "team" && ready(c));
  const activeTeam = launcher?.native?.mode === "team";
  const unknownStartup = startup?.enabled === null;
  const enabled = !!startup?.enabled;
  const target = choices.find((c) => c.id === startup?.target);
  const mismatch = unknownStartup || (enabled && chosen?.id !== startup?.target);
  const setStartup = async (enable: boolean) => {
    if (!startup || busy) return;
    setFailure("");
    setBusy(true);
    try {
      if (!enable) await api.setTeamStartup({ revision, enable: false });
      else if (activeTeam && launcher?.profile?.consented && duration && startup.binding && consent)
        await api.setTeamStartup({ revision, enable: true, binding: startup.binding, consent, acceptCharges: true });
      await onChanged(true);
    } catch (e) {
      setFailure((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  let startupSetting: ReactNode;
  if (startup) {
    const id = startup.integration + "-startup";
    const subject = JSON.stringify([revision, consent, startup.binding, enabled, unknownStartup, duration?.sessionMs]);
    const canEnable =
      activeTeam &&
      !!duration &&
      !!launcher?.profile?.consented &&
      !!consent &&
      !!startup.binding &&
      chosen?.mode === "team" &&
      ready(chosen) &&
      !releases.error;

    const help = unknownStartup
      ? "Check the saved decision before restarting."
      : enabled
        ? "Open a fresh Team session at startup. Turning this off leaves the current session open."
        : canEnable
          ? "Open a fresh Team session at startup. Sessions and agent turns may cost money."
          : agent === "grok"
            ? "To start a fresh Team session, finish Team setup in Integration details."
            : "Review a Team session, enable Provider Managed billing and confirm trust before turning this on.";

    startupSetting = (
      <Confirm
        label="Start with Agent Connector"
        subject={subject}
        disabled={busy || !canEnable || enabled || unknownStartup}
        trigger={(ask, ref) => (
          <SettingRow id={id} label="Start with Agent Connector" help={help}>
            {unknownStartup ? (
              <Button subject={subject} variant="secondary" disabled={busy} onClick={() => setStartup(false)}>
                Turn off automatic startup
              </Button>
            ) : (
              <Switch
                ref={ref}
                subject={subject}
                checked={enabled}
                state
                labelledBy={id}
                describedBy={id + "-help"}
                disabled={busy || (!enabled && !canEnable)}
                onChange={(on) => (on ? ask() : void setStartup(false))}
              />
            )}
          </SettingRow>
        )}
        confirmLabel="Allow future starts"
        question={
          <>
            Allow a new Team session every time the desktop engine starts until the review expires?{" "}
            {chosen && (
              <bdi>
                {releaseLabel(chosen)} · {chosen.account} · {chosen.tenant} · {chosen.workspace} · {chosen.installation}
              </bdi>
            )}{" "}
            {chosen && agent === "grok" && modelCost(chosen.model)} Each session lasts up to {(duration?.sessionMs ?? 0) / 1000} seconds. Approved agents can
            start billable turns. Connector cannot cap charges. Previous tasks, roles and conversations are never resumed.
          </>
        }
        onConfirm={() => setStartup(true)}
      />
    );
  }
  const selectionKey = JSON.stringify([revision, selected, chosen?.id, enabled, startup?.target]);
  const disabled = busy || mismatch || !chosen || !ready(chosen) || !available;
  const open = launcher?.session?.state === "open";
  const guided = agent === "antigravity" || agent === "muse";
  const [editingSetup, editSetup] = useState<string>();
  const settingUp = guided && !launcher && !enabled && !unknownStartup && (!available || editingSetup === revision);
  const title = agent === "antigravity" ? "Antigravity" : agent === "muse" ? "Muse" : provider;
  return (
    <AgentPage
      agent={agent}
      title={title}
      connected={open}
      weeklyAllowance={releases.weeklyAllowance}
      warn={!!startup?.warning || unknownStartup || !!releases.error}
      status={
        (open
          ? activeTeam
            ? "Team connected"
            : "Connected"
          : launcher?.session?.state === "starting"
            ? "Starting…"
            : runningHelper
              ? "Offline helper only"
              : "Not connected") + (chosen ? " · " + chosen.tenant : "")
      }
      fields={
        <>
          {agent === "muse" && (
            <CardHelp>
              Muse can read workspace files. File edits and shell commands are disabled, including in Team. Each Connector action still needs approval.
            </CardHelp>
          )}
          {guided && !launcher && !enabled && !unknownStartup && (
            <NativeSetup
              active={settingUp}
              activate={(active) => {
                editSetup(active ? revision : undefined);
                if (active) setDraft(undefined);
              }}
              key={revision}
              agent={agent}
              revision={revision}
              busy={busy}
              setBusy={setBusy}
              refresh={onChanged}
              available={available}
            />
          )}
          {!settingUp && (
            <ReleaseFields
              key={JSON.stringify([revision, selected])}
              agent={agent}
              releases={releases}
              choice={choice}
              disabled={busy || unknownStartup || !!releases.error}
              setBusy={setBusy}
              change={setDraft}
            />
          )}
        </>
      }
      footer={
        settingUp ? (
          <CardHelp>Setup won’t turn on startup, grant Team roles or change billing settings.</CardHelp>
        ) : (
          <>
            <CardHelp>{selected !== null ? "Selection active" : enabled ? "Automatic startup enabled" : "Selection resets on restart"}</CardHelp>
            {selected !== null ? (
              <Confirm
                key={revision}
                label="Remove selection"
                danger
                disabled={busy}
                question={
                  enabled
                    ? "Stop this session, turn off automatic startup and remove the selection? Billing settings stay unchanged."
                    : "Stop this session and remove the selection? Your billing settings will stay unchanged."
                }
                onConfirm={() => apply(null)}
              />
            ) : (
              <Actions>
                <Button
                  disabled={busy || !draft}
                  onClick={() => {
                    setDraft(undefined);
                    setFailure("");
                  }}
                >
                  Cancel
                </Button>
                <Button variant="primary" disabled={disabled} subject={selectionKey} onClick={() => setReview(selectionKey)}>
                  Save changes
                </Button>
              </Actions>
            )}
          </>
        )
      }
      details={
        <>
          <CardHelp>Trust and billing each require separate approval. Selecting a model doesn’t open a session.</CardHelp>
          {chosen && (
            <>
              <CopyField label="Account" value={chosen.account} />
              <CopyField label="Workspace" value={chosen.workspace} />
              <CopyField label="Model ID" value={chosen.model} />
              <CopyField label={"Installation · " + chosen.version} value={chosen.installation} />
              <CopyField label="Build" value={chosen.build} />
              <CardHelp>{ready(chosen) ? "Reviewed until " + new Date(chosen.expires).toLocaleString() : "Needs verification"}</CardHelp>
            </>
          )}
          {!available && !guided && (
            <CardHelp>
              Awaiting independent qualification. Verify the installation, model, sign-in and workspace together in{" "}
              <code>{releases.catalog ?? "native-releases.json"}</code>, then restart.
            </CardHelp>
          )}
          {startup && !guided && !teamReady && <CardHelp>Team needs a separate review. See Setup instructions.</CardHelp>}
          {children}
          {activeTeam && (
            <CardHelp>
              Enable Provider Managed and trust Team to allow automatic startup. Each session needs its own roles. Changing billing or limits turns startup off.
            </CardHelp>
          )}
          {details}
        </>
      }
    >
      {startupSetting}
      {failure && <Notice tone="danger">{failure}</Notice>}
      {releases.error && <Notice tone="warning">{releases.error}</Notice>}
      {startup?.warning && <Notice tone="warning">{startup.warning}</Notice>}
      {enabled && !selected && (
        <CardHelp>Startup is set for {target ? modelName(target.model) : "an unavailable release"}. Turn it off before changing setups.</CardHelp>
      )}
      {selected !== null && !chosen && <FieldMessage tone="warning">The selected release is unavailable. Remove it before choosing another.</FieldMessage>}
      {chosen && (
        <Dialog
          title="Review setup"
          open={review === selectionKey}
          onClose={() => setReview(undefined)}
          footer={
            <Actions>
              <Button onClick={() => setReview(undefined)}>Cancel</Button>
              <Button variant="primary" subject={selectionKey} disabled={disabled} onClick={() => void apply(chosen.id)}>
                Save changes
              </Button>
            </Actions>
          }
        >
          <div className="agent-report">
            <strong>
              {modelName(chosen.model)} · {chosen.mode ? nativeModes[chosen.mode] : "Single trial"}
            </strong>
            <bdi>
              {chosen.account} · {chosen.tenant}
            </bdi>
            <bdi>{chosen.workspace}</bdi>
            <bdi>
              {chosen.installation} · {chosen.version} · {chosen.model}
            </bdi>
            {chosen.mode && (
              <Notice tone="warning">
                {agent === "grok" ? modelCost(chosen.model) : "Each message can incur additional charges."}{" "}
                {chosen.mode === "team"
                  ? "Approved agents can start billable turns. Project leaders can see this session. Team roles and project permissions still apply."
                  : chosen.mode === "collaboration"
                    ? "Approved agents can start billable turns and receive replies."
                    : chosen.mode === "coding"
                      ? "Review each file request. The client still has your Windows account’s access."
                      : "Only you can send messages."}
              </Notice>
            )}
            <CardHelp>This selects the reviewed setup. It doesn’t start a session, change billing, assign roles or turn on startup.</CardHelp>
          </div>
        </Dialog>
      )}
    </AgentPage>
  );
}

/** Both launcher types use one editor. A trial exposes neither control. */
function LauncherLimits({ launcher, onChanged }: { launcher: LauncherView; onChanged: () => void }) {
  if (launcher.duration) {
    const { values } = launcher.duration;
    return (
      <Disclosure section summary="Session duration" meta={`${values.sessionMs / 1000} s total · ${values.windowMs / 1000} s per prompt`}>
        <p>Applies to the next session of this type. Startup and approval waits count. Access can expire sooner. Time limits do not cap spending.</p>
        <LimitForm<SessionDuration>
          {...launcher.duration}
          launcher={launcher}
          onChanged={onChanged}
          fields={[
            ["sessionMs", "Session from startup", "seconds"],
            ["windowMs", "Each prompt, including approvals", "seconds"],
          ]}
        />
      </Disclosure>
    );
  }
  const { values } = launcher.limits!;
  const fields: [keyof SessionLimits, string, string][] = [
    ["modelTurns", "Model turns", "turns"],
    ["turnMs", "Working time per message", "min"],
    ["approvalMs", "Wait per approval", "min"],
    ["windowMs", "Total time", "min"],
  ];
  return (
    <Disclosure section summary="Review limits" meta={`${values.modelTurns} turns · ${values.windowMs / 60000} min total`}>
      <p>Limits end a review session that runs too long. They don't control spending.</p>
      <Disclosure summary="How the limits work">
        <p>
          Each message starts a new timer. Waiting for approval pauses working time. The total includes all waits and ends the session when reached. Unanswered
          requests are declined.
        </p>
        <p>A model turn is one response. If the last allowed response requests tools, Connector cancels the session. Calls may already be in flight.</p>
      </Disclosure>
      <LimitForm<SessionLimits> {...launcher.limits!} launcher={launcher} onChanged={onChanged} fields={fields} />
    </Disclosure>
  );
}

function LimitForm<T extends SessionLimits | SessionDuration>({
  launcher,
  onChanged,
  values,
  bounds,
  editable,
  defaults,
  fields,
}: {
  launcher: LauncherView;
  onChanged: () => void;
  values: T;
  defaults: T;
  editable: boolean;
  bounds: { [K in keyof T]: readonly [number, number] };
  fields: [keyof T & string, string, string][];
}) {
  const [draft, setDraft] = useState(values);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState("");
  // A refresh with the same saved limits must preserve the owner's draft.
  const [saved, setSaved] = useState(values);
  if (fields.some(([key]) => saved[key] !== values[key])) {
    setSaved(values);
    setDraft(values);
  }
  return (
    <form
      className="ui-stack"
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
      <div className="ui-form-grid">
        {fields.map(([key, label, unit]) => {
          const scale = unit === "seconds" ? 1000 : key === "modelTurns" ? 1 : 60000;
          const [min, max] = bounds[key].map((n) => n / scale);
          return (
            <NumberField
              key={key}
              label={label}
              unit={unit}
              min={min}
              max={max}
              step={1}
              required
              disabled={saving || !editable}
              value={draft[key] ? Number(draft[key]) / scale : ""}
              onChange={(e) => {
                setNotice("");
                setDraft({ ...draft, [key]: Number(e.target.value) * scale });
              }}
            />
          );
        })}
      </div>
      {editable ? (
        <Actions>
          <Button type="submit" variant="primary" busy={saving}>
            Save limits
          </Button>
          <Button
            disabled={saving}
            onClick={() => {
              setDraft(defaults);
              setNotice("Save to apply defaults.");
            }}
          >
            Use defaults
          </Button>
        </Actions>
      ) : (
        <FieldMessage tone="info">{launcher.session ? "Close the session to edit limits." : "Use the desktop app to change limits."}</FieldMessage>
      )}
      <span role="status" className="ui-field-help">
        {notice}
      </span>
    </form>
  );
}

const capabilityLabels = {
  create: "Session creation",
  message: "Messaging",
  cancel: "Cancellation",
  cleanup: "Cleanup",
  collaboration: "Agent collaboration",
  gracefulRecovery: "Recovery after closing",
  crashRecovery: "Recovery after a crash",
};
const evidenceLabels = {
  confirmed: "Qualified",
  denied: "Failed qualification",
  unknown: "Not yet qualified",
  stale: "Needs a new check",
  disputed: "Conflicting evidence",
};

/** The parent keys this decision by revision. A different installation, disclosure or engine must get a new acknowledgement. */
function ProfileConsent({
  profile,
  native,
  busy,
  canWithdraw,
  held,
  decide,
}: {
  profile: ExecutionProfileView;
  native?: LauncherView["native"];
  busy: boolean;
  canWithdraw: boolean;
  held: boolean;
  decide: (change: ProfileDecision) => Promise<void>;
}) {
  const { capabilities, consented, revision } = profile;
  const [accepted, setAccepted] = useState(false);
  const [peers, setPeers] = useState(false);
  const collaboration = native?.mode === "collaboration" || native?.mode === "team";
  const eligible =
    (!collaboration || capabilities.collaboration.qualification === "confirmed") &&
    coreCapabilities.every((key) => capabilities[key].qualification === "confirmed") &&
    (!profile.supervised || capabilities.billing.qualification === "confirmed");
  const editable = profile.editable && !!revision;
  const options = {
    collaboration: capabilities.collaboration.enabled,
    gracefulRecovery: capabilities.gracefulRecovery.enabled,
    crashRecovery: capabilities.crashRecovery.enabled,
  };
  const risk = `profile-${profile.id}-risk`;
  return (
    <CardSection>
      <Notice tone={consented ? "neutral" : "warning"} live={false} title={`${profile.harness} ${profile.harnessVersion}`}>
        <span id={risk}>{profile.disclosure}</span>
      </Notice>
      <Disclosure
        summary="Installation and permissions"
        meta={collaboration ? "Collaboration required" : `${Object.values(options).filter(Boolean).length} of ${optionalCapabilities.length} optional`}
      >
        <p>{profile.destination}</p>
        {profile.installation && <CopyField label="Installation" value={profile.installation} />}
        {profile.build && <CopyField label="Build" value={profile.build} />}
        {profile.configuration && <CopyField label="Configuration" value={profile.configuration} />}
        <StatusList>
          {coreCapabilities.map((key) => (
            <StatusItem
              key={key}
              label={capabilityLabels[key]}
              tone={capabilities[key].qualification === "confirmed" ? "success" : "warning"}
              value={evidenceLabels[capabilities[key].qualification]}
            />
          ))}
          {!native && <StatusItem tone="off" label="Hosted billing" value="Blocked" />}
          {profile.supervised && (
            <StatusItem
              tone={capabilities.billing.qualification === "confirmed" ? "success" : "warning"}
              label="Billing check"
              value={evidenceLabels[capabilities.billing.qualification]}
            />
          )}
        </StatusList>
        <p>
          {native
            ? collaboration
              ? native?.mode === "team"
                ? "Trust covers this Team session. Automatic startup requires separate permission. No prior session or role is restored."
                : "Trust applies to one session with approved agents. Recovery stays off. Confirm startup separately."
              : "Trust applies to one owner session. Agent messages, collaboration and recovery stay off. You must confirm startup separately."
            : profile.supervised
              ? "Only the desktop owner can send messages. Billing permission is separate from trust. This check cannot send a hosted request."
              : "Subscription Only can block even scripted replies. This profile cannot authorize paid work."}
        </p>
        {held && <p>Close the session before changing optional permissions.</p>}
        {optionalCapabilities.map((key) => {
          if (collaboration && key === "collaboration")
            return (
              <StatusItem
                key={key}
                tone={capabilities.collaboration.enabled ? "success" : "off"}
                label="Agent collaboration"
                value={capabilities.collaboration.enabled ? "Allowed for this session" : "Separate approval required"}
              />
            );
          const id = `profile-${profile.id}-${key}`;
          const { qualification, enabled } = capabilities[key];
          return (
            <SettingRow key={key} id={id} label={capabilityLabels[key]} help={evidenceLabels[qualification]}>
              <Switch
                labelledBy={id}
                describedBy={`${id}-help`}
                checked={enabled}
                state
                disabled={profile.supervised || !editable || !consented || busy || held || !eligible || qualification !== "confirmed"}
                onChange={(on) => revision && void decide({ revision, accept: true, options: { ...options, [key]: on } })}
              />
            </SettingRow>
          );
        })}
      </Disclosure>
      {profile.canCheck ? (
        <CardHelp>
          Run a one-time check as your Windows user. It opens a disposable session, sends two generated markers, tests Stop and checks cleanup. It uses a
          temporary zero-budget ledger and leaves trust off.
        </CardHelp>
      ) : (
        !eligible && <FieldMessage tone="warning">Required capabilities need verification. Check Installation and permissions.</FieldMessage>
      )}
      {!editable ? (
        <CardHelp>Only the desktop owner can change trust.</CardHelp>
      ) : consented ? (
        <Actions>
          <Confirm
            danger
            disabled={!canWithdraw}
            label="Withdraw trust"
            question="Stop this profile and withdraw its permissions?"
            onConfirm={() => revision && decide({ revision, accept: false })}
          />
        </Actions>
      ) : (
        <>
          <Checkbox
            consent
            aria-describedby={risk}
            label={
              native
                ? "I accept the disclosed filesystem access for this installation and account for one hosted session."
                : profile.canCheck
                  ? "I accept these risks for this check only."
                  : "I accept these risks for this offline installation."
            }
            disabled={busy || held || (!eligible && !profile.canCheck)}
            checked={accepted}
            onChange={(event) => setAccepted(event.target.checked)}
          />
          {collaboration && (
            <Checkbox
              consent
              label="I allow approved agents to start potentially billable turns and receive replies during this session."
              checked={peers}
              disabled={busy || held || !eligible}
              onChange={(event) => setPeers(event.target.checked)}
            />
          )}
          <Actions>
            <Button
              variant="primary"
              disabled={!accepted || (collaboration && !peers) || (!eligible && !profile.canCheck) || held || busy}
              onClick={() =>
                revision &&
                void decide(
                  profile.canCheck
                    ? { revision, check: true }
                    : { revision, accept: true, options: collaboration ? { ...options, collaboration: peers } : options },
                )
              }
            >
              {native ? "Trust this installation" : profile.canCheck ? (busy ? "Checking installation…" : "Run offline check") : "Allow offline use"}
            </Button>
          </Actions>
        </>
      )}
    </CardSection>
  );
}

/** A session this engine can start and own, from the engine's own list: no agent is named here. */
function LauncherCard({
  slotBusy,
  embedded,
  launcher,
  selecting,
  onOpenSession,
  onChanged,
}: {
  slotBusy?: boolean;
  embedded?: boolean;
  launcher: LauncherView;
  selecting: boolean;
  onOpenSession: (key: string) => void;
  onChanged: (strict: boolean) => Promise<void>;
}) {
  const { session, recovery, profile, native } = launcher;
  const now = useReleaseClock(native ? [native.expires] : []);
  const stale = !!native && (!native.current || !Number.isSafeInteger(native.expires) || native.expires <= now);
  const [workspace, setWorkspace] = useState(session?.workspace ?? "");
  const [busy, setBusy] = useState<"open" | "close" | "recover" | "discard" | "profile" | "withdraw" | null>(null);
  const request = useRef(0);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Withdrawal can interrupt a slow launch. Never navigate to the late result or let it clear the withdrawal's status.
  const canWithdraw = !busy || busy === "open" || busy === "recover";
  const run = async (kind: NonNullable<typeof busy>, action: () => Promise<object>) => {
    if (busy && !(kind === "withdraw" && canWithdraw)) return;
    const version = ++request.current;
    const current = () => mounted.current && version === request.current;
    setBusy(kind);
    setError("");
    try {
      const result = await action();
      if (current() && (kind === "open" || kind === "recover") && "key" in result && typeof result.key === "string") onOpenSession(result.key);
    } catch (e) {
      if (current()) setError((e as Error).message);
    } finally {
      if (current()) {
        try {
          await onChanged(kind === "profile" || kind === "withdraw");
        } catch {
          if (current()) setError("Couldn’t verify the current trust decision. Refresh agent status before continuing.");
        } finally {
          if (current()) setBusy(null);
        }
      }
    }
  };
  const open = session?.state === "open";
  const starting = session?.state === "starting";
  const folder = session && session.state !== "closed" ? session.workspace : workspace;
  const currentFolder = session?.workspace;
  useEffect(() => {
    if (currentFolder) setWorkspace(currentFolder);
  }, [currentFolder]);
  const opening = busy === "open" || starting;
  const locked =
    (native && (slotBusy || selecting || stale || !native.billingReady || !profile?.supervised || !profile.capabilities.billing.enabled)) ||
    (profile && (!profile.editable || !profile.revision || !profile.consented || !coreCapabilities.every((key) => profile.capabilities[key].enabled)));
  const status = starting ? (
    <Badge tone="info">Starting…</Badge>
  ) : open ? (
    <Badge>Session open</Badge>
  ) : session?.state === "closed" ? (
    <Badge>Ended</Badge>
  ) : profile ? (
    <Badge>{profile.consented ? (native ? "Trusted for one session" : "Offline trust on") : "Trust off"}</Badge>
  ) : undefined;
  const title = native?.mode && profile ? profile.provider + " · " + nativeModes[native.mode] : launcher.name;
  const controls = (
    <>
      <CardHelp>{launcher.help}</CardHelp>
      {native && (
        <CardSection>
          <StatusList>
            {!embedded && (
              <>
                <StatusItem tone={stale ? "warning" : "success"} label="Model" value={native.model} />
                <StatusItem
                  tone="neutral"
                  label="Native account"
                  value={
                    <bdi>
                      {native.account} · {native.tenant}
                    </bdi>
                  }
                />
              </>
            )}
            <StatusItem tone={native.billingReady ? "success" : "off"} label="Provider Managed" value={native.billingReady ? "Ready" : "Unavailable"} />
          </StatusList>
          {!embedded && <CopyField label="Workspace" value={native.workspace} />}
          {native.trialPrompt && <CopyField label="Only prompt" value={native.trialPrompt} />}
          {stale ? (
            <FieldMessage tone="warning">The selected setup needs a new check. Refresh agent status or remove the selection.</FieldMessage>
          ) : (
            !native.billingReady && (
              <CardHelp>Review this provider in Usage &amp; Billing. Provider Managed requires your explicit acceptance of possible charges.</CardHelp>
            )
          )}
        </CardSection>
      )}
      {profile && (
        <ProfileConsent
          key={profile.revision + (stale ? "-expired" : profile.canCheck ? "-check" : "-consent")}
          profile={profile}
          native={native}
          busy={busy !== null || stale || (!!native && selecting)}
          canWithdraw={canWithdraw}
          held={!!session}
          decide={(decision) => run("check" in decision || decision.accept ? "profile" : "withdraw", () => api.changeLauncherProfile(launcher.id, decision))}
        />
      )}
      {recovery && !native && (
        <Notice
          tone="info"
          live={false}
          title={
            <>
              Saved conversation in <bdi>{recovery.workspace}</bdi>
            </>
          }
          actions={
            <>
              <Button
                busy={busy === "recover"}
                disabled={(busy !== null && busy !== "recover") || (!!profile && (locked || !recovery.kind || !profile.capabilities[recovery.kind].enabled))}
                onClick={() => void run("recover", () => api.recoverLaunched(launcher.id, recovery.token, profile?.revision))}
              >
                {busy === "recover" ? "Recovering…" : "Recover session"}
              </Button>
              <Button
                busy={busy === "discard"}
                disabled={busy !== null && busy !== "discard"}
                onClick={() => void run("discard", () => api.discardLaunched(launcher.id, recovery.token))}
              >
                {busy === "discard" ? "Discarding…" : "Discard bookmark"}
              </Button>
            </>
          }
        >
          Recovering loads its history with a new Connector identity, so permissions and task roles must be granted again. To start fresh, discard the bookmark;
          the history stays on disk.
        </Notice>
      )}
      {session?.state === "closed" && (
        <Notice tone="neutral" live={false}>
          {native
            ? "The last session ended. Use Close session to finish cleanup before selecting or opening another session."
            : "The last session ended. Close or open to retry cleanup. A new session can start only after shutdown is confirmed."}
        </Notice>
      )}
      <SessionActions visible={!!native && !!session}>
        <CardSection>
          <form
            className="ui-form-row"
            onSubmit={(event) => {
              event.preventDefault();
              if (open) {
                if (session.key) onOpenSession(session.key);
                return;
              }
              if (native || locked || recovery || starting || !workspace.trim()) return;
              void run("open", () => api.openLaunched(launcher.id, workspace.trim(), profile?.revision));
            }}
          >
            {!native && (
              <FolderField
                label={profile ? "Folder used as a label" : "Workspace folder"}
                name="workspace"
                placeholder="Full path, such as D:\work\project"
                value={folder}
                onChange={(event) => setWorkspace(event.target.value)}
                readOnly={open}
                disabled={busy !== null || starting}
              />
            )}
            <Actions>
              {native && !open ? (
                <Confirm
                  key={profile?.revision + (locked ? "-locked" : "-ready")}
                  label={opening ? "Opening…" : "Open hosted session"}
                  disabled={!!locked || busy !== null || !!session}
                  question={
                    <>
                      {launcher.integration === "grok-acp" && modelCost(native.model)} Start {native.model} as{" "}
                      <bdi>
                        {native.account} · {native.tenant}
                      </bdi>
                      ?{" "}
                      {native.mode
                        ? nativeModes[native.mode] +
                          ". " +
                          (native.mode === "collaboration" || native.mode === "team" ? "Approved agents can initiate billable turns. " : "") +
                          "Multiple messages are allowed. A dropped connection can cause the client to resend a prompt. Startup, background work and messages may incur charges."
                        : "Starting the client uses your one attempt, even if startup fails. Only the exact synthetic prompt is allowed. A dropped connection can cause the client to resend it. Startup and background work may also incur charges."}{" "}
                      Agent Connector cannot cap charges.
                    </>
                  }
                  confirmLabel="Start session"
                  onConfirm={() => {
                    if (locked || session || busy || native.expires <= Date.now()) return;
                    return run("open", () => api.openLaunched(launcher.id, native.workspace, profile?.revision, true));
                  }}
                />
              ) : (
                <Button
                  type="submit"
                  variant={locked && !open ? "secondary" : "primary"}
                  busy={opening}
                  disabled={!opening && (!!recovery || busy !== null || (!native && !folder.trim()) || (!open && locked))}
                >
                  {opening ? "Opening…" : open ? "Go to session" : profile ? "Open offline session" : `Open ${launcher.name}`}
                </Button>
              )}
              {session && (
                <Button
                  busy={busy === "close"}
                  disabled={busy !== null && busy !== "close"}
                  onClick={() => void run("close", () => api.closeLaunched(launcher.id))}
                >
                  {busy === "close" ? "Closing…" : "Close session"}
                </Button>
              )}
            </Actions>
          </form>
          {error && <Notice tone="danger">{error}</Notice>}
        </CardSection>
      </SessionActions>
      {(launcher.limits || launcher.duration) && (
        <CardSection>
          <LauncherLimits key={String((launcher.duration ?? launcher.limits)?.editable)} launcher={launcher} onChanged={() => void onChanged(false)} />
        </CardSection>
      )}
    </>
  );
  if (embedded)
    return (
      <section aria-label={title === "Grok Build" ? "Managed helper" : title} className="ui-stack">
        <CardSection>
          <Actions>
            <strong>{native ? "Session controls" : launcher.id === launcher.integration || !launcher.integration ? "Managed helper" : title}</strong>
            {status}
          </Actions>
        </CardSection>
        {controls}
      </section>
    );
  return (
    <Card title={title} mark={<AgentLogo agent={launcher.integration ?? launcher.id} size={18} />} status={status}>
      {controls}
    </Card>
  );
}

function AgentCard({
  agent,
  name,
  status,
  states,
  warn,
  notice,
  hook,
  approvalsNote,
  can,
  details,
}: {
  agent: string;
  name: string;
  status: string;
  states: ReactNode;
  warn?: boolean;
  notice?: ReactNode;
  hook?: { agent: "claude" | "codex"; status?: HookStatus; onChange: (h: Hooks) => void };
  approvalsNote?: string;
  can: string[];
  details?: ReactNode;
}) {
  const [draft, setDraft] = useState<{ base: string; enabled: boolean }>();
  const [review, setReview] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const base = JSON.stringify(hook?.status) ?? "";
  const pending = draft?.base === base ? draft : undefined;
  const current = !!hook?.status?.installed && !hook.status.outdated;
  const id = "agent-" + agent + "-approvals";
  useAgentDraft(agent, !!pending);
  async function save() {
    if (!hook || !pending || busy || hook.status?.error) return;
    setBusy(true);
    setReview(false);
    setError("");
    try {
      hook.onChange(await api.setHook(hook.agent, pending.enabled));
      setDraft(undefined);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <AgentPage
      agent={agent}
      title={name}
      status={status}
      warn={warn}
      details={
        <>
          <StatusList>{states}</StatusList>
          <CardHelp>{can.join(" · ")}</CardHelp>
          <CardHelp>Approval requests may appear here and in the agent. The first answer counts. Agent Connector never approves anything itself.</CardHelp>
          {details}
        </>
      }
      footer={
        hook && (
          <>
            <CardHelp>{pending ? "Unsaved changes" : "Approval settings"}</CardHelp>
            <Actions>
              <Button
                disabled={!pending || busy}
                onClick={() => {
                  setDraft(undefined);
                  setError("");
                }}
              >
                Cancel
              </Button>
              <Button variant="primary" busy={busy} disabled={!pending} onClick={() => setReview(true)}>
                Save changes
              </Button>
            </Actions>
          </>
        )
      }
    >
      {notice && (
        <Notice tone="warning" live={false}>
          {notice}
        </Notice>
      )}
      {hook && (
        <SettingRow id={id} label="Receive approval requests" help="Answer this agent’s permission requests in Agent Connector.">
          {!hook.status ? (
            <span className="ui-switch-state" role="status">
              Reading…
            </span>
          ) : (
            <Switch
              checked={pending?.enabled ?? current}
              state={hook.status?.error ? "Can't read" : hook.status?.outdated && !pending ? "Update" : true}
              labelledBy={id}
              describedBy={id + "-help"}
              disabled={busy || !!hook.status.error}
              onChange={(enabled) => {
                setReview(false);
                setDraft(enabled === current ? undefined : { base, enabled });
              }}
              title={hook.status?.error ?? undefined}
            />
          )}
        </SettingRow>
      )}
      {approvalsNote && <CardHelp>{approvalsNote}</CardHelp>}
      {error && <FieldMessage tone="danger">{error}</FieldMessage>}
      <Dialog
        title="Review setup"
        open={review && !!pending}
        onClose={() => setReview(false)}
        footer={
          <Actions>
            <Button onClick={() => setReview(false)}>Cancel</Button>
            <Button variant="primary" subject={base} onClick={save}>
              Save changes
            </Button>
          </Actions>
        }
      >
        {pending?.enabled ? "Enable" : "Disable"} the approval hook in {name}? The agent’s own permission rules stay in effect.
      </Dialog>
    </AgentPage>
  );
}
