// Historical visibility only. The provider's export can lag or be revised.
// It never settles a reservation, confirms a charge or authorizes spending.
// https://platform.claude.com/docs/en/api/beta/organization/analytics/usage/list
import type { Account, Accounts } from "./accounts.ts";

export const usageEndpoint = "https://api.anthropic.com/v1/organizations/analytics/usage";
export interface UsageQuery {
  workspace: string;
  from: number;
  end: number; // exclusive UTC hour
  groupBy: "model" | "api_key_id";
  apiKeyId?: string; // a public Console identifier, never a key
}

const hour = 3_600_000;
const keyId = /^apikey_[A-Za-z0-9]{1,96}$/;
const invalid = () => Error("Claude usage report unavailable or incomplete.");
type Read = (url: URL, init: RequestInit) => Promise<Response>;

function object(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw invalid();
  return value as Record<string, unknown>;
}

function timestamp(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|\+00:00)$/.test(value)) throw invalid();
  const at = Date.parse(value);
  if (!Number.isSafeInteger(at) || new Date(at).toISOString().slice(0, 19) !== value.slice(0, 19)) throw invalid();
  return at;
}

function count(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw invalid();
  return value;
}

function metrics(value: unknown) {
  const usage = object(value);
  const creation = object(usage.cache_creation);
  const uncachedInputTokens = count(usage.uncached_input_tokens);
  const cacheCreation5mInputTokens = count(creation.ephemeral_5m_input_tokens);
  const cacheCreation1hInputTokens = count(creation.ephemeral_1h_input_tokens);
  const cacheReadInputTokens = count(usage.cache_read_input_tokens);
  const outputTokens = count(usage.output_tokens);
  const totalTokens = count(usage.total_tokens);
  if (uncachedInputTokens + cacheCreation5mInputTokens + cacheCreation1hInputTokens + cacheReadInputTokens + outputTokens !== totalTokens) throw invalid();
  return {
    requests: count(usage.requests),
    uncachedInputTokens,
    cacheCreation5mInputTokens,
    cacheCreation1hInputTokens,
    cacheReadInputTokens,
    outputTokens,
    totalTokens,
    webSearchRequests: count(object(usage.server_tool_use).web_search_requests),
  };
}

type Counts = ReturnType<typeof metrics>;
type UsageRow = Counts & { model: string | null; apiKeyId: string | null };

// Only the trusted reporting transport is injected. No default fetch, inherited
// credential, alternate destination, inference-key fallback or model request.
export async function readClaudeUsage(store: Accounts, lease: Account, query: UsageQuery, read: Read) {
  const { workspace, from, end, groupBy, apiKeyId } = query;
  if (
    lease.provider !== "claude-agent" ||
    !lease.reporting ||
    !store.current(lease) ||
    typeof workspace !== "string" ||
    !/^wrkspc_[A-Za-z0-9]{1,96}$/.test(workspace) ||
    (apiKeyId !== undefined && (typeof apiKeyId !== "string" || !keyId.test(apiKeyId))) ||
    (groupBy !== "model" && groupBy !== "api_key_id") ||
    !Number.isSafeInteger(from) ||
    !Number.isSafeInteger(end) ||
    from < 0 ||
    from % hour ||
    end % hour ||
    from >= end ||
    end - from > 31 * 24 * hour ||
    end > Date.now()
  )
    throw invalid();

  const url = new URL(usageEndpoint);
  url.searchParams.set("starting_at", new Date(from).toISOString());
  url.searchParams.set("ending_at", new Date(end).toISOString());
  url.searchParams.set("workspace_ids[]", workspace);
  url.searchParams.append("group_by[]", "workspace_id");
  url.searchParams.append("group_by[]", groupBy);
  if (apiKeyId) {
    url.searchParams.set("api_key_ids[]", apiKeyId);
    if (groupBy !== "api_key_id") url.searchParams.append("group_by[]", "api_key_id");
  }
  url.searchParams.set("limit", "1000");

  const rows: UsageRow[] = [];
  const groups = new Set<string | null>();
  const cursors = new Set<string>();
  const signal = AbortSignal.timeout(15000);
  let refreshedAt: number | undefined;
  let totals: Counts | undefined;
  // Each page must belong to the same closed export. On a stale cursor,
  // duplicate or failed read discard the entire result, never partial totals.
  for (let page = 0; page < 20; page++) {
    if (signal.aborted || !store.current(lease)) throw invalid();
    let payload: unknown;
    try {
      const response = await store.withKey(lease, "reporting", (key) => {
        if (!store.synthetic && !key.startsWith("sk-ant-admin")) throw invalid();
        return read(new URL(url), {
          method: "GET",
          redirect: "error",
          signal,
          headers: { "anthropic-beta": "analytics-usage-cost-2026-08-24", "anthropic-version": "2026-10-21", "x-api-key": key },
        });
      });
      if (response.status !== 200 || response.redirected || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json")
        throw invalid();
      payload = await response.json();
    } catch {
      // Discard transport errors and provider bodies, which can include secrets.
      throw invalid();
    }
    if (!store.current(lease) || signal.aborted) throw invalid();
    const result = object(payload);
    const at = timestamp(result.data_refreshed_at);
    if (at < end || at > Date.now() || (refreshedAt !== undefined && refreshedAt !== at)) throw invalid();
    refreshedAt = at;
    if (!Array.isArray(result.data) || !result.data.length || result.data.length > 1000) throw invalid();
    for (const item of result.data) {
      const row = object(item);
      const group = object(row.group);
      if (timestamp(row.starting_at) !== from || timestamp(row.ending_at) !== end || group.workspace_id !== workspace) throw invalid();
      const model = group.model;
      const id = group.api_key_id;
      // A null dimension is a real unattributed bucket. A missing grouped
      // field, an unexpected attribution or an out-of-scope key is not.
      if (groupBy === "model" ? model !== null && (typeof model !== "string" || !/^claude-[A-Za-z0-9.-]{1,120}$/.test(model)) : model != null) throw invalid();
      if (groupBy === "api_key_id" || apiKeyId) {
        if (id !== null && (typeof id !== "string" || !keyId.test(id))) throw invalid();
        if (apiKeyId && id !== apiKeyId) throw invalid();
      } else if (id != null) throw invalid();
      const counts = metrics(row.usage);
      const entry = { ...counts, model: typeof model === "string" ? model : null, apiKeyId: typeof id === "string" ? id : null };
      const dimension = groupBy === "model" ? entry.model : entry.apiKeyId;
      if (groups.has(dimension)) throw invalid();
      groups.add(dimension);
      rows.push(entry);
      if (!totals) totals = { ...counts };
      else for (const field of Object.keys(counts) as (keyof Counts)[]) totals[field] = count(totals[field] + counts[field]);
    }
    const cursor = result.next_page;
    if (result.has_more === false && cursor === null && totals) return { workspace, from, end, groupBy, refreshedAt, rows, totals };
    if (result.has_more !== true || typeof cursor !== "string" || !cursor || cursor.length > 4096 || cursors.has(cursor)) throw invalid();
    cursors.add(cursor);
    url.searchParams.set("page", cursor);
  }
  throw invalid();
}
