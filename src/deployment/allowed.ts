// How much is allowed after a restoration (ADR 0010, decision 12). A standing permission that was there then and still is
// can have been widened or narrowed in between, in the same row. Then it allows what both allow, and no more: what was
// widened since wasn't given for the ledger that comes back, and what was narrowed since isn't given any more. Where two
// can't be compared, as with another profile or another audience, neither is given, and the owner decides again.
//
// A decision on one thing is something else. A message that was let through, a plan or a claim that was approved: that is
// used once, or not at all, and stays as it was decided. Who a task is given to is in between: it is about one thing, but
// holds until it is changed. Such a task waits for the owner (src/deployment/tasks.ts).
import type { SQLOutputValue } from "node:sqlite";
import type { Mode, Rule } from "../billing-types.ts";
import { DEFAULTS } from "../development/settings.ts";
import { DEFAULT_CLAIM_LIMITS } from "../working-claims.ts";

export type Row = Record<string, SQLOutputValue>;
type Value = SQLOutputValue | undefined;

const less = <T extends Value>(a: T, b: T): T => (Number(a) < Number(b) ? a : b);
/** The stricter of two words of a list that begins with the strictest. One that isn't in it is as the strictest. */
const stricter =
  <T extends string>(...order: readonly [T, ...T[]]) =>
  (a: unknown, b: unknown): T =>
    order[Math.max(0, Math.min(order.indexOf(a as T), order.indexOf(b as T)))]!;
