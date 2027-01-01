import type { Statement } from "../billing-statements.ts";
import type { Accounts, Account } from "./accounts.ts";

// Analytics API, one dedicated workspace, one monthly total, no time buckets.
// https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api
export const costEndpoint = "https://api.anthropic.com/v1/organizations/analytics/cost";
const hour = 3_600_000;
const invalid = () => Error("Incomplete provider cost report.");
type Read = (url: URL, init: RequestInit) => Promise<Response>;
// Shared workspaces need both the public inference-key ID and the exact model.
// The identifier is never the secret or the reporting credential.
export type CostFilter = Readonly<{ apiKeyId: string; model: string }>;
function timestamp(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isSafeInteger(Date.parse(value)))
    throw invalid();
  return Date.parse(value);
}

export function parseClaudeCosts(page: unknown, workspace: string, from: number, end: number, now: number, filter?: CostFilter) {
  if (!page || typeof page !== "object") throw invalid();
  const p = page as Record<string, unknown>;
  // No time buckets and a single workspace group should yield exactly one row.
  // Never accept empty, paginated, incomplete or cross-workspace responses as zero.
  if (p.has_more !== false || p.next_page != null || !Array.isArray(p.data) || p.data.length !== 1) throw invalid();
  const refreshed = timestamp(p.data_refreshed_at);
  const row = p.data[0];
  if (
    refreshed < end ||
    refreshed > now ||
    timestamp(row.starting_at) !== from ||
    timestamp(row.ending_at) !== end ||
    row.group?.workspace_id !== workspace ||
    (filter ? row.group.model !== filter.model || row.group.api_key_id !== filter.apiKeyId : row.group.model != null || row.group.api_key_id != null) ||
    row.cost?.currency !== "USD" ||
    typeof row.cost.amount !== "string" ||
    !/^\d{1,12}\.\d{6}$/.test(row.cost.amount)
  )
    throw invalid();
  const cents = Number((BigInt(row.cost.amount.replace(".", "")) + 500000n) / 1000000n);
  return { cents, revision: refreshed };
}

export function costFilter(scope?: CostFilter) {
  const filter = scope === undefined ? undefined : Object.freeze({ ...scope });
  if (
    filter &&
    (typeof filter.apiKeyId !== "string" ||
      !/^apikey_[A-Za-z0-9]{1,96}$/.test(filter.apiKeyId) ||
      typeof filter.model !== "string" ||
      !/^claude-[a-zA-Z0-9.-]{1,120}$/.test(filter.model))
  )
    throw invalid();
  return filter;
}

export async function readClaudeCosts(
  store: Pick<Accounts, "current" | "withKey">,
  lease: Account,
  workspace: string,
  from: number,
  end: number,
  read: Read,
  scope?: CostFilter,
): Promise<Statement> {
  const filter = costFilter(scope);
  const start = new Date(from);
  const month = start.toISOString().slice(0, 7);
  if (
    lease.provider !== "claude-agent" ||
    !/^wrkspc_[A-Za-z0-9]+$/.test(workspace) ||
    Date.parse(month + "-01T00:00:00Z") !== from ||
    !Number.isSafeInteger(end) ||
    end % hour !== 0 ||
    end <= from ||
    new Date(end - 1).toISOString().slice(0, 7) !== month ||
    end > Date.now()
  )
    throw invalid();
  const url = new URL(costEndpoint);
  url.searchParams.set("starting_at", start.toISOString());
  url.searchParams.set("ending_at", new Date(end).toISOString());
  url.searchParams.set("workspace_ids[]", workspace);
  url.searchParams.set("group_by[]", "workspace_id");
  if (filter) {
    url.searchParams.set("api_key_ids[]", filter.apiKeyId);
    url.searchParams.set("models[]", filter.model);
    url.searchParams.append("group_by[]", "api_key_id");
    url.searchParams.append("group_by[]", "model");
  }
  const response = await store.withKey(lease, "reporting", (key) =>
    read(url, {
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: { "anthropic-beta": "analytics-usage-cost-2026-08-24", "anthropic-version": "2026-10-21", "x-api-key": key },
    }),
  );
  if (!response.ok || response.redirected || !response.headers.get("content-type")?.startsWith("application/json")) throw invalid();
  const page = await response.json();
  if (!store.current(lease)) throw invalid();
  return {
    provider: lease.provider,
    account: lease.id,
    currency: "USD",
    month,
    through: end - 1,
    ...parseClaudeCosts(page, workspace, from, end, Date.now(), filter),
  };
}

// The reader is injected only by the trusted engine. Revisit the previous month
// for corrections. Require positive evidence that the last full hour has
// been refreshed. A stale response leaves the estimate in place until the next poll.
export function claudeReports(store: Pick<Accounts, "current" | "withKey">, lease: Account, workspace: string, read: Read, scope?: CostFilter) {
  const filter = scope === undefined ? undefined : Object.freeze({ ...scope });
  return async () => {
    const end = Math.floor(Date.now() / hour) * hour;
    const date = new Date(end - 1);
    const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
    const last = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - 1, 1);
    const results = await Promise.allSettled([
      readClaudeCosts(store, lease, workspace, last, start, read, filter),
      readClaudeCosts(store, lease, workspace, start, end, read, filter),
    ]);
    if (!store.current(lease) || results.every((r) => r.status === "rejected")) throw invalid();
    return results.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
  };
}
