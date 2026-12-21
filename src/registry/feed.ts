// What the engine already knows, recorded in the registry: the agents it reads, and what each quota reader says
// about the signed-in account. Nothing here reaches a service; the readers do that on their own pace (src/quotas.ts).
import { createHash } from "node:crypto";
import { accountKey } from "../balances.ts";
import type { QuotaReading } from "../quotas.ts";
import type { Scope } from "./fields.ts";
import type { Registry } from "./registry.ts";

/**
 * The account a reading is about, as a registry scope. The reader's own id where it gives one (the key the balance
 * book uses); otherwise a digest of the label it shows, so two sign-ins of one agent stay apart without the
 * registry keeping an address. A reading that can't tell is that agent's unnamed account.
 */
export function accountOf(reading: Pick<QuotaReading, "agent" | "account">): string {
  const { id, label } = reading.account ?? {};
  if (id) return accountKey(reading.agent, id);
  if (label) return accountKey(reading.agent, "label:" + createHash("sha256").update(label).digest("hex").slice(0, 16));
  return accountKey(reading.agent);
}

/**
 * An unnamed account is a history bucket, not proof of a continuing sign-in. Bind its facts to one reading,
 * including its shape in case two different readings share a timestamp. Keep the key stable over a restart
 * without persisting a label or error text. Never use this key as an authenticated identity.
 */
export function readingScope(reading: QuotaReading): Scope {
  const account = accountOf(reading);
  if (reading.account?.id || reading.account?.label) return { account };
  const facts = [reading.observedAt, reading.source, reading.account?.plan, reading.accountSignal, !!reading.error];
  return { account, connection: "reading:" + createHash("sha256").update(JSON.stringify(facts)).digest("hex") };
}

/**
 * Records the account facts of one successful reading; returns how many. A failed read records nothing: a failure
 * is never a "no", and the facts it leaves behind go stale by themselves. So does a reading that can't say when the
 * service was asked.
 */
export function observeReading(registry: Registry, reading: QuotaReading): number {
  if (reading.error || reading.observedAt === null || !Number.isFinite(reading.observedAt)) return 0;
  const base = {
    kind: "account",
    subject: reading.agent,
    scope: readingScope(reading),
    source: { kind: "reader" as const, id: `quota:${reading.agent}`, locator: reading.source || undefined },
    fetchedAt: reading.observedAt,
  };
  let count = 0;
  if (reading.account?.plan) {
    registry.observe({ ...base, field: "plan", value: reading.account.plan });
    count++;
  }
  if (reading.accountSignal) {
    registry.observe({ ...base, field: "signal", value: reading.accountSignal });
    count++;
  }
  return count;
}

/** The agents this engine reads, as harness records, and the first snapshot. Safe to repeat at every start. */
export function seedAgents(registry: Registry, agents: ReadonlyArray<{ id: string; name: string }>) {
  for (const agent of agents)
    registry.observe({ kind: "harness", subject: agent.id, field: "name", value: agent.name, source: { kind: "seed", id: "agents" } });
  registry.promote("The agents this engine reads");
}
