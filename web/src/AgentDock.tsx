import { useLayoutEffect, useRef, useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS, defaultAgents, importedGrok } from "./api.ts";
import { labels } from "./message-labels.ts";
import { FLIGHT_MS, groupActivity, slots, type Notifications } from "./notification-model.ts";
import { Allowances, Grip, NOT_UPDATED, NotUpdated, Rows, type DockProps } from "./NotificationParts.tsx";
import { lastReading, ringPercent, type RingState } from "./ring.ts";
import { setStripPrefs } from "./stripPrefs.ts";
import { Actions, Badge, Button, CloseIcon, EmptyState, IconButton, MinusIcon, ProgressRing, tooltipOpen, WarningIcon } from "./ui/index.ts";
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
    for (const key of defaultAgents) agents.add(key);
    for (const session of model.sessions) if (session.state !== "closed" || !importedGrok(session.agent)) agents.add(session.agent);
  }
  return [...agents];
}

function Ring({ state }: { state?: RingState | null }) {
  const measured = state && state.kind !== "unmeasured";
  return (
    <span className="hud-meter" data-level={!measured ? "unknown" : state.kind === "limit" ? state.level : "low"}>
      <ProgressRing value={measured ? state.remaining : 0} max={100} />
    </span>
  );
}

function Exchange({ route, names }: { route: Routes[number]; names: Map<string, string> }) {
  const [expanded, expand] = useState(false);
  const endpoints = [route.from, route.to].map((key) => {
    const agent = provider(key);
    const prefix = name(agent) + " · ";
    const full = names.get(key) ?? "";
    return { agent, label: full.startsWith(prefix) ? full.slice(prefix.length) : full || "Session" };
  });
  const ambiguous = endpoints[0].agent === endpoints[1].agent;
  const container = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a renamed session can overflow without changing the two-line box.
  useLayoutEffect(() => {
    const el = container.current;
    if (!el || expanded || ambiguous) return;
    const labels = Array.from(el.querySelectorAll<HTMLElement>(".hud-session"));
    const measure = () => setClipped(labels.some((node) => node.scrollHeight > node.clientHeight + 1));
    measure();
    const observer = new ResizeObserver(measure);
    for (const node of labels) observer.observe(node);
    return () => observer.disconnect();
  }, [expanded, ambiguous, names]);
  return (
    <div className="hud-exchange" ref={container}>
      <strong className={route.state === "failed" ? "tone-danger" : undefined}>
        {labels[route.state]}
        {route.count > 1 && " × " + route.count}
      </strong>
      {endpoints.map(({ agent, label }, index) => (
        <div className="hud-endpoint" key={index ? "to" : "from"}>
          <span>{index ? "To" : "From"}</span>
          <div>
            <div className="hud-provider">
              <AgentLogo agent={agent} size={17} />
              {name(agent)}
            </div>
            <div className="hud-session" data-full={expanded || ambiguous}>
              {label}
            </div>
          </div>
        </div>
      ))}
      {!ambiguous && (expanded || clipped) && (
        <Button variant="quiet" size="sm" aria-expanded={expanded} onClick={() => expand(!expanded)}>
          {expanded ? "Shorten names" : "Full session names"}
        </Button>
      )}
    </div>
  );
}

