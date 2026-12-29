import { useLayoutEffect, useRef, useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS } from "./api.ts";
import { labels } from "./message-labels.ts";
import { FLIGHT_MS, groupActivity, slots, type Notifications } from "./notification-model.ts";
import { Allowances, Grip, Rows, type DockProps } from "./NotificationParts.tsx";
import { ringPercent, type RingState } from "./ring.ts";
import { setStripPrefs } from "./stripPrefs.ts";
import { Actions, Badge, Button, CloseIcon, EmptyState, IconButton, MinusIcon, ProgressRing, tooltipOpen } from "./ui/index.ts";
import "./agent-dock.css";

const provider = (key: string) => key.slice(0, key.indexOf(":"));
const name = (agent: string) => AGENTS[agent]?.name ?? agent;
type Routes = ReturnType<typeof groupActivity>;

function roster(model: Notifications, events: DockProps["events"], all: boolean) {
  const agents = new Set(model.readings.map(({ q }) => q.agent));
  for (const row of [...model.waiting, ...model.working, ...model.done]) agents.add(row.agent);
  for (const event of events) {
    agents.add(provider(event.from));
    agents.add(provider(event.to));
  }
  if (all) {
    for (const key of Object.keys(AGENTS)) agents.add(key);
    for (const session of model.sessions) agents.add(session.agent);
  }
  return [...agents];
}

// A route is between sessions, even when both use the same provider. Distinguish
// collisions even if just one of two similarly named sessions is talking.
function endpointNames({ model, events, prefs }: DockProps) {
  const names = new Map<string, string>();
  if (!events.length) return names;
  const titles = new Map(model.sessions.map((s) => [s.key, s.title?.trim()]));
  for (const row of [...model.waiting, ...model.working, ...model.done]) titles.set(row.key, row.title);
  const keys = new Set([...titles.keys(), ...events.flatMap((e) => [e.from, e.to])]);
  const groups = new Map<string, string[]>();
  const preview = !prefs.privacy && prefs.previews;
  for (const key of [...keys].sort()) {
    const agent = provider(key);
    const title = preview && titles.get(key);
    const label = name(agent) + " · " + (title || "Session");
    const group = groups.get(label) ?? [];
    group.push(key);
    groups.set(label, group);
  }
  for (const [label, group] of groups) {
    // Match the short identifier in Rows where possible. Fall back to
    // anonymous ordinals on a shared suffix or when previews are private.
    const suffixes = preview && new Set(group.map((key) => key.slice(-7))).size === group.length;
    for (const [i, key] of group.entries()) {
      const suffix = suffixes ? key.slice(-7) : String(i + 1);
      names.set(key, group.length > 1 ? label + " (" + suffix + ")" : label);
    }
  }
  return names;
}

function Ring({ state }: { state?: RingState | null }) {
  const measured = state && state.kind !== "unmeasured";
  return (
    <span className="hud-meter" data-level={!measured ? "unknown" : state.kind === "limit" ? state.level : "low"}>
      <ProgressRing value={measured ? state.remaining : 0} max={100} />
    </span>
  );
}

// Draw in the scrollable track's coordinates so icons and paths move as one.
// A same-provider exchange loops around its own mark. Only observed messages
// fly all the way. Other states stop short, with the status in Recent activity.
function Flight({
  from,
  to,
  vertical,
  step,
  cross,
  plane,
  delivered,
}: {
  from: number;
  to: number;
  vertical: boolean;
  step: number;
  cross: number;
  plane: boolean;
  delivered: boolean;
}) {
  // SVG's implicit zero is shared by all the paths in the same viewport.
  // A second event in a burst needs its own start relative to the current frame.
  const motion = useRef<SVGAnimateMotionElement>(null);
  useLayoutEffect(() => {
    motion.current?.beginElement();
  }, []);
  const point = (along: number, across: number) => (vertical ? across + " " + along : along + " " + across);
  const a = step * (from + 0.5),
    b = step * (to + 0.5);
  const y = cross * 0.78;
  const path =
    a === b
      ? "M" +
        point(a - step * 0.31, y) +
        " C" +
        point(a - step * 0.43, cross * 0.93) +
        " " +
        point(a + step * 0.43, cross * 0.93) +
        " " +
        point(a + step * 0.31, y)
      : "M" + point(a, y) + " Q" + point((a + b) / 2, cross * 0.97) + " " + point(b, y);
  return (
    <g>
      <path d={path} fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="2 3" />
      <g className="hud-letter">
        <animateMotion
          ref={motion}
          begin="indefinite"
          path={path}
          dur="1.45s"
          rotate={plane ? "auto" : "0"}
          calcMode="linear"
          keyPoints={delivered ? "0;1" : "0;0.65"}
          keyTimes="0;1"
          fill="freeze"
        />
        {plane ? (
          <path d="M-8 -7 10 0 -8 7 -5 1 3 0 -5 -1Z" />
        ) : (
          <>
            <rect x="-8" y="-6" width="16" height="12" rx="2" />
            <path d="M-7 -5 0 1 7 -5" fill="none" />
          </>
        )}
      </g>
    </g>
  );
}

