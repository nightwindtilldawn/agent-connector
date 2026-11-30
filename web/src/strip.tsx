// The screen-edge strip (Stage 5): what's waiting for you, while you work in
// other apps. Maximum awareness, minimum interruption: one row per waiting
// session, most urgent first, from the same list as the workbench's top bar
// (waiting.ts); a click opens that conversation in the workbench. It only
// reads: answering happens in the workbench, never here.
//
// Presentation (waiting.ts → stripView): nothing waiting, nothing shown; one
// session, a lone row; more, a list under a header, at most five rows (fewer
// on a short screen), the rest counted with a link to the next; collapsed, a
// small counter. A collapse or expand chosen here holds (stripPrefs.ts).
//
// It runs in the app's strip window (app/main.mjs), whose preload offers
// `open(key)`, `layout(...)` (the window's size and the preferences that place
// and show it) and `onRoom(...)` (how much height it may use). Opened in a
// plain browser, it still lists, and a click opens the workbench in that tab.
import { StrictMode, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS, api, subscribe, type PendingRequest, type Session } from "./api.ts";
import { setStripPrefs, useStripPrefs, type StripPrefs } from "./stripPrefs.ts";
import { fitRows, keepOrder, shortAge, stripView, waitingRows, waitingSummary, type WaitingRow } from "./waiting.ts";
import "./styles.css";

interface StripBridge {
  open: (key: string) => void;
  layout: (l: { width: number; height: number; count: number } & Pick<StripPrefs, "enabled" | "showWhen" | "position">) => void;
  onRoom: (listener: (height: number) => void) => void;
}
declare global {
  interface Window {
    strip?: StripBridge;
  }
}

/** The key Settings keeps the theme under (Settings.tsx). */
const THEME_KEY = "theme";
/** The window's width: the list, or the compact counter. */
const LIST_WIDTH = 340;
const COMPACT_WIDTH = 240;

/** The workbench's theme choice (same origin, same storage), kept in step when it changes there. */
function applyTheme() {
  let theme: string | null = null;
  try {
    theme = localStorage.getItem(THEME_KEY);
  } catch {} // storage off: follow the system
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
}

function open(key: string) {
  if (window.strip) window.strip.open(key);
  else window.location.href = `/?session=${encodeURIComponent(key)}`;
}

const providerName = (agent: string) => AGENTS[agent]?.name ?? agent;

