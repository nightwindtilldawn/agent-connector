// The Provider Capability Registry's field table (docs/provider-capability-registry.md §4 and §6): every field the
// registry stores is declared here once, with its class, the scope it needs and which kinds of source may speak to
// it. Sources and adapters never decide authority; a provider's own names appear in data, never in this file.

export const SCHEMA = "capability-registry/1";

export const SCOPE_KEYS = ["account", "organization", "connection", "plan", "route", "harness", "harnessVersion"] as const;
export type ScopeKey = (typeof SCOPE_KEYS)[number];
/** Who and where a fact holds for. Matched exactly: there is no wildcard. */
export type Scope = Partial<Record<ScopeKey, string>>;

export const SOURCE_KINDS = ["reader", "provider-api", "documentation", "qualification", "catalogue", "seed", "owner"] as const;
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** The five independent verification dimensions. Authorization is not one of them. */
export const DIMENSIONS = ["availability", "planEligibility", "entitlement", "compatibility", "qualification"] as const;
export type Dimension = (typeof DIMENSIONS)[number];
export type DimensionState = "confirmed" | "denied" | "unknown" | "stale" | "disputed";
export const isDimension = (field: string): field is Dimension => (DIMENSIONS as readonly string[]).includes(field);

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** Past this age a harness's recorded tool startup no longer counts: no newer confirmation was recorded. */
export const TOOL_STARTUP_MAX_AGE_MS = 10 * 60_000;

export interface FieldDef {
  /** Reference: public description, kept in snapshots. Operational: true for one account or installation now. */
  class: "reference" | "operational";
  /** "claim": a yes or no answer to a verification dimension. */
  value: "string" | "number" | "strings" | "claim";
  /** Scope keys an observation must carry, and others it may. */
  requires: readonly ScopeKey[];
  allows?: readonly ScopeKey[];
  /** Source kinds whose word decides the field. */
  authoritative: readonly SourceKind[];
  /** The authoritative list is in order of precedence: an earlier kind outranks a later one that disagrees. */
  ranked?: true;
  /** Source kinds that count only while no authoritative source has spoken. */
  supplement?: readonly SourceKind[];
  /** Past this age a reference value is marked stale and an operational one is unusable. Null: no limit. */
  maxAgeMs: number | null;
}

const ACCOUNT: Pick<FieldDef, "class" | "requires" | "allows" | "authoritative" | "maxAgeMs"> = {
  class: "operational",
  requires: ["account"],
  allows: ["organization", "connection"],
  authoritative: ["reader", "provider-api"],
  maxAgeMs: DAY,
};
const PUBLIC: Pick<FieldDef, "class" | "requires" | "authoritative" | "supplement"> = {
  class: "reference",
  requires: [],
  authoritative: ["provider-api", "documentation"],
  supplement: ["catalogue", "seed"],
};

export const FIELDS: Readonly<Record<string, FieldDef>> = {
  // Verification dimensions (§4.3).
  availability: { ...PUBLIC, value: "claim", maxAgeMs: 30 * DAY },
  planEligibility: { class: "reference", value: "claim", requires: ["plan"], authoritative: ["documentation"], maxAgeMs: 30 * DAY },
  entitlement: { ...ACCOUNT, value: "claim" },
  compatibility: {
    class: "reference",
    value: "claim",
    requires: ["harness", "harnessVersion"],
    authoritative: ["qualification", "documentation"],
    ranked: true,
    maxAgeMs: null,
  },
  qualification: { class: "operational", value: "claim", requires: ["harness", "harnessVersion"], authoritative: ["qualification"], maxAgeMs: null },
  installation: { class: "operational", value: "string", requires: ["harness"], authoritative: ["reader"], maxAgeMs: null },
  // How far the MCP startup of any client of a harness got lately, as its relays reported it to this engine
  // (docs/mcp-readiness.md). A summary for one harness on this computer: it names no session, it is neither an
  // installation fact nor a verification dimension, and nothing that decides access reads it. It goes stale by
  // itself when no relay reports any more.
  toolStartup: { class: "operational", value: "string", requires: ["harness"], authoritative: ["reader"], maxAgeMs: TOOL_STARTUP_MAX_AGE_MS },

  // What one account holds now.
  plan: { ...ACCOUNT, value: "string" },
  signal: { ...ACCOUNT, value: "string" },

  // Public description.
  name: { ...PUBLIC, value: "string", maxAgeMs: null },
  status: { class: "reference", value: "string", requires: [], authoritative: ["documentation"], supplement: ["catalogue"], maxAgeMs: 30 * DAY },
  "price.input": { class: "reference", value: "number", requires: [], authoritative: ["documentation"], supplement: ["catalogue"], maxAgeMs: 7 * DAY },
  "price.output": { class: "reference", value: "number", requires: [], authoritative: ["documentation"], supplement: ["catalogue"], maxAgeMs: 7 * DAY },
  "limit.context": { ...PUBLIC, ranked: true, value: "number", maxAgeMs: 30 * DAY },
  "limit.output": { ...PUBLIC, ranked: true, value: "number", maxAgeMs: 30 * DAY },
  efforts: { ...PUBLIC, ranked: true, value: "strings", maxAgeMs: 30 * DAY },
};

export class RegistryError extends Error {}

/** A scope in one canonical spelling: its keys in SCOPE_KEYS order, nothing empty. */
export function canonicalScope(scope: Scope): string {
  const out: Record<string, string> = {};
  for (const key of SCOPE_KEYS) if (scope[key] !== undefined) out[key] = scope[key];
  return JSON.stringify(out);
}

/** Refuses a scope the field does not declare: a missing required key, an undeclared key, or an empty value. */
export function checkScope(field: string, def: FieldDef, scope: Scope) {
  for (const [key, value] of Object.entries(scope)) {
    if (!(SCOPE_KEYS as readonly string[]).includes(key)) throw new RegistryError(`Unknown scope key "${key}".`);
    if (typeof value !== "string" || !value) throw new RegistryError(`Scope key "${key}" needs a value.`);
    if (!def.requires.includes(key as ScopeKey) && !def.allows?.includes(key as ScopeKey))
      throw new RegistryError(`"${field}" does not take the scope key "${key}".`);
  }
  for (const key of def.requires) if (scope[key] === undefined) throw new RegistryError(`"${field}" needs the scope key "${key}".`);
}

export function checkValue(field: string, def: FieldDef, value: unknown) {
  const ok =
    def.value === "claim"
      ? typeof value === "boolean"
      : def.value === "number"
        ? typeof value === "number" && Number.isFinite(value)
        : def.value === "string"
          ? typeof value === "string" && value.length > 0
          : Array.isArray(value) && value.every((v) => typeof v === "string" && v.length > 0);
  if (!ok) throw new RegistryError(`"${field}" does not take that value.`);
}

export function fieldDef(field: string, fields: Readonly<Record<string, FieldDef>> = FIELDS): FieldDef {
  const def = Object.hasOwn(fields, field) ? fields[field] : undefined;
  if (!def) throw new RegistryError(`"${field}" is not a registry field.`);
  return def;
}
