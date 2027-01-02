import { Fragment, createContext, useContext, useRef, useLayoutEffect } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS, timeAgo } from "./api.ts";
import { clearFinished } from "./finished.ts";
import { slots, type Activity, type Notifications, type Row } from "./notification-model.ts";
import { lastReading, ringPercent, percentText, remainingOf } from "./ring.ts";
import { resetsIn } from "./activity.ts";
import type { StripPrefs } from "./stripPrefs.ts";
import { shortAge } from "./waiting.ts";
import { Button, ChevronRightIcon, CloseIcon } from "./ui/index.ts";

export interface DockProps {
  anchor?: { corner: StripPrefs["position"]; inset: number };
  edge?: "top" | "bottom" | "left" | "right";
  names: Map<string, string>;
  model: Notifications;
  /** The last read failed: `model` is from the one before, and every form of the strip says so. */
  stale?: boolean;
  prefs: StripPrefs;
  events: Activity[];
  now: number;
  vertical: boolean;
  horizontal?: boolean;
  width: number;
  height: number;
  stable: boolean;
}
export const Display = createContext<Pick<DockProps, "prefs" | "stable" | "now" | "names"> | null>(null);
const name = (agent: string) => AGENTS[agent]?.name ?? agent;

export const NOT_UPDATED = "Not updated";
/** Says that what the strip shows was read before the engine stopped answering. */
export const NotUpdated = () => (
  <p className="notify-empty notify-attention" role="status">
    {NOT_UPDATED}. Agent Connector didn't answer.
  </p>
);

export function Grip() {
  return (
    <Button
      variant="quiet"
      className="notify-grip"
      aria-label="Move notifications"
      title="Drag to move or use arrow keys to dock"
      data-strip-grip=""
      onKeyDown={(e) => {
        const edge = ({ ArrowLeft: "left", ArrowRight: "right", ArrowUp: "top", ArrowDown: "bottom" } as const)[e.key as "ArrowUp"];
        if (edge) {
          e.preventDefault();
          window.strip?.dock(edge);
        }
      }}
    >
      <svg viewBox="0 0 12 18" width="12" height="18" fill="currentColor" aria-hidden="true">
        {[3, 9, 15].map((y) => (
          <g key={y}>
            <circle cx="3" cy={y} r="1.4" />
            <circle cx="9" cy={y} r="1.4" />
          </g>
        ))}
      </svg>
    </Button>
  );
}

function open(key: string) {
  if (window.strip) window.strip.open(key);
  else window.location.href = "/?session=" + encodeURIComponent(key);
}

const section = (r: Row) => ("what" in r ? "Needs you" : "at" in r ? "Finished" : "Working");

