import { useContext } from "react";

import type { NativeReleaseView } from "../../src/api-types.ts";
import { SettingsLinks } from "./SettingsLinks.tsx";
import { SettingsGroup, Button, ChevronRightIcon, ProgressBar, CardHelp } from "./ui/index.ts";
import { UsageContext, Trend } from "./AgentUsage.tsx";
import { amount, aggregate } from "./agent-usage.ts";
import { costText, costsFor, BuildAllowance } from "./UsageAccount.tsx";

export function UsageSummary({
  agent,
  onOpen,
  weeklyAllowance,
}: {
  agent: string;
  weeklyAllowance?: NativeReleaseView["weeklyAllowance"];
  onOpen: () => void;
}) {
  const { suspended } = useContext(SettingsLinks);
  const { usage, failed, quotas, quotaFailed, days } = useContext(UsageContext);
  const rows = usage?.models.filter((m) => m.agent === agent) ?? [];
  const total = aggregate(rows);
  const readings = quotas?.filter((q) => q.agent === agent);
  const q = readings?.length === 1 ? readings[0] : undefined;
  const week = q?.windows.find((w) => w.windowSeconds === 604800 || /week/i.test(w.name));
  const stale = quotaFailed || q?.error || (week?.resetAt != null && week.resetAt <= Date.now());
  const left = week ? Math.max(0, Math.min(100, 100 - week.usedPercent)) : null;
  return (
    <SettingsGroup id={agent + "-summary"} title={week || agent === "grok-acp" ? "Weekly allowance" : "Recent usage"}>
      <div className="summary-stats">
        {agent === "grok-acp" ? (
          <BuildAllowance reading={weeklyAllowance} />
        ) : week && left !== null ? (
          <>
            <div className="manage-stat">
              {Math.round(left)}% <small>left</small>
            </div>
            <ProgressBar max={100} value={left} label="Weekly allowance remaining" />
            <span>
              {week.usedPercent}% used{week.resetAt != null ? " · Resets " + new Date(week.resetAt).toLocaleDateString(undefined, { weekday: "long" }) : ""}
            </span>
          </>
        ) : (
          <>
            <div className="manage-stat">
              {total ? amount(total.tokens) : usage ? "No recorded usage" : failed ? "Unavailable" : "Reading…"}
              {total && <small> tokens</small>}
            </div>
            <span>{days === 1 ? "Today" : "Last " + days + " days"}</span>
          </>
        )}
        {stale && <CardHelp>Allowance unavailable or out of date.</CardHelp>}
        {failed && <CardHelp>Usage refresh failed.</CardHelp>}
        <div className="summary-link">
          <Button
            disabled={suspended}
            variant="quiet"
            aria-label={
              usage
                ? "View usage · Requests " +
                  (total?.requests == null ? "unreported" : amount(total.requests)) +
                  " · Tokens " +
                  (total ? amount(total.tokens) : "unreported") +
                  " · Extra cost " +
                  costText(costsFor(usage, agent))
                : "View usage"
            }
            data-return={"usage-" + agent}
            onClick={onOpen}
          >
            View usage <ChevronRightIcon />
          </Button>
          <Trend rows={rows} />
        </div>
      </div>
    </SettingsGroup>
  );
}