const parsed = (text: unknown): Record<string, unknown> => {
  try {
    const value: unknown = JSON.parse(String(text));
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const same = (then: Row, now: Row, ...columns: string[]) => columns.every((c) => then[c] === now[c]);
const up = (revision: Value) => BigInt(revision as bigint) + 1n;

/** By table: the row a restoration leaves of one that says something else now than it did then. Null: none. */
export const NARROWER: Readonly<Record<string, (then: Row, now: Row) => Row | null>> = {
  // Given again since for another folder of that name.
  agent_contact_consents: (then, now) => (same(then, now, "identity", "registered_at") ? now : null),
  agent_project_directions: (then, now) => ({ ...now, replies: less(then.replies, now.replies)! }),
  agent_exchanges: (then, now) => {
    const both = less(then.budget, now.budget)!;
    const budget = Number(both) < Number(now.used) ? now.used! : both;
    return { ...now, budget, state: now.state === "open" && Number(now.used) >= Number(budget) ? "capped" : now.state! };
  },
  // A run that ended has nothing left to give, and is on record as it ended. One that the owner had paused is paused.
  team_runs: (then, now) => {
    if (now.state === "ended") return now;
    const both = less(then.turn_limit, now.turn_limit)!;
    const paused: Row = then.state === "paused" && now.state === "running" ? { state: "paused", paused_at: then.paused_at! } : {};
    return { ...now, turn_limit: Number(both) < Number(now.turns_used) ? now.turns_used! : both, ...paused };
  },
  // One run at a time, or one for each workstream. What somebody has open of it is old.
  team_execution: (then, now) => ({ ...now, mode: stricter("single", "workstreams")(then.mode, now.mode), revision: up(now.revision) }),
  // Whom a task is given to: the roles of the whole project, or those of one workstream in one folder. Given to others
  // since, or again since, it is given to nobody until the owner does it (tasks.ts has the rest). It is off by the
  // workstream that is there then, since one for the whole project can't be.
  work_task_scopes: (then, now) => {
    const as = same(then, now, "generation", "scope", "identity") && !Number(then.suspended);
    if (as || Number(now.suspended) || (then.scope === "" && now.scope === "")) return now;
    const { scope, identity } = then.scope === "" ? now : then;
    return { ...now, scope: scope!, identity: identity!, suspended: 1n, version: up(now.version) };
  },
  development_projects: (then, now) => {
    const [a, b] = [
      { ...DEFAULTS, ...parsed(then.settings) },
      { ...DEFAULTS, ...parsed(now.settings) },
    ];
    // Other commands than then: running fewer checks is no narrower, so nothing runs until the owner turns it on again.
    const commands = JSON.stringify([a.setup, a.checks]) === JSON.stringify([b.setup, b.checks]);
    const mode = commands ? stricter("off", "observe", "coordinate")(then.mode, now.mode) : "off";
    const least = { reruns: less(a.reruns, b.reruns), corrections: less(a.corrections, b.corrections) };
    const settings = { ...b, ...least, mode, wake: a.wake && b.wake, github: a.github && b.github };
    // What somebody has open of it is old.
    return { ...now, mode, settings: JSON.stringify(settings), revision: up(now.revision) };
  },
  knowledge_trust: (then, now) => ({ ...now, mode: stricter("manual", "project")(then.mode, now.mode) }),
  knowledge_trust_rules: (then, now) => {
    const rule = { ...now, can_read: less(then.can_read, now.can_read)!, contribute: less(then.contribute, now.contribute)! };
    return same(then, now, "profile") && (Number(rule.can_read) || Number(rule.contribute)) ? rule : null;
  },
  knowledge_read_settings: (then, now) => (same(then, now, "profile") ? now : { ...now, profile: null }),
  knowledge_read_collections: (then, now) => (same(then, now, "audience") ? { ...now, include_new: less(then.include_new, now.include_new)! } : null),
  native_startup: (then, now) => (same(then, now, "selection", "binding") ? now : null),
  work_project_settings: (then, now) => {
    const [a, b] = [parsed(then.limits), parsed(now.limits)];
    // Only a limit that differs from the usual one is written down.
    const limits = Object.fromEntries(
      Object.entries(DEFAULT_CLAIM_LIMITS)
        .map(([name, usual]) => [name, less(Number(a[name] ?? usual), Number(b[name] ?? usual)), usual] as const)
        .flatMap(([name, n, usual]) => (n === usual ? [] : [[name, n] as const])),
    );
    return {
      ...now,
      ...{ mode: stricter("off", "ask", "allow")(then.mode, now.mode), team: stricter("off", "ask", "auto")(then.team, now.team) },
      acceptance: stricter("owner-after-review", "owner")(then.acceptance, now.acceptance),
      offers: stricter("owner", "designated")(then.offers, now.offers),
      review_separation: stricter("integration", "session")(then.review_separation, now.review_separation),
      review_trust: stricter("corroborated", "routing")(then.review_trust, now.review_trust),
      // For the folder it was turned on for, and no other one at that path.
      organize: same(then, now, "organize_identity") ? stricter("off", "suggest", "auto")(then.organize, now.organize) : "off",
      limits: JSON.stringify(limits),
    };
  },
};

const NOTHING: Rule = { mode: "subscription", monthlyCents: 0, taskCents: 0, stopPercent: 80, sources: [] };
/** What may be spent with one provider: by the stricter way of the two, up to the lower amounts, from sources in both. */
function cheaper(then: Rule, now: Rule): Rule {
  // Left to the provider: there are no amounts to compare.
  if (then.mode === "provider") return now;
  if (now.mode === "provider") return then;
  return {
    mode: stricter<Mode>("subscription", "strict", "monitored")(then.mode, now.mode),
    monthlyCents: Math.min(then.monthlyCents, now.monthlyCents),
    taskCents: Math.min(then.taskCents, now.taskCents),
    stopPercent: Math.min(then.stopPercent, now.stopPercent),
    sources: now.sources.filter((s) => then.sources.includes(s)),
  };
}
interface Policy {
  provider: string;
  revision: number;
  settings: string;
}
/** The rules for spending that a restoration changes. A provider without a rule of its own goes by the general one, "". */
export function spending(then: readonly Policy[], now: readonly Policy[]): Policy[] {
  const of = (policies: readonly Policy[], provider: string): Rule => {
    const own = policies.find((p) => p.provider === provider) ?? policies.find((p) => p.provider === "");
    return { ...NOTHING, ...(own && (parsed(own.settings) as Partial<Rule>)) };
  };
  const text = (rule: Rule) => JSON.stringify([rule.mode, rule.monthlyCents, rule.taskCents, rule.stopPercent, [...rule.sources].sort()]);
  const revision = Math.max(...[...then, ...now].map((p) => Number(p.revision)), 0) + 1;
  const general = cheaper(of(then, ""), of(now, ""));
  const providers = new Set([...then, ...now].map((p) => p.provider));
  return [...providers].flatMap((provider) => {
    const rule = cheaper(of(then, provider), of(now, provider));
    // What it goes by if nothing is written: its own rule of now, or the general one as it will be.
    const usual = now.some((p) => p.provider === provider) ? of(now, provider) : general;
    return text(rule) === text(usual) ? [] : [{ provider, revision, settings: JSON.stringify(rule) }];
  });
}