export function Rows({ rows, order, grouped }: { rows: Row[]; order?: string[]; grouped?: boolean }) {
  const { prefs, now, stable, names } = useContext(Display)!;
  const last = useRef<string[]>([]);
  const keys = slots(
    rows.map((r) => r.key),
    stable ? last.current : null,
  );
  // Keep headings in the same slots as the rows while a target is held.
  // A stale title still reserves its height, but never labels the wrong session.
  const headers = useRef(new Map<number, string>());
  const groups = new Map<string, number>();
  const starts = new Map<number, string>();
  if (grouped) {
    for (const [index, row] of rows.entries()) {
      const kind = section(row);
      if (!groups.has(kind)) starts.set(index, kind);
      groups.set(kind, (groups.get(kind) ?? 0) + 1);
    }
  }
  const headings = stable && last.current.length ? headers.current : starts;
  // While slots are frozen, a changed status can put a question amongst
  // finished rows. Preserve the headers' space without mislabelling a group.
  const mixed =
    grouped && (keys.some((key, i) => key !== rows[i]?.key) || headings.size !== starts.size || [...headings].some(([i, kind]) => starts.get(i) !== kind));
  useLayoutEffect(() => {
    last.current = order ?? keys;
    headers.current = headings;
  });
  const byKey = new Map(rows.map((r) => [r.key, r]));
  return (
    <div className="notify-rows">
      {(order ?? keys).map((key, index) => {
        const kind = headings.get(index);
        const r = byKey.get(key);
        const heading = kind && (
          <h3 className="hud-group" data-waiting={!mixed && kind === "Needs you"} style={{ visibility: mixed && index !== 0 ? "hidden" : "visible" }}>
            {mixed ? "Sessions" : kind} · {mixed ? rows.length : (groups.get(kind) ?? 0)}
          </h3>
        );
        if (!r)
          return (
            <Fragment key={key}>
              {heading}
              <div className="notify-line">
                <Button variant="quiet" className="notify-row" aria-disabled="true">
                  No longer active
                </Button>
              </div>
            </Fragment>
          );
        const waiting = "what" in r;
        const full = names.get(key) ?? name(r.agent);
        const title = prefs.privacy ? full : r.title;
        const disambiguator = !prefs.privacy ? full.slice((name(r.agent) + " · " + title).length) : "";
        const unknown = !AGENTS[r.agent];
        const reason = waiting ? (prefs.privacy || !prefs.previews ? r.what.split(":")[0] : r.what) : "at" in r ? "Finished" : "Working";
        const info = [reason, prefs.previews && !prefs.privacy && r.folder].filter(Boolean).join(" · ");
        const age = shortAge(waiting ? r.since : "at" in r ? r.at : 0, now);
        const label = [full, info, age, waiting && r.reason === "agent" && "Since last activity"].filter(Boolean).join(" · ");
        return (
          <Fragment key={key}>
            {heading}
            <div className="notify-line" data-waiting={waiting || undefined}>
              <Button variant="quiet" className="notify-row" subject={key} title={label} aria-label={label} onClick={() => open(key)}>
                <AgentLogo agent={r.agent} size={22} />
                <span className="notify-copy">
                  <span className="notify-title">{title}</span>
                  <span className="notify-sub">
                    {unknown && !prefs.privacy ? name(r.agent) + " · " : null}
                    <span className={waiting && (prefs.style === "hud" || r.priority === 0) ? "notify-attention" : ""}>{reason}</span>
                    {prefs.previews && !prefs.privacy && r.folder ? " · " + r.folder : ""}
                  </span>
                </span>
                {disambiguator && <span className="notify-id">{disambiguator}</span>}
                <span className="notify-age">{age}</span>
                <ChevronRightIcon />
              </Button>
              {"at" in r && (
                <Button
                  variant="quiet"
                  className="notify-icon"
                  subject={key}
                  title="Dismiss reminder"
                  aria-label={"Dismiss reminder for " + full}
                  onClick={() => clearFinished([key])}
                >
                  <CloseIcon />
                </Button>
              )}
            </div>
          </Fragment>
        );
      })}
    </div>
  );
}

export function Allowances({ readings, compact }: { readings: Notifications["readings"]; compact?: boolean }) {
  if (!readings.length) return <p className="notify-empty">Allowances unavailable</p>;
  return (
    <div className="notify-allowances">
      {readings.map(({ q, state }) => {
        const windows = q.windows.filter((w) => !w.id.startsWith("product:"));
        const available = state && state.kind !== "unmeasured";
        const last = lastReading(q);
        return (
          <div key={q.agent}>
            {(!compact || (!available && !last) || state?.kind === "balance") && (
              <div className="notify-between">
                <AgentLogo agent={q.agent} />
                <strong>{name(q.agent)}</strong>
                <span>{!state || state.kind === "unmeasured" ? "Unavailable" : ringPercent(state) + " left"}</span>
              </div>
            )}
            {state && state.kind === "balance" && <div>Balance against reference</div>}
            {q.freshUntil !== undefined && q.observedAt != null && (
              <div className="notify-reset">
                {last ? (
                  <>
                    <strong>{last.label}</strong>
                    <div>
                      {last.date} · {q.source}
                    </div>
                  </>
                ) : (
                  <>
                    {q.source} · {timeAgo(q.observedAt)}
                  </>
                )}
              </div>
            )}
            {available &&
              windows.map((w) => (
                <div className="notify-window" key={w.id}>
                  <span>{w.name}</span>
                  <strong>{percentText(remainingOf(w))} left</strong>
                  {w.resetAt ? <span className="notify-reset">Resets {resetsIn(w.resetAt)}</span> : null}
                </div>
              ))}
          </div>
        );
      })}
    </div>
  );
}
