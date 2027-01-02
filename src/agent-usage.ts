// A read-only projection of the statistics and billing ledgers. No session
// metadata or raw keys cross this boundary. Never join a charge to a token row:
// neither ledger supplies a reliable key for that relationship.
import { identifiedAntigravityResponse } from "./agents/antigravity-usage.ts";
import { TRANSCRIPT_AGENTS } from "./agents/index.ts";
import type { Db } from "./db.ts";
import type { AgentUsage, ModelUsage } from "./api-types.ts";
import { CURSOR_AGENT, CURSOR_LOG, displayUsageAgent, usageOrigin } from "./grok-usage.ts";
import { periodOf } from "./stats.ts";

export function agentUsage(db: Db, edges: number[], includeBilling: boolean): AgentUsage {
  const from = edges[0],
    to = edges[edges.length - 1];
  const sums = new Map<string, ModelUsage>();
  const counters = new Map<string, ((key: string) => boolean) | undefined>(TRANSCRIPT_AGENTS.map((a) => [a.id, a.identifiedResponse]));
  counters.set("antigravity", identifiedAntigravityResponse);
  // Cursor's own log gives one row per model call. Its other sources give turns or runs.
  counters.set(CURSOR_AGENT, (key) => key.startsWith(CURSOR_LOG + ":"));
  const events = db.prepare(`SELECT agent,model,at,input+cache_read+cache_write AS prompt,output,key
     FROM events WHERE at >= ? AND at < ?`);
  for (const e of events.iterate(from, to)) {
    const recorded = String(e.agent),
      model = String(e.model),
      key = String(e.key),
      agent = displayUsageAgent(recorded, model),
      origin = usageOrigin(recorded, model, key),
      period = periodOf(edges, Number(e.at));
    const id = JSON.stringify([agent, origin, model, period]);
    let row = sums.get(id);
    if (!row) {
      row = { agent, model, period, input: 0, output: 0, requests: 0, ...((agent === CURSOR_AGENT || origin !== agent) && { origin }) };
      sums.set(id, row);
    }
    row.input += Number(e.prompt);
    row.output += Number(e.output); // includes reasoning
    // Count only when every row identifies one response. Other readers may
    // publish turn totals, deltas, or several models for one turn.
    row.requests = row.requests !== null && counters.get(recorded)?.(key) ? row.requests + 1 : null;
  }
  const charges = includeBilling
    ? (db
        .prepare(`SELECT integration,source,SUM(charged) AS cents,
    COUNT(*) FILTER(WHERE charged IS NULL) AS pending FROM billing_tasks
    WHERE opened >= ? AND opened < ? GROUP BY integration,source`)
        .all(from, to) as AgentUsage["charges"])
    : [];
  return { models: [...sums.values()], charges };
}
