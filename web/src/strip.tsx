// Both presentations share this mounted reader, including while hidden. The shortcut uses the current list.
import { StrictMode, useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { createRoot } from "react-dom/client";
import { subscribe, type Session } from "./api.ts";
import { useCurrentQuotas } from "./currentQuotas.ts";
import { getFinished, noteFinished, setFinished, useFinished } from "./finished.ts";
import { useNotificationDrag } from "./notification-drag.ts";
import { NOT_READ, readAfter, stripReads } from "./strip-reads.ts";
import { quietAt, useStripPrefs, type StripPrefs } from "./stripPrefs.ts";
import {
  groupActivity,
  FLIGHT_MS,
  RECENT_MS,
  sessionLabels,
  activityEvent,
  notifications,
  recordActivity,
  type Activity,
  type Snapshot,
} from "./notification-model.ts";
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
  anchor?: DockProps["anchor"];
}
declare global {
  interface Window {
    stripFirst?: string | null;
    strip?: {
      open: (key: string) => void;
      drag: (phase: "start" | "move" | "end" | "cancel") => void;
      dock: (side: Side) => void;
      chime: () => void;
      onRoom: (listener: (height: number, width?: number, edge?: Side, anchor?: DockProps["anchor"]) => void) => undefined | (() => void);
      layout: (
        layout: StripPrefs & {
          vertical: boolean;
          renderedEdge?: Side;
          surfaces?: { x: number; y: number; width: number; height: number }[];
          flight?: ReturnType<typeof flightFrame>;
          width: number;
          height: number;
          count: number;
          working: number;
          finished: number;
          stable: boolean;
          active: boolean;
        },
      ) => void;
    };
  }
}

