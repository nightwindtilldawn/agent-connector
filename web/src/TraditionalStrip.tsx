import { useLayoutEffect, useRef, useState } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { clearFinished } from "./finished.ts";
import { ringPercent } from "./ring.ts";
import { setStripPrefs } from "./stripPrefs.ts";
import { stripView, MAX_STRIP_ROWS } from "./waiting.ts";
import { Allowances, Grip, NOT_UPDATED, NotUpdated, Rows, type DockProps } from "./NotificationParts.tsx";
import { Button, CheckIcon, ChevronDownIcon, MinusIcon, RefreshIcon } from "./ui/index.ts";
import "./traditional-horizontal.css";

export function Counter({ model: { waiting, working, done }, prefs, stale }: DockProps) {
  const count = waiting.length ? waiting.length + " waiting" : working.length ? working.length + " working" : done.length ? done.length + " finished" : "";
  const label = stale ? [count, NOT_UPDATED].filter(Boolean).join(" · ") : count || "No requests";
  return (
    <div className="notify-head">
      <Grip />
      <Button
        variant="quiet"
        className="notify-expand"
        aria-label={"Expand notifications · " + label}
        onClick={() => setStripPrefs(prefs.style === "hud" ? { minimized: false } : { manual: "expanded" })}
      >
        <svg width="16" height="16" viewBox="0 0 20 20" stroke="currentColor" fill="none" strokeWidth="1.5" aria-hidden="true">
          <path d="M3 14h14l-2-3V8a5 5 0 0 0-10 0v3zM8 16q2 4 4 0" />
        </svg>
        {label}
        <ChevronDownIcon />
      </Button>
    </div>
  );
}

export function TraditionalStrip({ model: { waiting, working, done, readings }, stale, prefs, stable, horizontal, width }: DockProps) {
  const [{ expanded }, setExpanded] = useState({ expanded: false });
  const [section, setSection] = useState<"working" | "finished" | "limits" | null>(null);
  const view = stripView(waiting.length, prefs.mode, prefs.manual);
  // While the user points or tabs, preserve the occupied area (including any
  // overflow button). New arrivals get a disclosure below the existing controls.
  const last = useRef<{ order: string[]; single: boolean; more: boolean; expanded: boolean } | null>(null);
  const previous = stable && last.current?.expanded === expanded ? last.current : null;
  const standalone = previous?.single ?? (view.kind === "single" && !expanded);
  const order = previous?.order ?? waiting.slice(0, expanded ? undefined : standalone ? 1 : MAX_STRIP_ROWS).map((r) => r.key);
  const shown = new Set(order);
  const omitted = waiting.filter((r) => !shown.has(r.key)).length;
  const more = previous?.more ?? (omitted > 0 || expanded);
  useLayoutEffect(() => {
    last.current = { order, single: standalone, more, expanded };
  });
  const reveal = (
    <Button
      variant="quiet"
      className="notify-more"
      aria-expanded={expanded}
      onClick={() => {
        last.current = null;
        setExpanded({ expanded: omitted > 0 });
      }}
    >
      {omitted ? "Show " + omitted + " more" : expanded ? "Show less" : "Refresh list"}
    </Button>
  );
  const toggle = (key: typeof section) => setSection(section === key ? null : key);
  const collapse = (
    <Button
      variant="quiet"
      className="notify-icon"
      aria-label="Collapse to counter"
      title="Collapse to counter"
      onClick={() => setStripPrefs({ manual: "collapsed" })}
    >
      <MinusIcon />
    </Button>
  );
  const peer = prefs.showWorking || prefs.showFinished;
  const any = working.length + done.length > 0;
  const summaries = any || section === "working" || section === "finished";
  const limits = (!standalone || summaries) && prefs.showLimits && (readings.length > 0 || section === "limits");
  // Size from the reserved slots, so arrivals and departures under the pointer
  // don't reflow the grid. At the largest setting 1200 CSS px fills 1440 DIPs.
  const span = Math.min(width, 1200, order.length < 2 ? 356 : Math.max(640, order.length * 288));
  return (
    <div className="traditional-strip" style={horizontal ? { inlineSize: `calc(${span}px - 2 * var(--border-width))` } : undefined}>
      {standalone ? (
        <div className="notify-head notify-alone">
          <Grip />
          <Rows rows={waiting} order={order} />
          {collapse}
        </div>
      ) : (
        <div className="notify-head">
          <Grip />
          <strong>{waiting.length ? "Waiting for you" : any || stale ? "Activity" : "No requests"}</strong>
          {waiting.length > 0 && <span className="notify-badge">{waiting.length}</span>}
          {collapse}
        </div>
      )}
      {stale && <NotUpdated />}
      {!standalone && <Rows rows={waiting} order={order} />}
      {more && reveal}
      <div className="traditional-summary">
        {peer && summaries && (
          <div className="notify-peers">
            {prefs.showWorking && (
              <Button variant="quiet" aria-expanded={section === "working"} onClick={() => toggle("working")}>
                <RefreshIcon />
                {working.length} working
              </Button>
            )}
            {prefs.showFinished && (
              <Button variant="quiet" aria-expanded={section === "finished"} onClick={() => toggle("finished")}>
                <CheckIcon />
                {done.length} finished
              </Button>
            )}
          </div>
        )}
        {section === "working" && prefs.showWorking && (working.length ? <Rows rows={working} /> : <p className="notify-empty">No sessions working</p>)}
        {section === "finished" &&
          prefs.showFinished &&
          (done.length ? (
            <>
              <Rows rows={done} />
              <Button
                className="notify-more"
                variant="quiet"
                subject={JSON.stringify(done.map((r) => [r.key, r.at]))}
                onClick={() => clearFinished(done.map((r) => r.key))}
              >
                Clear all finished
              </Button>
            </>
          ) : (
            <p className="notify-empty">No finished turns</p>
          ))}
        {limits && (
          <>
            <Button
              variant="quiet"
              className="notify-remaining"
              aria-expanded={section === "limits"}
              aria-label="Remaining allowances"
              onClick={() => toggle("limits")}
            >
              <span>Remaining</span>
              {readings.slice(0, 3).map(({ q, state }) => (
                <span key={q.agent} className={state?.kind === "limit" ? state.level : ""}>
                  <AgentLogo agent={q.agent} size={16} />
                  {state ? ringPercent(state) : "—"}
                </span>
              ))}
              {readings.length > 3 && <span>+{readings.length - 3}</span>}
            </Button>
            {section === "limits" && <Allowances readings={readings} />}
          </>
        )}
      </div>
      {!more && omitted > 0 && reveal}
    </div>
  );
}
