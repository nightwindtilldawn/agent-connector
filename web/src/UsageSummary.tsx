import { useContext } from "react";

import type { NativeReleaseView } from "../../src/api-types.ts";
import { SettingsLinks } from "./SettingsLinks.tsx";
import { SettingsGroup, Button, useTooltip, ChevronRightIcon, CardHelp } from "./ui/index.ts";
import { UsageContext, Trend, CursorSnapshot } from "./AgentUsage.tsx";
import { amount, aggregate, cursorCoverage } from "./agent-usage.ts";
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
  const snapshot = build && usage?.cursorReading;
  const coverage = build && cursorCoverage(usage?.availability?.[agent], !!snapshot);
  const { triggerProps, tooltip } = useTooltip(days === 1 ? "Reported tokens per hour today" : "Reported tokens per day over the last " + days + " days", {
    describes: true,
  });
  const stale = !!(quotaFailed || q?.error);
  return (
    <SettingsGroup id={agent + "-summary"} title={limits || build ? "Plan limits" : "Recent usage"}>
      <div className="summary-stats">
        {build ? (
          <>
            <BuildAllowance reading={quotaFailed ? undefined : weeklyAllowance} />
            {(!snapshot || total) && (
              <>
                <div className="manage-stat">
                  {total ? amount(total.tokens) : usage ? (coverage ? "Unavailable" : "No recorded usage") : failed ? "Unavailable" : "Reading…"}
                  {total && <small> tokens</small>}
                </div>
                <span>Recorded tokens · {days === 1 ? "Today" : "Last " + days + " days"}</span>
                {coverage && <CardHelp>{coverage}</CardHelp>}
              </>
            )}
            {snapshot && <CursorSnapshot reading={snapshot} prominent={!total} />}
          </>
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
        {!!rows.length && tooltip}
      </div>
      <Button
        className="summary-link ui-row-link"
        {...(rows.length ? triggerProps : {})}
        disabled={suspended}
        variant="quiet"
        aria-label={
          usage
            ? "View usage · Requests " +
              (total?.requests == null ? "unreported" : amount(total.requests)) +
              " · Tokens " +
              (total
                ? amount(total.tokens)
                : snapshot
                  ? "latest reading " + amount(snapshot.input + snapshot.output)
                  : coverage
                    ? "unavailable"
                    : "unreported") +
              " · Extra cost " +
              costText(costsFor(usage, agent))
            : "View usage"
        }
        data-return={"usage-" + agent}
        onClick={onOpen}
      >
        <span className="ui-topic">
          View usage <ChevronRightIcon />
        </span>
        <Trend rows={rows} />
      </Button>
    </SettingsGroup>
  );
}