// Measure the actual scrolled icon centers. A clipped or absent endpoint
// must not draw a route to whichever provider happens to occupy its slot.
function flightFrame(el: HTMLElement, props: DockProps, scale: number) {
  const { events, now, prefs, vertical, names } = props;
  const track = el.querySelector(".hud-scroll");
  if (
    !track ||
    el.querySelector(".hud-detail") ||
    prefs.animation === "off" ||
    prefs.reducedMotion ||
    matchMedia("(prefers-reduced-motion:reduce)").matches ||
    matchMedia("(forced-colors:active)").matches
  )
    return;
  const view = track.getBoundingClientRect(),
    panel = el.getBoundingClientRect();
  const centers = new Map<string, number>();
  for (const mark of track.querySelectorAll<HTMLElement>(".hud-agent")) {
    const b = mark.getBoundingClientRect();
    const x = b.left + b.width / 2,
      y = b.top + b.height / 2;
    if (x >= view.left && x <= view.right && y >= view.top && y <= view.bottom && mark.dataset.provider)
      centers.set(mark.dataset.provider, vertical ? y - panel.top : x - panel.left);
  }
  const routes = [];
  for (const event of groupActivity(events)) {
    const { from, to, state, received } = event;
    if (now - received >= FLIGHT_MS || (state !== "accepted" && state !== "queued" && state !== "observed")) continue;
    const a = centers.get(from.split(":")[0]),
      b = centers.get(to.split(":")[0]);
    if (a === undefined || b === undefined) continue;
    const label = (key: string) => {
      const full = names.get(key);
      if (!full || (!prefs.previews && !prefs.privacy)) return;
      // In the short-lived caption, use a unique title when possible. Keep
      // the provider for duplicate titles, placeholders and private ordinals.
      const title = full.slice(full.indexOf(" · ") + 3);
      return prefs.privacy || title === "Session" || [...names.values()].some((other) => other !== full && other.endsWith(" · " + title)) ? full : title;
    };
    routes.push({ a, b, state, id: String(received) + "-" + routes.length, from: label(from) ?? "Sender", to: label(to) ?? "Recipient" });
    if (routes.length === 3) break;
  }
  if (routes.length) return { vertical, scale, plane: prefs.animation === "plane", routes };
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
  const [reading, setReading] = useState(NOT_READ);
  const { data: snapshot, stale } = reading;
  const [events, setEvents] = useState<Activity[]>([]);
  const [room, setRoom] = useState<Room>({ height: 520, width: 640 });
  const [now, tick] = useState(Date.now);
  const [hover, hovering] = useState(false);
  const [focus, focusing] = useState(false);
  const stable = hover || focus;
  const box = useRef<HTMLDivElement>(null);
  // Removing a focused detail or switching styles can skip blur. Keep pointer
  // protection independent and release only the stale keyboard lock.
  useLayoutEffect(() => {
    if (focus && !box.current?.contains(document.activeElement)) focusing(false);
  });
  const finished = useFinished();
  const quotas = useCurrentQuotas(snapshot?.quotas ?? null);
  const model = useMemo(() => notifications({ ...(snapshot ?? empty), quotas }, finished, prefs), [snapshot, quotas, finished, prefs]);
  const { waiting, working, done } = model;
  const recent = useRef(new Map<string, Activity>());
  useEffect(() => {
    let seen: Map<string, Session["state"]> | null = null;
    let connected = false;
    let frame: number | undefined;
    const changes = recent.current;
    // What was last read stays and says that it isn't updated. What happened since isn't known: no turn is taken for
    // finished across the gap, and nothing that was on its way is drawn.
    function invalidate() {
      connected = false;
      seen = null;
      changes.clear();
      setReading((last) => readAfter(last, null));
      setEvents([]);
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
        setReading((last) => readAfter(last, data));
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
    const stop = window.strip?.onRoom((height, width, edge, anchor) => {
      if (Number.isFinite(height) && height > 0) setRoom({ height, width: width && Number.isFinite(width) && width > 0 ? width : 640, edge, anchor });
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
  const movingCard = useNotificationDrag(box, visible, prefs.style);
  const mini = hud ? prefs.minimized : prefs.manual ? prefs.manual === "collapsed" : prefs.mode === "compact";
  const zoom = prefs.size === "large" ? 1.2 : prefs.size === "small" ? 0.9 : 1;
  const width = Math.floor(room.width / zoom),
    height = Math.floor(room.height / zoom);
  const horizontal = !hud && !mini && (room.edge === "top" || room.edge === "bottom");
  const vertical = prefs.orientation === "auto" ? room.edge === "left" || room.edge === "right" : prefs.orientation === "vertical";
  const names = useMemo(() => sessionLabels(model, traffic, prefs.privacy), [model, traffic, prefs.privacy]);
  const props = useMemo<DockProps>(
    () => ({ names, model, stale, prefs, stable, now, vertical, horizontal, width, height, events: traffic, edge: room.edge, anchor: room.anchor }),
    [names, model, stale, prefs, stable, now, vertical, horizontal, width, height, traffic, room],
  );
  useLayoutEffect(() => {
    window.stripFirst = waiting[0]?.key ?? null;
    if (!visible) {
      hovering(false);
      focusing(false);
    }
    const el = box.current;
    let lastLayout = "";
    function resize() {
      const bounds = el?.getBoundingClientRect();
      const parts = el?.querySelectorAll(".hud-bar,.hud-detail");
      const surfaces =
        !movingCard && bounds && parts?.length === 2
          ? Array.from(parts, (part) => {
              const r = part.getBoundingClientRect();
              return { x: r.x - bounds.x, y: r.y - bounds.y, width: r.width, height: r.height };
            })
          : undefined;
      const layout = {
        ...prefs,
        renderedEdge: room.edge,
        vertical: hud && !mini && vertical,
        surfaces,
        flight: el && active ? flightFrame(el, props, zoom) : undefined,
        width: Math.ceil(bounds?.width ?? 0),
        height: Math.ceil(bounds?.height ?? 0),
        count: waiting.length,
        working: working.length,
        finished: done.length,
        stable,
        active,
      };
      const key = JSON.stringify(layout);
      if (key === lastLayout) return;
      lastLayout = key;
      window.strip?.layout(layout);
    }
    resize();
    if (!el) return;
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    // A tall vertical bar can hide a card height change from the outer
    // observer. Track each actual hit region independently while it exists.
    const pieces = new ResizeObserver(resize);
    function watchParts() {
      pieces.disconnect();
      for (const part of el?.querySelectorAll(".hud-bar,.hud-detail") ?? []) pieces.observe(part);
      resize();
    }
    const geometry = new MutationObserver(watchParts);
    const dock = el.querySelector(".agent-dock");
    if (dock) {
      watchParts();
      geometry.observe(dock, { childList: true, attributes: true, subtree: true, attributeFilter: ["style"] });
    }
    el.addEventListener("scroll", resize, true);
    const motion = matchMedia("(prefers-reduced-motion:reduce)");
    const contrast = matchMedia("(forced-colors:active)");
    motion.addEventListener("change", resize);
    contrast.addEventListener("change", resize);
    return () => {
      pieces.disconnect();
      geometry.disconnect();
      observer.disconnect();
      el.removeEventListener("scroll", resize, true);
      motion.removeEventListener("change", resize);
      contrast.removeEventListener("change", resize);
    };
  }, [waiting, working, done, visible, prefs, stable, active, props, zoom, room.edge, hud, mini, vertical, movingCard]);
  const previous = useRef<Set<string> | null>(null);
  useEffect(() => {
    const keys = waiting.map((r) => r.key);
    const last = previous.current;
    previous.current = snapshot && !stale ? new Set(keys) : null;
    if (last && prefs.sounds && visible && !quiet && keys.some((key) => !last.has(key))) window.strip?.chime?.();
  }, [snapshot, stale, waiting, prefs.sounds, visible, quiet]);

  if (!visible) return null;
  return (
    <Display.Provider value={props}>
      <div
        ref={box}
        data-horizontal={horizontal || undefined}
        className={"notification-panel " + (hud && !mini ? "notify-hud" : "notify-traditional")}
        style={{
          zoom,
          width: !snapshot || mini ? Math.min(210, width) : hud || horizontal ? "max-content" : Math.min(width, 356),
          maxHeight: height,
          maxWidth: width,
        }}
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
          <AgentDock {...props} movingCard={movingCard} />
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
