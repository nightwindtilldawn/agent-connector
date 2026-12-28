import type { AgentUsage, NativeReleaseView } from "../../src/api-types.ts";
import { billingSource } from "./agent-profiles.ts";

export const isBuildRelease = (r: NativeReleaseView) => r.startup?.integration === "grok-acp" || r.provider === "Grok Build";

// Model records retain their original source. Group billing rows once for the
// comparison, retaining the exact integration and source in the detail view.
export function usageSources(known: string[], usage: AgentUsage) {
  const ids = new Set(known);
  for (const row of usage.models) ids.add(row.agent);
  const chargesBySource = new Map<string, AgentUsage["charges"]>();
  for (const charge of usage.charges) {
    const id = billingSource(charge.integration);
    ids.add(id);
    const rows = chargesBySource.get(id) ?? [];
    rows.push(charge);
    chargesBySource.set(id, rows);
  }
  return { ids: [...ids], usage, chargesBySource };
}
