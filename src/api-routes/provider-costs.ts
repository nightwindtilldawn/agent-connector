import type { ApiProvider } from "./provider-catalog.ts";
import type { ConversationReport } from "./conversation-costs.ts";

// Supplied by a trusted collector for one dedicated project, team or account.
// A closed UTC interval starts at month start and excludes end. A balance,
// renderer value or partial page cannot substitute for the collector.
export interface CostWindow {
  provider: ApiProvider;
  account: string;
  start: number;
  end: number;
  revision: number;
  complete: boolean;
  data: unknown;
}
const day = 86400000;
const unavailable = () => Error("No comparable provider statement.");
function checkWindow({ start, end, account }: Pick<CostWindow, "start" | "end" | "account">) {
  if (
    !/^[a-zA-Z0-9_-]{1,128}$/.test(account) ||
    ![start, end].every((t) => Number.isSafeInteger(t) && t >= 0 && t % 1000 === 0) ||
    end <= start ||
    end > Date.now() ||
    new Date(start).toISOString().slice(7) !== "-01T00:00:00.000Z" ||
    new Date(start).toISOString().slice(0, 7) !== new Date(end - 1).toISOString().slice(0, 7)
  )
    throw unavailable();
}
export function costRequest(window: Pick<CostWindow, "provider" | "account" | "start" | "end">, key: string) {
  checkWindow(window);
  const { account, start, end, provider } = window;
  const headers = { authorization: "Bearer " + key, "content-type": "application/json" };
  if (provider === "openai-api") {
    const url = new URL("https://api.openai.com/v1/organization/costs");
    url.search = new URLSearchParams({
      start_time: String(start / 1000),
      end_time: String(end / 1000),
      project_ids: account,
      group_by: "project_id",
      bucket_width: "1d",
      limit: "31",
    }).toString();
    return new Request(url, { headers, redirect: "error" });
  }
  if (provider === "xai-api") {
    const time = (t: number) => new Date(t).toISOString().slice(0, 19).replace("T", " ");
    const analyticsRequest = {
      timeRange: { startTime: time(start), endTime: time(end), timezone: "Etc/GMT" },
      timeUnit: "TIME_UNIT_DAY",
      values: [{ name: "usd", aggregation: "AGGREGATION_SUM" }],
      groupBy: [],
      filters: [],
    };
    return new Request("https://management-api.x.ai/v1/billing/teams/" + account + "/usage", {
      headers,
      redirect: "error",
      method: "POST",
      body: JSON.stringify({ analyticsRequest }),
    });
  }
  // DeepSeek and Google require a dedicated gross-cost export.
  throw unavailable();
}
type Scope = Pick<CostWindow, "provider" | "account" | "start" | "end">;
// The worker supplies the collector, never the renderer. Export jobs must
// attest the actual closed window. A failed query has no monetary value.
export async function collectWindow(
  scope: Scope,
  revision: number,
  key: string,
  source: {
    request(query: Request): Promise<Response>;
    readExport(scope: Scope): Promise<CostWindow>;
  },
): Promise<CostWindow> {
  checkWindow(scope);
  const { provider, account, start, end } = scope;
  if (provider === "deepseek-api" || provider === "gemini-api") {
    const result = await source.readExport({ provider, account, start, end });
    if (result.start !== start || result.end !== end || result.provider !== provider || result.account !== account || result.complete !== true)
      throw unavailable();
    return result;
  }
  const result = await source.request(costRequest(scope, key));
  if (result.status !== 200 || result.redirected || !/^application\/json(?:;|$)/i.test(result.headers.get("content-type") ?? "")) throw unavailable();
  return { provider, account, start, end, revision, complete: true, data: await result.json() };
}
function rows(value: unknown) {
  if (!Array.isArray(value) || value.some((v) => !v || typeof v !== "object" || Array.isArray(v))) throw unavailable();
  return value as Record<string, unknown>[];
}
function ticks(value: unknown) {
  if (typeof value !== "number" && typeof value !== "string") throw unavailable();
  if (typeof value === "string" && !/^\d{1,10}(\.\d{1,10})?$/.test(value)) throw unavailable();
  const scaled = Number(value) * 1e10;
  if (!Number.isSafeInteger(Math.round(scaled)) || scaled < 0 || Math.abs(scaled - Math.round(scaled)) > 0.0001) throw unavailable();
  return BigInt(Math.round(scaled));
}
export function providerStatement(provider: ApiProvider, account: string, w: CostWindow): ConversationReport {
  checkWindow(w);
  if (w.complete !== true || w.provider !== provider || w.account !== account || !Number.isSafeInteger(w.revision) || w.revision < 0) throw unavailable();
  const { start, end, data } = w;
  const days = Math.ceil((end - start) / day);
  const body = data as Record<string, unknown>;
  let total = 0n;
  if (provider === "openai-api") {
    const buckets = rows(body.data);
    if (body.has_more !== false || body.next_page != null || buckets.length !== days) throw unavailable();
    let seen = false;
    for (const [index, bucket] of buckets.entries()) {
      const at = start + index * day;
      if (bucket.start_time !== at / 1000 || bucket.end_time !== Math.min(at + day, end) / 1000) throw unavailable();
      const lines = rows(bucket.results);
      if (lines.length > 1) throw unavailable();
      for (const line of lines) {
        const amount = line.amount as Record<string, unknown>;
        if (line.project_id !== account || amount.currency !== "usd") throw unavailable();
        total += ticks(amount.value);
        seen = true;
      }
    }
    if (!seen) throw unavailable();
  } else if (provider === "xai-api") {
    const series = rows(body.timeSeries);
    if (body.limitReached !== false || series.length !== 1 || !Array.isArray(series[0].group) || series[0].group.length) throw unavailable();
    const points = rows(series[0].dataPoints);
    if (points.length !== days) throw unavailable();
    for (const [index, p] of points.entries()) {
      if (
        typeof p.timestamp !== "string" ||
        !p.timestamp.endsWith("Z") ||
        Date.parse(p.timestamp) !== start + index * day ||
        !Array.isArray(p.values) ||
        p.values.length !== 1
      )
        throw unavailable();
      total += ticks(p.values[0]);
    }
  } else {
    // Contract for a trusted daily export job. Group by UTC day, filter
    // Gemini service and project / DeepSeek account before producing rows.
    const lines = rows(data);
    if (lines.length !== days) throw unavailable();
    for (const [index, line] of lines.entries()) {
      const at = start + index * day;
      if (line.start !== at || line.end !== Math.min(end, at + day) || line.currency !== "USD") throw unavailable();
      if (provider === "gemini-api" && line.project === account && line.service === "Gemini API") total += ticks(line.cost);
      else if (provider === "deepseek-api" && line.account === account) total += ticks(line.gross_usd);
      else throw unavailable();
    }
  }
  // Round once after summing the whole covered month.
  const cents = Number((total + 50000000n) / 100000000n);
  if (!Number.isSafeInteger(cents * 10000)) throw unavailable();
  return { provider, account, month: new Date(start).toISOString().slice(0, 7), through: end - 1, revision: w.revision, currency: "USD", cents };
}
