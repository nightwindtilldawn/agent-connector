// Messaging policy (docs/stage-7-design.md §4, §7.5): the behaviour defaults
// the user may change, each within fixed bounds, kept in one module and one
// file (`messaging-policy.json` in the data folder, `messaging-policy/1`).
//
// Reading never trusts the file: a missing or unreadable file gives the
// defaults, an unknown key is dropped, and a value out of range is clamped to
// its bound (so a hand-edited file can't widen a limit). Writing validates and
// refuses out-of-range values rather than clamping them, so the user sees why.
// Every guard and limiter reads the policy as it stands at that moment.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface MessagingPolicy {
  schema: "messaging-policy/1";
  /** Agent messaging on or off (the `enabled` guard). */
  enabled: boolean;
  /** Hold an unordered session pair's first message for the user (the `pair-approval` guard). */
  firstContactApproval: boolean;
  /** Agent sends per exchange (the exchange-budget limiter). */
  exchangeBudget: number;
  /** Sends per session per minute (the session-rate limiter). */
  sendsPerMinute: number;
  /** How long a held message waits for the user before it expires. */
  heldExpiryMs: number;
  /** Message text is cleared after this long. */
  contentRetentionDays: number;
  /** Message rows and audit entries are removed after this long (at least the content retention). */
  metadataRetentionDays: number;
  /** The longest message, in characters (never above the recipient's own limit either). */
  maxChars: number;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const DEFAULT_POLICY: MessagingPolicy = {
  schema: "messaging-policy/1",
  enabled: false,
  firstContactApproval: true,
  exchangeBudget: 6,
  sendsPerMinute: 6,
  heldExpiryMs: 15 * MINUTE,
  contentRetentionDays: 30,
  metadataRetentionDays: 90,
  maxChars: 16_000,
};

type NumericKey = { [K in keyof MessagingPolicy]: MessagingPolicy[K] extends number ? K : never }[keyof MessagingPolicy];

/** Each number's allowed range (§4). Metadata retention is also held at or above content retention. */
export const POLICY_BOUNDS: Record<NumericKey, { min: number; max: number }> = {
  exchangeBudget: { min: 1, max: 50 },
  sendsPerMinute: { min: 1, max: 60 },
  heldExpiryMs: { min: MINUTE, max: 24 * HOUR },
  contentRetentionDays: { min: 1, max: 365 },
  metadataRetentionDays: { min: 1, max: 730 },
  maxChars: { min: 1, max: 32_000 },
};

const BOOLEAN_KEYS = ["enabled", "firstContactApproval"] as const;
const NUMERIC_KEYS = Object.keys(POLICY_BOUNDS) as NumericKey[];

const clamp = (n: number, { min, max }: { min: number; max: number }) => Math.min(max, Math.max(min, Math.round(n)));

/** A policy from anything: defaults for what's missing or malformed, numbers clamped to their bounds. */
export function normalizePolicy(input: unknown): MessagingPolicy {
  const v = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  const out: MessagingPolicy = { ...DEFAULT_POLICY };
  for (const k of BOOLEAN_KEYS) if (typeof v[k] === "boolean") out[k] = v[k] as boolean;
  for (const k of NUMERIC_KEYS) if (typeof v[k] === "number" && Number.isFinite(v[k])) out[k] = clamp(v[k] as number, POLICY_BOUNDS[k]);
  out.metadataRetentionDays = Math.max(out.metadataRetentionDays, out.contentRetentionDays);
  return out;
}

/**
 * Validates a change (`PUT /api/v1/policy`): the reasons it's refused, or the policy it makes. Unknown keys and
 * out-of-range values are refused, never silently adjusted.
 */
export function applyChange(current: MessagingPolicy, change: unknown): { ok: true; policy: MessagingPolicy } | { ok: false; problems: string[] } {
  if (!change || typeof change !== "object" || Array.isArray(change)) return { ok: false, problems: ["Send the settings to change as an object."] };
  const problems: string[] = [];
  const next: MessagingPolicy = { ...current };
  for (const [k, value] of Object.entries(change as Record<string, unknown>)) {
    if (k === "schema") continue;
    if ((BOOLEAN_KEYS as readonly string[]).includes(k)) {
      if (typeof value !== "boolean") problems.push(`${k} must be true or false.`);
      else (next as any)[k] = value;
    } else if ((NUMERIC_KEYS as string[]).includes(k)) {
      const b = POLICY_BOUNDS[k as NumericKey];
      if (typeof value !== "number" || !Number.isInteger(value)) problems.push(`${k} must be a whole number.`);
      else if (value < b.min || value > b.max) problems.push(`${k} must be between ${b.min} and ${b.max}.`);
      else (next as any)[k] = value;
    } else problems.push(`${k} isn't a messaging setting.`);
  }
  if (next.metadataRetentionDays < next.contentRetentionDays) problems.push("Metadata retention can't be shorter than content retention.");
  return problems.length ? { ok: false, problems } : { ok: true, policy: next };
}

export const policyPath = (dataDir: string) => join(dataDir, "messaging-policy.json");

/** The policy, read from its file on every call (it's small; a change takes effect at the next check). */
export class PolicyStore {
  private readonly path: string;

  constructor(dataDir: string) {
    this.path = policyPath(dataDir);
  }

  get(): MessagingPolicy {
    try {
      return normalizePolicy(JSON.parse(readFileSync(this.path, "utf8")));
    } catch {
      return { ...DEFAULT_POLICY };
    }
  }

  /** Applies a validated change and writes it (atomically); returns the new policy or the problems. */
  update(change: unknown): { ok: true; policy: MessagingPolicy } | { ok: false; problems: string[] } {
    const result = applyChange(this.get(), change);
    if (!result.ok) return result;
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, `${JSON.stringify(result.policy, null, 2)}\n`);
    renameSync(temp, this.path);
    return result;
  }
}
