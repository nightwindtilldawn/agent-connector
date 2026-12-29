import { useContext } from "react";

import type { NativeReleaseView } from "../../src/api-types.ts";
import { SettingsLinks } from "./SettingsLinks.tsx";
import { SettingsGroup, Button, ChevronRightIcon, CardHelp } from "./ui/index.ts";
import { UsageContext, Trend } from "./AgentUsage.tsx";
import { amount, aggregate } from "./agent-usage.ts";
import { LimitRows } from "./Limits.tsx";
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
  const limits = q?.windows.length ? q.windows : undefined;
  const build = agent === "grok-acp";
  const stale = !!(quotaFailed || q?.error);
  return (
    <SettingsGroup id={agent + "-summary"} title={limits || build ? "Plan limits" : "Recent usage"}>
      <div className="summary-stats">
        {build ? (
          <BuildAllowance reading={weeklyAllowance} />
        ) : limits ? (
          <LimitRows windows={limits} compact stale={stale} />
        ) : (
          <>
            <div className="manage-stat">
              {total ? amount(total.tokens) : usage ? "No recorded usage" : failed ? "Unavailable" : "Reading…"}
              {total && <small> tokens</small>}
            </div>
            <span>{days === 1 ? "Today" : "Last " + days + " days"}</span>
          </>
        )}
        {!build && q?.notice && <CardHelp>{q.notice}</CardHelp>}
        {!build && stale && <CardHelp>Allowance unavailable or out of date.</CardHelp>}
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
