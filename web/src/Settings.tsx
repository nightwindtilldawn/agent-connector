// Settings, opened from the gear beside the app's name: appearance and Claude
// Code approvals. A modal dialog: Escape or the backdrop closes it, focus
// starts inside and goes back to the gear.
import { useEffect, useRef, useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { api, type HookStatus, type Hooks } from "./api.ts";
import { setViewPrefs, useViewPrefs, type DisplayMode, type Width } from "./viewPrefs.ts";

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
    } catch {}
  }, [theme]);
  return [theme, setTheme] as const;
}

export function SettingsDialog({
  open,
  onClose,
  theme,
  setTheme,
  hooks,
  setHooks,
}: {
  open: boolean;
  onClose: () => void;
  theme: Theme;
  setTheme: (t: Theme) => void;
  hooks: Hooks | null;
  setHooks: (h: Hooks) => void;
}) {
  const dialog = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  useEffect(() => {
    if (!open) return;
    opener.current = document.activeElement;
    dialog.current?.querySelector<HTMLElement>("button, input")?.focus();
    const keys = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "Tab" && dialog.current) {
        // Keep Tab inside the dialog.
        const items = [...dialog.current.querySelectorAll<HTMLElement>("button:not([disabled]), input:not([disabled]), [tabindex='0']")];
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
  }, [open, onClose]);
  if (!open) return null;
  return (
    <div className="modal-backdrop" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="settings-title" ref={dialog}>
        <div className="modal-head">
          <h2 id="settings-title">Settings</h2>
          <button className="icon-button" onClick={onClose} aria-label="Close settings" title="Close">
            ✕
          </button>
        </div>

        <section className="setting">
          <div className="setting-text">
            <h3>Appearance</h3>
            <p>System follows Windows. Remembered in this browser.</p>
          </div>
          <div className="theme" role="group" aria-label="Theme">
            {THEMES.map(([value, label]) => (
              <button key={value} className={theme === value ? "on" : ""} onClick={() => setTheme(value)} aria-pressed={theme === value}>
                {label}
              </button>
            ))}
          </div>
        </section>

        <ConversationDisplay />

        <section className="setting">
          <div className="setting-text">
            <h3>
              <AgentLogo agent="claude" size={14} /> Claude Code approvals
            </h3>
            <p>
              Claude Code's permission requests and questions also show here, and whichever side answers first wins. Off, Claude Code asks in its terminal only.
              {hooks?.claude?.settings && (
                <>
                  {" "}
                  The hook lives in <code>{hooks.claude.settings}</code>.
                </>
              )}
            </p>
          </div>
          <HookSwitch agent="claude" name="Claude Code" status={hooks?.claude ?? null} onChange={setHooks} />
        </section>

        <section className="setting">
          <div className="setting-text">
            <h3>
              <AgentLogo agent="codex" size={14} /> Codex approvals
            </h3>
            <p>
              Codex's permission requests (the app's and the CLI's) also show here; answer on either side. Codex runs the hook only after you trust it: in Codex, click <strong>Review hooks</strong> above the message box, then <strong>Allow all</strong>. It asks again if the hook changes.
              {hooks?.codex?.settings && (
                <>
                  {" "}
                  The hook lives in <code>{hooks.codex.settings}</code>.
                </>
              )}
            </p>
          </div>
          <HookSwitch agent="codex" name="Codex" status={hooks?.codex ?? null} onChange={setHooks} />
        </section>
        {hooks?.codex?.installed && (hooks.codex.trust === "untrusted" || hooks.codex.trust === "modified") && (
          <p className="setting-warning" role="status">
            {hooks.codex.trust === "modified" ? "The hook changed since you trusted it, so Codex skips it." : "Codex hasn't been told to trust the hook yet, so it skips it and its requests don't show here."}{" "}
            In Codex, open a chat and click <strong>Review hooks</strong> above the message box, then <strong>Allow all</strong> (or find Hooks in Codex's settings).
          </p>
        )}
        <section className="setting">
          <div className="setting-text">
            <h3>
              <AgentLogo agent="deepseek" size={14} /> DeepSeek Harness approvals
            </h3>
            <p>
              Come through Agent Connector's DeepSeek Harness plugin, with replies: run <code>npm run dsh-plugin:install</code> once. Answer here or in the Harness; the first answer wins.
            </p>
          </div>
        </section>
      </div>
    </div>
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
  const label = status.error ? "Settings unreadable" : status.outdated ? "Update" : on ? "On" : "Off";
  return (
    <span className="switch-wrap">
      <button
        className={`switch ${on ? "on" : ""}`}
        role="switch"
        aria-checked={on}
        aria-label={`${name} approvals`}
        disabled={busy || !!status.error}
        onClick={flip}
        title={status.error ?? undefined}
      >
        <span className="knob" />
      </button>
      <span className="small">{label}</span>
      {error && <span className="limits-error small">{error}</span>}
    </span>
  );
}

const MODES: Array<[DisplayMode, string, string]> = [
  ["default", "Default", "Readable summaries; finished work folded into one line."],
  ["compact", "Compact", "Tighter spacing, for long coding sessions."],
  ["raw", "Raw logs", "Every tool call on its own, with its own name, input and output, open."],
];
const WIDTHS: Array<[Width, string]> = [
  ["default", "Default"],
  ["wide", "Wide"],
];

/** How conversations are shown (same data in every mode), and how wide the column is. */
function ConversationDisplay() {
  const { mode, width } = useViewPrefs();
  return (
    <section className="setting setting-stack">
      <div className="setting-text">
        <h3>Conversations</h3>
        <p>{MODES.find(([m]) => m === mode)?.[2]} Remembered in this browser.</p>
      </div>
      <div className="setting-controls">
        <div className="theme" role="group" aria-label="Display mode">
          {MODES.map(([value, label]) => (
            <button key={value} className={mode === value ? "on" : ""} onClick={() => setViewPrefs({ mode: value })} aria-pressed={mode === value}>
              {label}
            </button>
          ))}
        </div>
        <div className="theme" role="group" aria-label="Column width">
          {WIDTHS.map(([value, label]) => (
            <button key={value} className={width === value ? "on" : ""} onClick={() => setViewPrefs({ width: value })} aria-pressed={width === value}>
              {label}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