function Chevron({ dir }: { dir: "right" | "up" | "down" }) {
  const d = dir === "right" ? "M6 4l4 4-4 4" : dir === "up" ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4";
  return (
    <svg className="strip-chevron" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true">
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Bell() {
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
      <path
        d="M8 2.2a3.6 3.6 0 0 0-3.6 3.6v2.1c0 .6-.2 1.2-.6 1.7l-.8 1h10l-.8-1c-.4-.5-.6-1.1-.6-1.7V5.8A3.6 3.6 0 0 0 8 2.2zM6.6 12.6a1.5 1.5 0 0 0 2.8 0"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** One waiting session: provider mark, title and what it waits on, how long, and a quiet chevron. The whole row opens it. */
function Row({ row, now }: { row: WaitingRow; now: number }) {
  const age = shortAge(row.since, now);
  const waited = row.reason === "agent" ? "last activity" : "waiting";
  return (
    <button
      type="button"
      className={`strip-row p${row.priority}`}
      onClick={() => open(row.key)}
      title={row.title}
      aria-label={`${providerName(row.agent)}: ${row.title}. ${row.what}.${age ? ` ${waited} ${age === "now" ? "just now" : `${age} ago`}.` : ""} Open in the workbench.`}
    >
      <AgentLogo agent={row.agent} size={20} />
      <span className="strip-text">
        <span className="strip-title">{row.title}</span>
        <span className="strip-what">{row.what}</span>
      </span>
      <span className="strip-age" title={row.reason === "agent" ? "Since the session's last activity" : undefined}>
        {age}
      </span>
      <Chevron dir="right" />
    </button>
  );
}

function Strip() {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [requests, setRequests] = useState<PendingRequest[]>([]);
  const [now, setNow] = useState(Date.now);
  // How much height the app allows (about 40% of the screen's work area).
  const [room, setRoom] = useState(432);
  const prefs = useStripPrefs();
  const box = useRef<HTMLDivElement>(null);
  // While the pointer is on the strip, rows keep the order they were drawn in.
  const [hovered, setHovered] = useState(false);
  const drawn = useRef<string[]>([]);

  useEffect(() => {
    let timer: number | undefined;
    let stale = false;
    const load = async () => {
      try {
        const [s, r] = await Promise.all([api.sessions(), api.requests()]);
        if (stale) return;
        setSessions(s);
        setRequests(r);
      } catch {
        // the engine isn't answering: show nothing rather than an old list
        setSessions([]);
        setRequests([]);
      }
    };
    load();
    // A burst of changes (twenty sessions at once) is one reload and one redraw, not twenty.
    const unsubscribe = subscribe(() => {
      clearTimeout(timer);
      timer = window.setTimeout(load, 250);
    });
    // Ages are in minutes: a redraw every 30 s is enough, and it changes no sizes.
    const clock = window.setInterval(() => setNow(Date.now()), 30_000);
    applyTheme();
    window.addEventListener("storage", applyTheme);
    window.strip?.onRoom((h) => Number.isFinite(h) && h > 0 && setRoom(h));
    return () => {
      stale = true;
      unsubscribe();
      clearTimeout(timer);
      clearInterval(clock);
      window.removeEventListener("storage", applyTheme);
    };
  }, []);

  const all = keepOrder(drawn.current, waitingRows(sessions, requests), hovered);
  // The app's global shortcut opens the first one here, so the strip and the shortcut always agree.
  (window as { stripFirst?: string | null }).stripFirst = all[0]?.key ?? null;
  const view = stripView(all.length, prefs.mode, prefs.manual, fitRows(room));
  const shown = view.kind === "list" ? all.slice(0, view.rows) : view.kind === "single" ? all.slice(0, 1) : [];
  const summary = waitingSummary(all);
  const sessionsWord = `${all.length} ${all.length === 1 ? "session" : "sessions"}`;
  useEffect(() => {
    drawn.current = all.map((r) => r.key);
  });

  // The window fits what's drawn; the app places it, and shows it only when it should.
  const { enabled, showWhen, position } = prefs;
  useLayoutEffect(() => {
    const height = view.kind === "hidden" || !box.current ? 0 : Math.ceil(box.current.getBoundingClientRect().height);
    const width = view.kind === "compact" ? COMPACT_WIDTH : LIST_WIDTH;
    window.strip?.layout({ width, height, count: view.kind === "hidden" ? 0 : all.length, enabled, showWhen, position });
  });

  if (view.kind === "hidden") return null;

  if (view.kind === "compact") {
    return (
      <div className="strip compact" ref={box}>
        <button
          type="button"
          className="strip-counter"
          onClick={() => setStripPrefs({ manual: "expanded" })}
          aria-label={`${all.length} waiting for you${summary ? `: ${summary}` : ""}. Show the list.`}
          title={summary ?? undefined}
        >
          <Bell />
          <span className="strip-counter-text">
            {all.length} waiting{summary && <span className="strip-counter-detail"> · {summary.split(" · ")[0]}</span>}
          </span>
          <Chevron dir="down" />
        </button>
      </div>
    );
  }

  return (
    <div
      className={`strip ${view.kind}`}
      ref={box}
      role="region"
      aria-label={`${sessionsWord} waiting for you`}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      {view.kind === "list" && (
        <div className="strip-head">
          <div className="strip-head-text">
            <span className="strip-head-title">Waiting for you</span>
            {view.overflow > 0 && summary && <span className="strip-head-summary">{summary}</span>}
          </div>
          <span className="strip-head-count">{sessionsWord}</span>
          <button
            type="button"
            className="strip-collapse"
            onClick={() => setStripPrefs({ manual: "collapsed" })}
            aria-label="Collapse to a counter"
            title="Collapse"
          >
            <Chevron dir="up" />
          </button>
        </div>
      )}
      <div className="strip-rows">
        {shown.map((row) => (
          <Row key={row.key} row={row} now={now} />
        ))}
      </div>
      {view.kind === "list" && view.overflow > 0 && (
        <button
          type="button"
          className="strip-more"
          onClick={() => open(all[view.rows].key)}
          aria-label={`${view.overflow} more waiting. Open the next one in the workbench.`}
        >
          <span>View {view.overflow} more</span>
          <Chevron dir="right" />
        </button>
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Strip />
  </StrictMode>,
);
