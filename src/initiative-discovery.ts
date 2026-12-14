// A1 discovery core. Not registered with the relay. Only the engine may supply
// fresh admission facts and the recipient-scoped catalog. Never use a W1 snapshot
// as that catalog. The dispatch deadline and rate gates belong outside this core.
import { validIntegrationId } from "./agents/types.ts";
import { randomBytes } from "node:crypto";
import type { Grant, Grants } from "./messaging/grants.ts";
import { type AgentSessionPrincipal, meetsTrust, sessionKey } from "./messaging/principal.ts";
import { WORKSTREAM_NAME_LIMIT } from "./api-types.ts";
import { toolAllowed, type Integrations } from "./messaging/integration.ts";

export interface Recipient {
  session: string;
  integration: string;
  provider: string;
  incarnation: string;
}

interface Scope extends Recipient {
  mode: "off" | "suggest" | "auto-join" | "autonomous";
  schema: "initiative/1";
  policy: number;
  // Changes only for changes to what this recipient is authorized to see.
  publication: number;
  standing: string;
}

export interface DiscoveryAdmission extends Scope {
  participation: "off" | "ask" | "allow";
  current: AgentSessionPrincipal;
  // Engine evidence from fresh identity, anchor, listing, access, capability,
  // billing and both strict placements. Missing evidence denies the operation.
  eligible: boolean;
}

export interface Publication {
  recipient: Recipient;
  policy: number;
  publication: number;
  stream: string;
  approved: string;
  activeName: string | null;
}

interface Match {
  stream: string;
  name: string;
  reason: "exact" | "similar";
}

interface Discovery {
  scope: Scope;
  expires: number;
  label: string;
  key: string;
  matches: Map<string, Match>;
  automatic: boolean;
}

export function initiativeKey(value: unknown): string | null {
  if (typeof value !== "string" || value.length > WORKSTREAM_NAME_LIMIT || !value.isWellFormed() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) return null;
  const key = value.normalize("NFKC").trim().replace(/\s+/gu, " ").toUpperCase().toLowerCase().normalize("NFC");
  return key || null;
}

const opaque = () => randomBytes(32).toString("base64url");
const sameRecipient = (a: Recipient, b: Recipient) =>
  a.session === b.session && a.integration === b.integration && a.provider === b.provider && a.incarnation === b.incarnation;
const sameScope = (a: Scope, b: Scope) =>
  sameRecipient(a, b) && a.mode === b.mode && a.policy === b.policy && a.publication === b.publication && a.standing === b.standing;
const positive = (v: number) => Number.isSafeInteger(v) && v > 0;
const tokens = (key: string) => new Set(key.match(/[\p{L}\p{N}]+/gu));

function match(scope: Scope, key: string, rows: readonly Publication[]) {
  const wanted = tokens(key);
  const matches: Match[] = [];
  const members = new Map<string, number>();
  let inconsistent = false;
  for (const row of rows) {
    if (
      !sameRecipient(scope, row.recipient) ||
      row.policy !== scope.policy ||
      row.publication !== scope.publication ||
      row.activeName !== row.approved ||
      !row.stream
    )
      continue;
    const normalized = initiativeKey(row.approved);
    members.set(row.stream, (members.get(row.stream) ?? 0) + 1);
    if (!normalized || members.get(row.stream) !== 1) {
      inconsistent = true;
      continue;
    }
    if (normalized === key) matches.push({ stream: row.stream, name: row.approved, reason: "exact" });
    else if ([...tokens(normalized)].some((word) => wanted.has(word))) matches.push({ stream: row.stream, name: row.approved, reason: "similar" });
  }
  // Never break a tie by a private id, creation order or owner-defined order.
  // Identical displayed names cannot identify a unique owner choice. Withhold
  // every tied candidate, including ties across the five-candidate boundary.
  const counts = new Map<string, number>();
  for (const m of matches) counts.set(m.name, (counts.get(m.name) ?? 0) + 1);
  const visible = matches.filter((m) => counts.get(m.name) === 1 && members.get(m.stream) === 1);
  return {
    ambiguous: inconsistent || visible.length !== matches.length,
    items: visible.sort((a, b) => (a.reason !== b.reason ? (a.reason === "exact" ? -1 : 1) : a.name === b.name ? 0 : a.name < b.name ? -1 : 1)).slice(0, 5),
  };
}

type Code = "REFUSED_" | "RETRY___" | "UNAVAIL_" | "MATCHED_" | "AMBIG___" | "NO_MATCH";
function response(code: Code, discovery = opaque(), matches = new Map<string, Match>()) {
  const candidates = Array.from(matches, ([candidate, { name, reason }]) => ({ candidate, name, reason }));
  const json = JSON.stringify({ code, discovery, candidates });
  const bytes = Buffer.byteLength(json);
  if (bytes > 8192) return response("RETRY___");
  return json + " ".repeat(8192 - bytes);
}

