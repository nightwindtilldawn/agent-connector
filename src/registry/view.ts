// What the workbench shows of the registry (docs/provider-capability-registry.md §11): for each agent's signed-in
// account, the facts recorded about that account and how fresh they are. Read-only. Each account's facts are read
// with that account's own scope, so a page never shows one sign-in's facts under another.
import type { RegistryAccountView, RegistryCheckView, RegistryEvidenceView, RegistryFactView, RegistryView } from "../api-types.ts";
import type { QuotaReading } from "../quotas.ts";
import { clientView } from "./client-view.ts";
import { readingScope } from "./feed.ts";
import { DIMENSIONS, FIELDS, type Scope } from "./fields.ts";
import { dimensionState, type Query, type Registry } from "./registry.ts";

const ACCOUNT_FACTS = ["plan", "signal"] as const;

function evidence(registry: Registry, query: Query) {
  const resolved = registry.resolve(query);
  const ids = resolved.seqs.length ? resolved.seqs : resolved.others;
  const behind = ids.length ? registry.history(query).filter((o) => ids.includes(o.seq)) : [];
  const last = behind.sort((a, b) => a.confirmedAt - b.confirmedAt).at(-1);
  const info: RegistryEvidenceView = last ? { at: last.confirmedAt, source: last.source.locator ?? last.source.id } : {};
  // Stop showing a positive result even if the engine is unreachable at the next evidence transition.
  if (resolved.status === "resolved" || resolved.status === "disputed") {
    // Operational sources age out individually. Reference freshness uses the latest agreement.
    // An explicit expiry can change either result before its freshness limit.
    const { class: fieldClass, maxAgeMs } = FIELDS[query.field];
    let next = Infinity;
    for (const o of behind) {
      next = Math.min(next, o.validUntil ?? Infinity);
      if (fieldClass === "operational" && maxAgeMs !== null) next = Math.min(next, o.confirmedAt + maxAgeMs + 1);
    }
    if (fieldClass === "reference" && resolved.at !== undefined && maxAgeMs !== null) next = Math.min(next, resolved.at + maxAgeMs + 1);
    if (Number.isFinite(next)) info.recheckAt = next;
  }
  return { resolved, last, info };
}

function fact(registry: Registry, agent: string, field: (typeof ACCOUNT_FACTS)[number], scope: Scope): RegistryFactView {
  const { resolved, last, info } = evidence(registry, { kind: "account", subject: agent, field, scope });
  return {
    field,
    status: resolved.status,
    ...(typeof resolved.value === "string" ? { value: resolved.value } : {}),
    ...(resolved.status === "stale" && typeof last?.value === "string" ? { lastValue: last.value } : {}),
    ...info,
  };
}

// The page names a harness, never a particular model or route. No current binary version is identified by
// the quota reader. A qualification recorded against any other scope must never be displayed as this one.
function checks(registry: Registry, agent: string, account: Scope, plan: RegistryFactView): RegistryCheckView[] {
  const scopes: Partial<Record<RegistryCheckView["dimension"], Scope>> = { availability: {}, entitlement: account };
  if (plan.value && plan.status === "resolved") scopes.planEligibility = { plan: plan.value };
  return DIMENSIONS.map((dimension) => {
    const scope = scopes[dimension];
    if (!scope) return { dimension, state: "unknown" };
    const { resolved, info } = evidence(registry, { kind: "harness", subject: agent, scope, field: dimension });
    const state = dimensionState(resolved);
    if (state === "unknown") return { dimension, state };
    if (dimension === "planEligibility" && plan.recheckAt !== undefined) info.recheckAt = Math.min(info.recheckAt ?? Infinity, plan.recheckAt);
    return { dimension, state, ...info };
  });
}

export function registryView(registry: Registry, readings: QuotaReading[]): RegistryView {
  const accounts: RegistryAccountView[] = readings.map((reading) => {
    const scope = readingScope(reading);
    const facts = ACCOUNT_FACTS.map((field) => fact(registry, reading.agent, field, scope));
    return {
      agent: reading.agent,
      ...(reading.account?.label ? { label: reading.account.label } : {}),
      ...(reading.error ? { readError: reading.error } : {}),
      facts,
      checks: checks(registry, reading.agent, scope, facts[0]),
    };
  });
  const harnesses = registry
    .list({ kind: "harness" })
    .filter((e) => e.field === "name" && typeof e.resolved.value === "string")
    .map((e) => ({ id: e.subject, name: e.resolved.value as string }));
  const current = registry.snapshots().find((s) => s.current);
  return { clients: clientView(registry), accounts, harnesses, snapshot: current ? { id: current.id, at: current.at } : null };
}
