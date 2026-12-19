// What the workbench shows of the registry (docs/provider-capability-registry.md §11): for each agent's signed-in
// account, the facts recorded about that account and how fresh they are. Read-only. Each account's facts are read
// with that account's own scope, so a page never shows one sign-in's facts under another.
import type { RegistryAccountView, RegistryFactView, RegistryView } from "../api-types.ts";
import type { QuotaReading } from "../quotas.ts";
import { accountOf } from "./feed.ts";
import type { Registry } from "./registry.ts";

const ACCOUNT_FACTS = ["plan", "signal"] as const;

function fact(registry: Registry, agent: string, field: (typeof ACCOUNT_FACTS)[number], account: string): RegistryFactView {
  const query = { kind: "account", subject: agent, field, scope: { account } };
  const resolved = registry.resolve(query);
  const history = registry.history(query);
  // A stale or disputed fact has no value in force: say when it was last read, and what was read.
  const behind = history.filter((o) => (resolved.seqs.length ? resolved.seqs : resolved.others).includes(o.seq));
  const last = behind[behind.length - 1];
  return {
    field,
    status: resolved.status,
    ...(typeof resolved.value === "string" ? { value: resolved.value } : {}),
    ...(resolved.status === "stale" && typeof last?.value === "string" ? { lastValue: last.value } : {}),
    ...(last ? { at: last.confirmedAt, source: last.source.locator ?? last.source.id } : {}),
  };
}

export function registryView(registry: Registry, readings: QuotaReading[]): RegistryView {
  const accounts: RegistryAccountView[] = readings.map((reading) => {
    const account = accountOf(reading);
    return {
      agent: reading.agent,
      ...(reading.account?.label ? { label: reading.account.label } : {}),
      ...(reading.error ? { readError: reading.error } : {}),
      facts: ACCOUNT_FACTS.map((field) => fact(registry, reading.agent, field, account)),
    };
  });
  const harnesses = registry
    .list({ kind: "harness" })
    .filter((e) => e.field === "name" && typeof e.resolved.value === "string")
    .map((e) => ({ id: e.subject, name: e.resolved.value as string }));
  const current = registry.snapshots().find((s) => s.current);
  return { accounts, harnesses, snapshot: current ? { id: current.id, at: current.at } : null };
}
