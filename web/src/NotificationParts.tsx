import { createContext, useContext, useRef, useLayoutEffect } from "react";
import { AgentLogo } from "./AgentLogo.tsx";
import { AGENTS } from "./api.ts";
import { clearFinished } from "./finished.ts";
import { slots, type Activity, type Notifications, type Row } from "./notification-model.ts";
import { ringPercent, percentText, remainingOf } from "./ring.ts";
import { resetsIn } from "./activity.ts";
import type { StripPrefs } from "./stripPrefs.ts";
import { shortAge } from "./waiting.ts";
import { Button, ChevronRightIcon, CloseIcon } from "./ui/index.ts";

export interface DockProps {
  edge?: "top" | "bottom" | "left" | "right";
  model: Notifications;
  prefs: StripPrefs;
  events: Activity[];
  now: number;
  vertical: boolean;
  width: number;
  height: number;
  stable: boolean;
}
export const Display = createContext<Pick<DockProps, "prefs" | "stable" | "now"> | null>(null);
const name = (agent: string) => AGENTS[agent]?.name ?? agent;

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
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        window.strip?.drag("start");
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) window.strip?.drag("move");
      }}
      onLostPointerCapture={() => window.strip?.drag("end")}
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

export function Rows({ rows, limit }: { rows: Row[]; limit?: number }) {
  const { prefs, now, stable } = useContext(Display)!;
  const last = useRef<string[]>([]);
  const keys = slots(
    rows.map((r) => r.key),
    stable ? last.current : null,
  );
  useLayoutEffect(() => {
    last.current = keys;
  });
  const byKey = new Map(rows.map((r) => [r.key, r]));
  const titles = new Map<string, number>();
  for (const r of rows) titles.set(r.title, (titles.get(r.title) ?? 0) + 1);
  return (
    <div className="notify-rows">
      {keys.slice(0, limit).map((key, i) => {
        const r = byKey.get(key);
        if (!r)
          return (
            <div key={key} className="notify-line">
              <Button variant="quiet" className="notify-row" aria-disabled="true">
                No longer active
              </Button>
            </div>
          );
        const waiting = "what" in r;
        const title = prefs.privacy ? name(r.agent) + " · Session " + (i + 1) : r.title;
        const reason = waiting ? (prefs.privacy || !prefs.previews ? r.what.split(":")[0] : r.what) : "at" in r ? "Finished" : "Working";
        const info = [reason, prefs.previews && !prefs.privacy && r.folder].filter(Boolean).join(" · ");
        const age = shortAge(waiting ? r.since : "at" in r ? r.at : 0, now);
        const same = !prefs.privacy && Number(titles.get(r.title)) > 1;
        const label = [name(r.agent), title, same && key, info, age, waiting && r.reason === "agent" && "Since last activity"].filter(Boolean).join(" · ");
        return (
          <div key={key} className="notify-line">
            <Button variant="quiet" className="notify-row" subject={key} title={label} aria-label={label} onClick={() => open(key)}>
              <AgentLogo agent={r.agent} size={22} />
              <span className="notify-copy">
                <span className="notify-title">{title}</span>
                <span className="notify-sub">
                  <span className={waiting && r.priority === 0 ? "notify-attention" : ""}>{reason}</span>
                  {prefs.previews && !prefs.privacy && r.folder ? " · " + r.folder : ""}
                </span>
              </span>
              {same && <span className="notify-id">{key.slice(-7)}</span>}
              <span className="notify-age">{age}</span>
              <ChevronRightIcon />
            </Button>
            {"at" in r && (
              <Button
                variant="quiet"
                className="notify-icon"
                subject={key}
                aria-label={"Clear finished reminder for " + title}
                onClick={() => clearFinished([key])}
              >
                <CloseIcon />
              </Button>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function Allowances({ readings }: { readings: Notifications["readings"] }) {
  if (!readings.length) return <p className="notify-empty">Allowances unavailable</p>;
  return (
    <div className="notify-allowances">
      {readings.map(({ q, state }) => (
        <div key={q.agent}>
          <div className="notify-between">
            <AgentLogo agent={q.agent} />
            <strong>{name(q.agent)}</strong>
            <span>{!state || state.kind === "unmeasured" ? "Unavailable" : ringPercent(state) + " left"}</span>
          </div>
          {state && state.kind === "balance" && <div>Balance against reference</div>}
          {state &&
            q.windows
              .filter((w) => !w.id.startsWith("product:"))
              .map((w) => (
                <div key={w.id}>
                  {w.name} · {percentText(remainingOf(w))} left{w.resetAt ? " · Resets " + resetsIn(w.resetAt) : ""}
                </div>
              ))}
        </div>
      ))}
    </div>
  );
}
