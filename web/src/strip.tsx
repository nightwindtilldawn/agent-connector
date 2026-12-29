// Both presentations share this mounted reader, including while hidden. The shortcut uses the current list.
import { StrictMode, useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { createRoot } from "react-dom/client";
import { subscribe, type Session } from "./api.ts";
import { getFinished, noteFinished, setFinished, useFinished } from "./finished.ts";
import { stripReads } from "./strip-reads.ts";
import { quietAt, useStripPrefs, type StripPrefs } from "./stripPrefs.ts";
import { FLIGHT_MS, RECENT_MS, sessionLabels, activityEvent, notifications, recordActivity, type Activity, type Snapshot } from "./notification-model.ts";
import { Display, type DockProps } from "./NotificationParts.tsx";
import { Counter, TraditionalStrip } from "./TraditionalStrip.tsx";
import { AgentDock } from "./AgentDock.tsx";
import "./styles.css";
import "./ui/tokens.css";
import "./ui/ui.css";
import "./notifications.css";

type Side = NonNullable<DockProps["edge"]>;
interface Room {
  height: number;
  width: number;
  edge?: Side;
}
declare global {
  interface Window {
    stripFirst?: string | null;
    strip?: {
      open: (key: string) => void;
      drag: (phase: "start" | "move" | "end") => void;
      dock: (side: Side) => void;
      chime: () => void;
      onRoom: (listener: (height: number, width?: number, edge?: Side) => void) => void | (() => void);
      layout: (
        layout: StripPrefs & { width: number; height: number; count: number; working: number; finished: number; stable: boolean; active: boolean },
      ) => void;
    };
  }
}

function theme() {
  let value: string | null = null;
  try {
    value = localStorage.getItem("theme");
  } catch {}
  if (value === "dark" || value === "light") document.documentElement.dataset.theme = value;
  else delete document.documentElement.dataset.theme;
}
theme();

const empty: Snapshot = { sessions: [], requests: [], quotas: null };
function Strip() {
  const prefs = useStripPrefs();
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [events, setEvents] = useState<Activity[]>([]);
  const [room, setRoom] = useState<Room>({ height: 520, width: 640 });
  const [now, tick] = useState(Date.now);
  const [hover, hovering] = useState(false);
  const [focus, focusing] = useState(false);
  const stable = hover || focus;
  const box = useRef<HTMLDivElement>(null);
  const finished = useFinished();
  const model = useMemo(() => notifications(snapshot ?? empty, finished, prefs), [snapshot, finished, prefs]);
  const { waiting, working, done } = model;
  const recent = useRef(new Map<string, Activity>());
  useEffect(() => {
    let seen: Map<string, Session["state"]> | null = null;
    let connected = false;
    let frame: number | undefined;
    const changes = recent.current;
    function invalidate() {
      connected = false;
      seen = null;
      changes.clear();
      setSnapshot(null);
      setEvents([]);
      hovering(false);
      focusing(false);
    }
    function read() {
      return stripReads((data) => {
        if (!data) {
          invalidate();
          return;
        }
        if (seen) setFinished(noteFinished(seen, data.sessions, getFinished()));
        seen = new Map(data.sessions.map((s) => [s.key, s.state]));
        connected = true;
        setSnapshot(data);
        tick(Date.now());
      });
    }
    let reader: ReturnType<typeof stripReads> | null = read();
    const close = subscribe(
      () => {
        if (reader) reader.load();
        else reader = read();
      },
      (raw) => {
        if (!connected) return;
        const event = activityEvent(raw, Date.now());
        if (!event) return;
        const previous = changes.get(event.id);
        if (previous && previous.at > event.at) return;
        changes.set(event.id, event);
        if (changes.size > 64) changes.delete(changes.keys().next().value!);
        frame ??= window.setTimeout(() => {
          frame = undefined;
          const batch = [...changes.values()];
          changes.clear();
          if (batch.length) {
            setEvents((last) => batch.reduce(recordActivity, last));
            tick(Date.now());
          }
        }, 60);
      },
      () => {
        reader?.close();
        reader = null;
        invalidate();
      },
    );
    const timer = window.setInterval(() => tick(Date.now()), 30000);
    window.addEventListener("storage", theme);
    const stop = window.strip?.onRoom((height, width, edge) => {
      if (Number.isFinite(height) && height > 0) setRoom({ height, width: width && Number.isFinite(width) && width > 0 ? width : 640, edge });
    });
    return () => {
      reader?.close();
      close();
      stop?.();
      clearInterval(timer);
      clearTimeout(frame);
      changes.clear();
      window.removeEventListener("storage", theme);
    };
  }, []);

  useEffect(() => {
    if (!events.length) return;
    const next = Math.min(...events.map((e) => e.received + (now - e.received < FLIGHT_MS ? FLIGHT_MS : RECENT_MS)));
    const timer = setTimeout(
      () => {
        const t = Date.now();
        tick(t);
        setEvents((all) => all.filter((e) => t - e.received < RECENT_MS));
      },
      Math.max(0, next - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [events, now]);

  const hud = prefs.style === "hud";
  const quiet = quietAt(prefs, new Date(now));
  const traffic = hud && prefs.enabled && !quiet ? events : [];
  const active = traffic.some((e) => now - e.received < FLIGHT_MS);
  const visible = prefs.enabled && (prefs.showWhen === "pinned" || waiting.length + working.length + done.length > 0 || active);
  const mini = hud ? prefs.minimized : prefs.manual ? prefs.manual === "collapsed" : prefs.mode === "compact";
  const zoom = prefs.size === "large" ? 1.2 : prefs.size === "small" ? 0.9 : 1;
  const width = Math.floor(room.width / zoom),
    height = Math.floor(room.height / zoom);
  const vertical = prefs.orientation === "auto" ? room.edge === "left" || room.edge === "right" : prefs.orientation === "vertical";
  const names = useMemo(() => sessionLabels(model, traffic, prefs.privacy), [model, traffic, prefs.privacy]);
  const props: DockProps = { names, model, prefs, stable, now, vertical, width, height, events: traffic, edge: room.edge };
  useLayoutEffect(() => {
    window.stripFirst = waiting[0]?.key ?? null;
    if (!visible) {
      hovering(false);
      focusing(false);
    }
    const el = box.current;
    function resize() {
      const bounds = el?.getBoundingClientRect();
      window.strip?.layout({
        ...prefs,
        width: Math.ceil(bounds?.width ?? 0),
        height: Math.ceil(bounds?.height ?? 0),
        count: waiting.length,
        working: working.length,
        finished: done.length,
        stable,
        active,
      });
    }
    resize();
    if (!el) return;
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    return () => observer.disconnect();
  }, [waiting, working, done, visible, prefs, stable, active, room]);
  const previous = useRef<Set<string> | null>(null);
  useEffect(() => {
    const keys = waiting.map((r) => r.key);
    const last = previous.current;
    previous.current = snapshot ? new Set(keys) : null;
    if (last && prefs.sounds && visible && !quiet && keys.some((key) => !last.has(key))) window.strip?.chime?.();
  }, [snapshot, waiting, prefs.sounds, visible, quiet]);

  if (!visible) return null;
  return (
    <Display.Provider value={props}>
      <div
        ref={box}
        className={"notification-panel " + (hud && !mini ? "notify-hud" : "notify-traditional")}
        style={{ zoom, width: !snapshot || mini ? Math.min(210, width) : hud ? "max-content" : Math.min(width, 356), maxHeight: height, maxWidth: width }}
        onPointerEnter={() => hovering(true)}
        onPointerLeave={() => hovering(false)}
        onFocusCapture={() => focusing(true)}
        onBlurCapture={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) focusing(false);
        }}
      >
        {!snapshot ? (
          <p className="notify-empty">Waiting for connection</p>
        ) : mini ? (
          <Counter {...props} />
        ) : hud ? (
          <AgentDock {...props} />
        ) : (
          <TraditionalStrip {...props} />
        )}
      </div>
    </Display.Provider>
  );
}
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Strip />
  </StrictMode>,
);
