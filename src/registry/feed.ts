// What the engine already knows, recorded in the registry: the agents it reads, and what each quota reader says
// about the signed-in account. Nothing here reaches a service; the readers do that on their own pace (src/quotas.ts).
import { createHash } from "node:crypto";
import { accountKey } from "../balances.ts";
import type { RecordedToolStartup, ToolStartupPhase } from "../api-types.ts";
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

/** How far a client's MCP startup got, least first: the values of the `toolStartup` field. */
export const TOOL_STARTUP_PHASES = ["started", "initialized", "listed"] as const satisfies readonly ToolStartupPhase[];
/** While nothing changes, a harness's summary is confirmed no more often than this. */
export const TOOL_STARTUP_CONFIRM_MS = 3 * 60_000;
/** After a write fails, a harness's summary is not tried again for this long, so a failing ledger costs reports little. */
export const TOOL_STARTUP_RETRY_MS = 60_000;
const TOOL_STARTUP_READER = "mcp-readiness/1";

const startupQuery = (harness: string) => ({ kind: "harness", subject: harness, field: "toolStartup", scope: { harness } });

/**
 * Keeps one summary per harness in the registry: the furthest startup phase any of its relays reports now. `note`
 * is called as relay reports arrive; it writes when the phase differs from what it last wrote, and otherwise only
 * confirms it every few minutes, so a steady state adds no rows and few writes. It never records a "no": when no
 * relay reports, nothing is written and the summary goes stale by itself. No session, relay id, client name or
 * environment value is stored.
 *
 * The write is synchronous, in the request that carried the report. A write that fails throws once, for the caller
 * to log, and that harness is then left alone for a minute: a live client can be missing from the summary, which
 * is why the summary is never read as "no client".
 */
export function toolStartupFeed(registry: Registry, options: { now?: () => number; confirmMs?: number; retryMs?: number } = {}) {
  const now = options.now ?? Date.now;
  const confirmMs = options.confirmMs ?? TOOL_STARTUP_CONFIRM_MS;
  const retryMs = options.retryMs ?? TOOL_STARTUP_RETRY_MS;
  const written = new Map<string, { phase: ToolStartupPhase; at: number }>();
  const failed = new Map<string, number>();
  return {
    note(harness: string, phase: ToolStartupPhase | null): boolean {
      if (phase === null || !TOOL_STARTUP_PHASES.includes(phase)) return false;
      const at = now();
      const last = written.get(harness);
      if (last && last.phase === phase && at - last.at < confirmMs) return false;
      const failedAt = failed.get(harness);
      if (failedAt !== undefined && at - failedAt < retryMs) return false;
      try {
        registry.observe({ ...startupQuery(harness), value: phase, source: { kind: "reader", id: TOOL_STARTUP_READER }, fetchedAt: at });
      } catch (error) {
        failed.set(harness, at);
        throw error;
      }
      failed.delete(harness);
      written.set(harness, { phase, at });
      return true;
    },
  };
}

/**
 * A harness's recorded tool startup, as the registry resolves it now. Information only.
 *
 * The registry's field rules admit any reader and any string. The one writer and its three words are this file's
 * contract, so it is checked again on the way out: a row from another reader, with another word, or carrying a
 * locator or evidence, is shown as unknown.
 */
export function recordedToolStartup(registry: Registry, harness: string): RecordedToolStartup {
  const query = startupQuery(harness);
  const resolved = registry.resolve(query);
  const history = registry.history(query);
  const phase = (v: unknown) => ((TOOL_STARTUP_PHASES as readonly unknown[]).includes(v) ? (v as ToolStartupPhase) : undefined);
  const ours = (o: (typeof history)[number]) =>
    o.source.kind === "reader" && o.source.id === TOOL_STARTUP_READER && o.source.locator === null && o.evidence === null && !!phase(o.value);
  if (resolved.status === "resolved") {
    const behind = history.filter((o) => resolved.seqs.includes(o.seq));
    return behind.length > 0 && behind.every(ours) && phase(resolved.value)
      ? { status: "resolved", phase: phase(resolved.value), at: resolved.at }
      : { status: "unknown" };
  }
  const last = history.at(-1);
  if (resolved.status === "stale") return last && ours(last) ? { status: "stale", lastPhase: phase(last.value), at: last.confirmedAt } : { status: "unknown" };
  return { status: resolved.status };
}

/** The agents this engine reads, as harness records, and the first snapshot. Safe to repeat at every start. */
export function seedAgents(registry: Registry, agents: ReadonlyArray<{ id: string; name: string }>) {
  for (const agent of agents)
    registry.observe({ kind: "harness", subject: agent.id, field: "name", value: agent.name, source: { kind: "seed", id: "agents" } });
  registry.promote("The agents this engine reads");
}
