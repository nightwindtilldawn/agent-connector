// What the workbench shows of the registry (docs/provider-capability-registry.md §11): for each agent's signed-in
// account, the facts recorded about that account and how fresh they are. Read-only. Each account's facts are read
// with that account's own scope, so a page never shows one sign-in's facts under another.
import type { RegistryAccountView, RegistryCheckView, RegistryEvidenceView, RegistryFactView, RegistryView } from "../api-types.ts";
import type { QuotaReading } from "../quotas.ts";
import { readingScope } from "./feed.ts";
import { DIMENSIONS, FIELDS, type Scope } from "./fields.ts";
import type { Query, Registry } from "./registry.ts";

const ACCOUNT_FACTS = ["plan", "signal"] as const;

function evidence(registry: Registry, query: Query) {
  const resolved = registry.resolve(query);
  const ids = resolved.seqs.length ? resolved.seqs : resolved.others;
  const behind = ids.length ? registry.history(query).filter((o) => ids.includes(o.seq)) : [];
  const last = behind.sort((a, b) => a.confirmedAt - b.confirmedAt).at(-1);
  const info: RegistryEvidenceView = last ? { at: last.confirmedAt, source: last.source.locator ?? last.source.id } : {};
  // Stop showing a positive result even if the engine is unreachable at the next evidence transition.
  if (resolved.status === "resolved" || resolved.status === "disputed") {
    const age = FIELDS[query.field].maxAgeMs;
    const ends = behind.map((o) => Math.min(o.validUntil ?? Infinity, age === null ? Infinity : o.confirmedAt + age + 1));
    const next = Math.min(...ends);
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
    const query = { kind: "harness", subject: agent, scope };
    const state = registry.verify({ ...query, dimension });
    if (state === "unknown") return { dimension, state };
    const { info } = evidence(registry, { ...query, field: dimension });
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
  return { accounts, harnesses, snapshot: current ? { id: current.id, at: current.at } : null };
}