function Recent({ routes, names }: { routes: Routes; names: Map<string, string> }) {
  if (!routes.length) return null;
  return (
    <section className="hud-recent">
      <h3>Recent activity</h3>
      {routes.map((r) => (
        <div key={r.id}>
          <div>
            {names.get(r.from)} → {names.get(r.to)}
          </div>
          <span className={r.state === "failed" ? "tone-danger" : undefined}>
            {labels[r.state]}
            {r.count > 1 && " × " + r.count}
          </span>
        </div>
      ))}
    </section>
  );
}

function Bell() {
  return (
    <svg
      aria-hidden="true"
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M4 17h16l-2-3V9a6 6 0 0 0-12 0v5z M10 20q2 2 4 0" />
    </svg>
  );
}

export function AgentDock(props: DockProps) {
  const { model, prefs, events, now, vertical, width, height, stable, edge } = props;
  // Empty string is the unified inbox. Null closes detail.
  const [selected, select] = useState<string | null>(null);
  const opener = useRef<HTMLButtonElement | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const detail = useRef<HTMLElement>(null);
  const previous = useRef<string[]>([]);
  const agents = slots(roster(model, events, prefs.agents === "all"), stable ? previous.current : null);
  useLayoutEffect(() => {
    previous.current = agents;
  });
  useLayoutEffect(() => {
    if (detail.current) detail.current.scrollTop = 0;
    if (selected !== null) heading.current?.focus({ preventScroll: true });
  }, [selected]);
  function close() {
    select(null);
    opener.current?.focus({ preventScroll: true });
  }
  function toggle(id: string, target: HTMLButtonElement) {
    opener.current = target;
    if (selected === id) close();
    else select(id);
  }
  const routes = groupActivity(events);
  const names = endpointNames(props);
  const links = (id: string) => routes.filter((e) => provider(e.from) === id || provider(e.to) === id);
  const recent = routes.filter((e) => now - e.received < FLIGHT_MS);
  const flights = recent.filter((e) => e.state === "queued" || e.state === "accepted" || e.state === "observed").slice(0, 3);
  const counts = new Map<string, { waiting: number; working: number; finished: number }>();
  const activity = [...model.waiting, ...model.working, ...model.done];
  for (const row of activity) {
    const count = counts.get(row.agent) ?? { waiting: 0, working: 0, finished: 0 };
    count["what" in row ? "waiting" : "at" in row ? "finished" : "working"]++;
    counts.set(row.agent, count);
  }
  const rows = selected ? activity.filter((row) => row.agent === selected) : model.waiting;
  const readings = model.readings.filter((r) => r.q.agent === selected);
  const step = 52,
    cross = 64;
  const extent = agents.length * step;
  const roomW = width - 2,
    roomH = height - 2;
  const expanded = selected !== null;
  const side = vertical && roomW >= cross + 250;
  const length = Math.min(vertical ? roomH : roomW, extent + 80);
  const dockWidth = expanded ? Math.min(roomW, side ? cross + 324 : Math.max(vertical ? 0 : length, 324)) : vertical ? cross : length;
  const railHeight = vertical ? (expanded && !side ? Math.min(length, roomH * 0.42) : length) : cross;
  const reversed = side ? edge === "right" : edge === "bottom";
  const bellLabel = "Waiting sessions · " + model.waiting.length;
  return (
    <section
      aria-label="Agent HUD"
      className="agent-dock"
      data-vertical={vertical}
      data-side={side}
      data-reverse={reversed}
      style={{ width: dockWidth, maxHeight: roomH }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && expanded && !tooltipOpen()) {
          e.preventDefault();
          close();
        }
      }}
    >
      <div className="hud-bar" style={{ width: vertical ? cross : dockWidth, height: railHeight }}>
        <Grip />
        <div className="hud-scroll">
          <div className="hud-track" style={{ width: vertical ? cross : extent, height: vertical ? extent : cross }}>
            {agents.map((agent) => {
              const count = counts.get(agent);
              const state = model.readings.find((r) => r.q.agent === agent)?.state;
              const remaining = !prefs.indicators
                ? ""
                : !state || state.kind === "unmeasured"
                  ? ", allowance unavailable"
                  : ", " + ringPercent(state) + " left";
              const event = links(agent)[0];
              const tip =
                name(agent) +
                remaining +
                ", " +
                (count?.waiting ?? 0) +
                " waiting" +
                (count?.working ? ", " + count.working + " working" : "") +
                (count?.finished ? ", " + count.finished + " finished" : "") +
                (event ? "\n" + names.get(event.from) + " → " + names.get(event.to) + " · " + labels[event.state] : "");
              // The native title can extend past this 64px window. The accessible
              // name contains the same information without depending on hover.
              return (
                <Button
                  key={agent}
                  subject={agent}
                  className="hud-agent"
                  variant="quiet"
                  aria-expanded={selected === agent}
                  aria-label={tip}
                  title={tip}
                  data-out={recent.some((r) => provider(r.from) === agent)}
                  data-in={recent.some((r) => provider(r.to) === agent)}
                  style={{ width: step, height: step }}
                  onClick={(e) => toggle(agent, e.currentTarget)}
                >
                  {prefs.indicators && <Ring state={state} />}
                  {Object.hasOwn(AGENTS, agent) ? (
                    <AgentLogo agent={agent} size={24} />
                  ) : (
                    <span className="hud-initials" aria-hidden="true">
                      {Array.from(agent).slice(0, 2).join("").toUpperCase()}
                    </span>
                  )}
                  {count?.waiting ? <Badge tone="warning">{count.waiting}</Badge> : null}
                </Button>
              );
            })}
            {flights.length > 0 && prefs.animation !== "off" && !prefs.reducedMotion && (
              <svg className="hud-flights" width="100%" height="100%" aria-hidden="true" focusable="false">
                {flights.map((f) => (
                  <Flight
                    key={f.id + ":" + f.state}
                    from={agents.indexOf(provider(f.from))}
                    to={agents.indexOf(provider(f.to))}
                    vertical={vertical}
                    step={step}
                    cross={cross}
                    plane={prefs.animation === "plane"}
                    delivered={f.state === "observed"}
                  />
                ))}
              </svg>
            )}
          </div>
        </div>
        <Button
          className="hud-bell"
          variant="quiet"
          aria-expanded={selected === ""}
          aria-label={bellLabel}
          title={bellLabel}
          onClick={(e) => toggle("", e.currentTarget)}
        >
          <Bell />
        </Button>
      </div>
      {expanded && (
        <section className="hud-detail" ref={detail} aria-labelledby="hud-heading" style={{ maxHeight: side ? roomH : roomH - railHeight }}>
          <header>
            <h2 id="hud-heading" ref={heading} tabIndex={-1}>
              {selected ? name(selected) : "Waiting for you · " + model.waiting.length}
            </h2>
            <Actions>
              <IconButton label="Minimize Agent HUD" icon={<MinusIcon />} onClick={() => setStripPrefs({ minimized: true })} />
              <IconButton label="Close details" icon={<CloseIcon />} onClick={close} />
            </Actions>
          </header>
          <div className="hud-body">
            <Rows key={selected} rows={rows} />
            {!rows.length && <EmptyState>{selected ? "No current activity" : "Nothing waiting"}</EmptyState>}
            {selected && prefs.indicators && <Allowances readings={readings} />}
            {selected && <Recent routes={links(selected)} names={names} />}
          </div>
        </section>
      )}
    </section>
  );
}