export class InitiativeDiscovery {
  // Identity is the server's grant object, not a caller-provided id. A rebind
  // produces a different partition even when the session key is unchanged.
  private readonly live = new WeakMap<Grant, Map<string, Discovery>>();
  private readonly grants: Pick<Grants, "active">;
  private readonly registry: Pick<Integrations, "get">;
  discard(grant: Grant) {
    this.live.delete(grant);
  }
  private readonly clock: () => number;
  constructor(grants: Pick<Grants, "active">, registry: Pick<Integrations, "get">, clock: () => number = () => performance.now()) {
    this.grants = grants;
    this.registry = registry;
    this.clock = clock;
  }

  private scope(grant: Grant, admission: DiscoveryAdmission | null): Scope | null {
    if (!this.grants.active(grant)) {
      this.live.delete(grant);
      return null;
    }
    // Integrations is the capability registry. Billing.view groups by
    // billing.provider ?? id. Here require the explicit provider declaration
    // AND the verb on this integration. Never infer support from the id.
    const registered = this.registry.get(grant.integration);
    if (
      !registered ||
      registered.id !== grant.integration ||
      !toolAllowed(registered, "discover_initiative") ||
      !admission?.current ||
      admission.schema !== "initiative/1" ||
      !validIntegrationId(registered.billing?.provider) ||
      registered.billing?.provider !== admission.provider ||
      admission.eligible !== true ||
      !["suggest", "auto-join", "autonomous"].includes(admission.mode) ||
      !["ask", "allow"].includes(admission.participation) ||
      !meetsTrust(grant.principal.trust, "corroborated") ||
      !meetsTrust(admission.current.trust, "corroborated") ||
      grant.integration !== admission.integration ||
      grant.principal.agent !== admission.current.agent ||
      grant.principal.sessionId !== admission.current.sessionId ||
      sessionKey(grant.principal) !== admission.session ||
      !positive(admission.policy) ||
      !positive(admission.publication) ||
      ![admission.standing, admission.incarnation, admission.provider, admission.integration, grant.principal.sessionId, grant.principal.agent].every(
        (v) => typeof v === "string" && !!v.trim(),
      )
    )
      return null;
    const { session, integration, provider, incarnation, policy, publication, standing } = admission;
    return { session, integration, provider, incarnation, policy, publication, standing, mode: admission.mode, schema: admission.schema };
  }

  async discover(
    grant: Grant,
    admit: () => DiscoveryAdmission | null | Promise<DiscoveryAdmission | null>,
    args: unknown,
    catalog: (recipient: Recipient) => readonly Publication[] | null,
  ): Promise<string> {
    try {
      if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 1 || !Object.hasOwn(args, "label"))
        return response("REFUSED_");
      const label = (args as { label: unknown }).label;
      const key = initiativeKey(label);
      const scope = this.scope(grant, await admit());
      if (!scope || !key || typeof label !== "string") return response("REFUSED_");
      const rows = catalog({ ...scope });
      const result = rows ? match(scope, key, rows) : null;
      const fresh = this.scope(grant, await admit());
      if (!fresh || !sameScope(scope, fresh)) return response("REFUSED_");
      if (!result) return response("UNAVAIL_");
      const matches = new Map(result.items.map((m) => [opaque(), m]));
      const automatic = !result.ambiguous && matches.size === 1 && [...matches.values()][0].reason === "exact";
      const now = this.clock();
      const partition = this.live.get(grant) ?? new Map<string, Discovery>();
      let size = 1 + matches.size;
      for (const [id, old] of partition) {
        if (now >= old.expires || !sameScope(old.scope, scope)) partition.delete(id);
        else size += 1 + old.matches.size;
      }
      for (const [id, old] of partition) {
        if (size <= 60) break;
        partition.delete(id);
        size -= 1 + old.matches.size;
      }
      const discovery = opaque();
      partition.set(discovery, { scope, label: label.trim(), key, matches, automatic, expires: now + 300000 });
      this.live.set(grant, partition);
      return response(automatic ? "MATCHED_" : matches.size || result.ambiguous ? "AMBIG___" : "NO_MATCH", discovery, matches);
    } catch {
      return response("RETRY___");
    }
  }

  /** Server-only lookup for subsequent operations. Never authorizes a write.
   * Private transaction preconditions and current verb admission are still required. */
  resolve(grant: Grant, admission: DiscoveryAdmission | null, discovery: string, candidate?: string) {
    const scope = this.scope(grant, admission);
    if (!scope) return null;
    const entry = this.live.get(grant)?.get(discovery);
    if (!entry || this.clock() >= entry.expires || !sameScope(scope, entry.scope)) return null;
    const target = candidate === undefined ? undefined : entry.matches.get(candidate);
    if (candidate !== undefined && !target) return null;
    return { key: entry.key, label: entry.label, target: target ? { ...target } : null, uniqueExact: !!target && entry.automatic };
  }
}