function Recent({ routes, names }: { routes: Routes; names: Map<string, string> }) {
  if (!routes.length) return null;
  return (
    <section className="hud-recent">
      <h3>Recent activity</h3>
      {routes.map((route) => (
        <Exchange key={route.id} route={route} names={names} />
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

export function AgentDock(props: DockProps & { movingCard: boolean }) {
  const { model, prefs, events, now, vertical, width, height, stable, edge } = props;
  // Empty string is the unified inbox. Null closes detail.
  const [selected, select] = useState<string | null>(null);
  // Measure on activation only, so a live update cannot slide the card under the pointer.
  const [center, setCenter] = useState(0);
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
    else {
      const bar = target.closest(".hud-bar") as HTMLElement;
      const outer = bar.getBoundingClientRect(),
        button = target.getBoundingClientRect();
      const factor = outer.width / bar.offsetWidth;
      setCenter(Math.round((button.left + button.width / 2 - outer.left) / factor));
      select(id);
    }
  }
  const routes = groupActivity(events);
  const names = props.names;
  const links = (id: string) => routes.filter((e) => provider(e.from) === id || provider(e.to) === id);
  const recent = routes.filter((e) => now - e.received < FLIGHT_MS);
  const counts = new Map<string, { waiting: number; working: number; finished: number }>();
  const activity = [...model.waiting, ...model.working, ...model.done];
  for (const row of activity) {
    const count = counts.get(row.agent) ?? { waiting: 0, working: 0, finished: 0 };
    count["what" in row ? "waiting" : "at" in row ? "finished" : "working"]++;
    counts.set(row.agent, count);
  }
  const rows = selected ? activity.filter((row) => row.agent === selected) : model.waiting;
  const readings = model.readings.filter((r) => r.q.agent === selected);
  // The bar keeps its native footprint when the independent card opens.
  const step = 53,
    cross = 66,
    gap = 12;
  const extent = agents.length * step;
  const roomW = width,
    roomH = height;
  useLayoutEffect(() => {
    if (props.movingCard) select(null);
  }, [props.movingCard]);
  const expanded = selected !== null && !props.movingCard;
  const side = vertical && roomW >= cross + gap + 250;
  const length = Math.min(vertical ? roomH : roomW, extent + 87);
  const cardWidth = Math.min(314, side ? roomW - cross - gap : roomW);
  const right = props.anchor?.corner.endsWith("right");
  const inset = (props.anchor?.inset ?? 0) / (prefs.size === "large" ? 1.2 : prefs.size === "small" ? 0.9 : 1);
  const available = right ? length + inset : roomW - inset;
  const left = expanded && !vertical ? Math.max(0, Math.floor(Math.min(center - cardWidth / 2, Math.min(roomW, Math.max(length, available)) - cardWidth))) : 0;
  const shift = expanded && !vertical && right ? Math.max(0, Math.ceil(cardWidth - available)) : 0;
  const dockWidth = expanded ? (side ? cross + gap + cardWidth : Math.max(vertical ? cross : length, left + cardWidth)) : vertical ? cross : length;
  const railHeight = vertical ? (expanded && !side ? Math.min(length, roomH * 0.42) : length) : cross;
  const reversed = side ? (right ?? edge === "right") : (props.anchor?.corner.startsWith("bottom") ?? edge === "bottom");
  // A bar that isn't updated has the warning sign where its bell was, and the card says what it means.
  const bellLabel = "Waiting sessions · " + model.waiting.length + (props.stale ? " · " + NOT_UPDATED : "");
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
      <div
        className="hud-bar"
        style={{ width: vertical ? cross : length, height: railHeight, alignSelf: vertical ? undefined : "flex-start", marginLeft: shift }}
      >
        <Grip />
        <div className="hud-scroll">
          <div className="hud-track" style={{ width: vertical ? cross : extent, height: vertical ? extent : cross }}>
            {agents.map((agent) => {
              const count = counts.get(agent);
              const reading = model.readings.find((r) => r.q.agent === agent);
              const state = reading?.state;
              const last = reading && lastReading(reading.q);
              const remaining = !prefs.indicators
                ? ""
                : !state || state.kind === "unmeasured"
                  ? ", allowance unavailable"
                  : ", " + ringPercent(state) + " left";
              const event = links(agent)[0];
              const tip =
                name(agent) +
                remaining +
                (prefs.indicators && reading?.q.freshUntil !== undefined ? " (" + (last ? last.label + " · " + last.date : reading.q.source) + ")" : "") +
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
                  data-provider={agent}
                  style={{ width: step, height: step }}
                  onClick={(e) => toggle(agent, e.currentTarget)}
                >
                  {prefs.indicators && <Ring state={state} />}
                  {Object.hasOwn(AGENTS, agent) ? (
                    <AgentLogo agent={agent} size={26} />
                  ) : (
                    <span className="hud-initials" aria-hidden="true">
                      {Array.from(agent).slice(0, 2).join("").toUpperCase()}
                    </span>
                  )}
                  {count?.waiting ? <Badge tone="warning">{count.waiting}</Badge> : null}
                </Button>
              );
            })}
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
          {props.stale ? <WarningIcon /> : <Bell />}
        </Button>
      </div>
      {expanded && (
        <section
          className="hud-detail"
          ref={detail}
          aria-labelledby="hud-heading"
          style={{
            width: cardWidth,
            alignSelf: !vertical ? "flex-start" : undefined,
            marginLeft: left,
            maxHeight: side ? roomH : Math.max(0, roomH - railHeight - gap),
          }}
        >
          <header>
            <h2 id="hud-heading" ref={heading} tabIndex={-1}>
              {selected ? name(selected) : "Needs you · " + model.waiting.length}
            </h2>
            <Actions>
              <IconButton label="Minimize Agent HUD" icon={<MinusIcon />} onClick={() => setStripPrefs({ minimized: true })} />
              <IconButton label="Close details" icon={<CloseIcon />} onClick={close} />
            </Actions>
          </header>
          <div className="hud-body">
            {props.stale && <NotUpdated />}
            <Rows key={selected} rows={rows} grouped={!!selected} />
            {!rows.length && !props.stale && <EmptyState>{selected ? "No current activity" : "Nothing waiting"}</EmptyState>}
            {selected && prefs.indicators && <Allowances readings={readings} compact />}
            {selected && <Recent routes={links(selected)} names={names} />}
          </div>
        </section>
      )}
    </section>
  );
}
