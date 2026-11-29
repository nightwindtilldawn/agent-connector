// Settings, opened from the gear beside the app's name: appearance and Claude
// Code approvals. A modal dialog: Escape or the backdrop closes it, focus
// starts inside and goes back to the gear.
import { useEffect, useRef, useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { api, type HookStatus } from "./api.ts";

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
  hook,
  setHook,
}: {
  open: boolean;
  onClose: () => void;
  theme: Theme;
  setTheme: (t: Theme) => void;
  hook: HookStatus | null;
  setHook: (h: HookStatus) => void;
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

        <section className="setting">
          <div className="setting-text">
            <h3>
              <AgentLogo agent="claude" size={14} /> Claude Code approvals
            </h3>
            <p>
              When on, Claude Code's permission requests also show here, and whichever side answers first wins. Off, Claude Code asks in its terminal only.
              {hook?.settings && (
                <>
                  {" "}
                  The hook lives in <code>{hook.settings}</code>.
                </>
              )}
            </p>
          </div>
          <HookSwitch status={hook} onChange={setHook} />
        </section>
      </div>
    </div>
  );
}

/** Turns Claude Code's approval hook on or off (it lives in ~/.claude/settings.json). */
function HookSwitch({ status, onChange }: { status: HookStatus | null; onChange: (s: HookStatus) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status) return <span className="muted small">Reading…</span>;
  const on = status.installed && !status.outdated;
  const flip = async () => {
    const enable = !on;
    if (!enable && !confirm("Turn off approvals in Agent Connector? Claude Code will ask in its terminal only.")) return;
    setBusy(true);
    setError(null);
    try {
      onChange((await api.setClaudeHook(enable)).claude);
    } catch (e) {
      setError(`Could not change Claude Code's settings: ${(e as Error).message}`);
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
        aria-label="Claude Code approvals"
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
