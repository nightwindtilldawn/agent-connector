import { useId, useState } from "react";
import type { LedgerSummary } from "../../src/api-routes/provider-catalog.ts";
import { Button, Dialog, Segmented, Card, CardHelp, NavRow, Disclosure, SettingRow, SettingsGroup } from "./ui/index.ts";
import { money, measured } from "./spending.ts";

const date = (day: string) => new Date(day).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const ranges = [
  ["7", "7D"],
  ["14", "14D"],
  ["30", "30D"],
] as const;
export function SpendingChart({ daily }: { daily: LedgerSummary["daily"] }) {
  const [range, set] = useState("14");
  const [hover, point] = useState<number>();
  const [open, show] = useState(false);
  const gradient = useId();
  const n = Number(range);
  const today = Date.now();
  const days = Array.from({ length: n }, (_, i) => {
    const day = new Date(today - (n - 1 - i) * 86400000).toISOString().slice(0, 10);
    return { day, amount: daily.find((r) => r.day === day)?.micros };
  });
  const max = Math.max(...days.map((d) => d.amount ?? 0));
  const unit = 10 ** Math.floor(Math.log10(max || 1));
  const top = Math.ceil(max / unit) * unit || 1;
  const dots = days.map(({ amount }, i) => [(i * 400) / (n - 1), 118 - ((amount ?? 0) * 114) / top]);
  const line = dots.map((p) => p.join(",")).join(" ");
  const focus = hover ?? n - 1;
  const value = (i: number) => (days[i].amount === undefined ? "No record" : measured(days[i].amount));
  return (
    <Card
      title="Daily spend"
      status={
        <Segmented
          size="sm"
          label="Days of spending"
          options={ranges}
          value={range}
          onChange={(v) => {
            point(undefined);
            set(v);
          }}
        />
      }
    >
      {days.some((d) => d.amount !== undefined) ? (
        <>
          <div className="spend-graph">
            <div>
              {[top, top / 2, 0].map((t) => (
                <span key={t}>{t ? measured(t) : "$0"}</span>
              ))}
            </div>
            <div
              className="spend-plot"
              onPointerMove={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                point(Math.max(0, Math.min(n - 1, Math.round(((event.clientX - rect.left) * (n - 1)) / rect.width))));
              }}
              onPointerLeave={() => point(undefined)}
            >
              <svg
                role="img"
                aria-label="Local estimates for completed prompts by UTC day. View data for exact values."
                viewBox="0 0 400 120"
                preserveAspectRatio="none"
              >
                <defs>
                  <linearGradient id={gradient} x2="0" y2="1">
                    <stop stopColor="currentColor" stopOpacity=".24" />
                    <stop offset="1" stopColor="currentColor" stopOpacity=".02" />
                  </linearGradient>
                </defs>
                {[4, 61, 118].map((y) => (
                  <path key={y} d={"M0 " + y + "h400"} stroke="currentColor" strokeOpacity=".32" strokeDasharray="4 4" />
                ))}
                <polygon points={"0,118 " + line + " 400,118"} fill={"url(#" + gradient + ")"} />
                <polyline points={line} stroke="currentColor" strokeWidth="2" vectorEffect="non-scaling-stroke" fill="none" />
                <circle cx={dots[focus][0]} cy={dots[focus][1]} r="4" fill="currentColor" />
              </svg>
              <div className="spend-between">
                {[0, Math.floor(n / 2), n - 1].map((i) => (
                  <span key={i}>{date(days[i].day)}</span>
                ))}
              </div>
            </div>
          </div>
          <div className="spend-between">
            <span>{hover === undefined ? "Prompt estimates · UTC" : date(days[focus].day) + " · " + value(focus)}</span>
            <Button variant="quiet" size="sm" onClick={() => show(true)}>
              View data
            </Button>
          </div>
        </>
      ) : (
        <CardHelp>No completed prompts recorded in the last {n} days.</CardHelp>
      )}
      <Dialog open={open} title="Daily spend" onClose={() => show(false)}>
        <CardHelp>Local prompt estimates · USD · UTC. Excludes reserves, buffers and provider adjustments.</CardHelp>
        <SettingRow id="cost-detail1" label="Recorded total">
          {measured(days.reduce((s, d) => s + (d.amount ?? 0), 0))}
        </SettingRow>
        {days.map(({ day }, i) => (
          <SettingRow id={"cost-" + day} key={day} label={date(day)}>
            {value(i)}
          </SettingRow>
        ))}
      </Dialog>
    </Card>
  );
}

type Prompt = LedgerSummary["recent"][number];
const status = (p: Prompt) =>
  p.disputed ? "Disputed" : p.held !== null ? "Reserved" : p.micros !== null ? "Estimated" : p.confirmed ? "Confirmed" : "Released";
const cost = (p: Prompt) => (p.micros !== null ? measured(p.micros) : money(p.held ?? p.confirmed ?? 0));
export function SpendingActivity({ recent }: { recent: Prompt[] }) {
  const [selected, pick] = useState<Prompt>();
  const [more, expand] = useState(false);
  return (
    <SettingsGroup
      title="Recent activity"
      id="api-activity"
      actions={
        recent.length > 4 ? (
          <Button size="sm" variant="quiet" onClick={() => expand(!more)} aria-expanded={more}>
            {more ? "Show less" : "View " + recent.length}
          </Button>
        ) : undefined
      }
    >
      {recent.length ? (
        recent
          .slice(0, more ? 30 : 4)
          .map((p, i) => <NavRow opensDialog key={i} label={new Date(p.at).toLocaleString()} summary={status(p) + " · " + cost(p)} onOpen={() => pick(p)} />)
      ) : (
        <CardHelp>No prompt records on this computer.</CardHelp>
      )}
      <Dialog title="Prompt details" open={!!selected} onClose={() => pick(undefined)}>
        {selected && (
          <>
            <SettingRow id="cost-detail2" label={status(selected)} help={new Date(selected.at).toLocaleString()}>
              {cost(selected)}
            </SettingRow>
            {selected.input !== null && (
              <SettingRow id="cost-detail3" label="Input tokens">
                {selected.input.toLocaleString()}
              </SettingRow>
            )}
            {selected.output !== null && (
              <SettingRow id="cost-detail4" label="Output tokens">
                {selected.output.toLocaleString()}
              </SettingRow>
            )}
            {selected.held !== null && <CardHelp>Pending settlement. This hold still counts against the budget.</CardHelp>}
            {selected.micros !== null && (
              <Disclosure summary="How estimates count">
                <CardHelp>
                  Unreported estimates carry a temporary 20% buffer on the combined amount. A provider report covers a period and cannot confirm a single
                  prompt’s final price.
                </CardHelp>
              </Disclosure>
            )}
          </>
        )}
      </Dialog>
    </SettingsGroup>
  );
}
