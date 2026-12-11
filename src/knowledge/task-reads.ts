import { createHmac, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db.ts";
import { AuditLog } from "../messaging/audit.ts";
import { contextSelector, DEFAULT_CONTEXT_SELECTOR, spansWithin } from "./context-selectors.ts";
import { EnrollmentError, KnowledgeEnrollment } from "./enrollment.ts";
import { projectEvidence } from "./pinned-source.ts";
import { createReadMeter, DEFAULT_READ_LIMITS, type ReadLimits, TASK_LIFETIME_MS } from "./read-budget.ts";
import { type ContextDelivery, contextText } from "../tool-text.ts";

type Operation = "search" | "read" | "propose" | "context" | "reference";
const operationNames: readonly Operation[] = ["search", "read", "propose", "context", "reference"];
export interface ReadObservation {
  unit: string;
  audience: string;
  profile: string;
  /** The call's position among the unit's distinct tool calls, where the authenticated tool boundary observed it. */
  position?: number;
}
export interface ReadUnitGrant extends ReadObservation {
  epoch: string;
  enrollment: string;
  collection: string;
  launchedAt: number;
  expiresAt: number;
  operations: readonly Operation[];
  /**
   * Post-admission delivery (docs/post-admission-delivery.md): the selection query the owner fixed at launch and the
   * packet's byte budget. Present exactly when `operations` includes "context". The agent never chooses either.
   * `delivery` (default "tool") says how the packet reaches the model, so the budget covers exactly that text.
   */
  context?: { query: string; budget: number; delivery?: ContextDelivery; selector?: string };
}

/**
 * One entry of a context packet: its citation reference, the exact handles `memory_get_source` accepts, and the quote
 * cut to fit. `status` states only what the engine substantiates: a visible revision has no successor.
 */
export interface ContextEntry {
  ref: string;
  source: string;
  revision: string;
  digest: string;
  observedAt: number;
  status: "current";
  provenance: "owner-submission";
  quote: string;
  truncated: boolean;
  /** When cut: the quote's code-point offsets in the revision (end exclusive). */
  start?: number;
  end?: number;
}
/** The content-free identity of a released entry, committed with the packet's slot. */
export interface ReleasedEntry {
  ref: string;
  source: string;
  revision: string;
  digest: string;
}
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
/** A unit id, losslessly, as 26 lower-case base-32 characters: unique across every engine, unlike a short tag. */
export function encodeUnit(unit: string): string {
  const bytes = Buffer.from(unit.replaceAll("-", ""), "hex");
  let bits = 0,
    value = 0,
    out = "";
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return out + BASE32[(value << (5 - bits)) & 31];
}
function decodeUnit(encoded: string): string | null {
  if (!/^[a-z2-7]{26}$/.test(encoded)) return null;
  let bits = 0,
    value = 0;
  const bytes: number[] = [];
  for (const c of encoded) {
    value = ((value << 5) | BASE32.indexOf(c)) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const hex = Buffer.from(bytes.slice(0, 16)).toString("hex");
  const unit = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  // Only the canonical encoding round-trips, so one unit has exactly one spelling.
  return uuid(unit) && encodeUnit(unit) === encoded ? unit : null;
}
/** `ctx-<unit>.<n>`: the n-th entry (one-based) of that unit's packet. */
export const contextRef = (unit: string, position: number) => `ctx-${encodeUnit(unit)}.${position}`;
const REF_PATTERN = /^ctx-([a-z2-7]{26})\.([1-9][0-9]?)$/;
function parseRef(ref: unknown): { unit: string; position: number } | null {
  const m = typeof ref === "string" ? REF_PATTERN.exec(ref) : null;
  const unit = m && decodeUnit(m[1]);
  return m && unit ? { unit, position: Number(m[2]) } : null;
}
/** A citation in an answer: `[ctx-<unit>.<n>]`, optionally with an exact quote. */
const CITATION = /\[(ctx-[a-z2-7]{26}\.[1-9][0-9]?)(?:\s+"([^"]*)")?\]/g;
export const CONTEXT_LIMITS = Object.freeze({ query: 2000, minBudget: 256, maxBudget: 4096, entries: 10, terms: 20, scan: 2000, minQuote: 80 });
const STOP_WORDS = new Set(
  "the and for are but not you all any can had her was one our out has his how its may new now see two who did get him let say she too use with that this from they will what when your have been into than then them were which their there these those about after before should could would".split(
    " ",
  ),
);
/** The selection terms of a query: lower-cased words of three or more letters or digits, without common words. */
/** The UTF-8 bytes one code point takes inside a JSON string, as JSON.stringify escapes it. */
export function jsonBytes(point: string): number {
  const c = point.codePointAt(0)!;
  if (c === 0x22 || c === 0x5c) return 2;
  if (c < 0x20) return c === 0x08 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d ? 2 : 6;
  if (c < 0x80) return 1;
  if (c < 0x800) return 2;
  if (c >= 0xd800 && c <= 0xdfff) return 6;
  return c < 0x10000 ? 3 : 4;
}
export function contextTerms(query: string): string[] {
  const words = query.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  return [...new Set(words.filter((w) => !STOP_WORDS.has(w)))].slice(0, CONTEXT_LIMITS.terms);
}
export interface CollectionSettings {
  name: string;
  audience: string;
  includeNew: boolean;
}
export interface ProposalLimits {
  /** Accepted proposal requests for one unit, including duplicates of an existing candidate. */
  unit: number;
  /** New candidates for one registered project within one task lifetime. */
  project: number;
}
/** Synthetic qualification defaults. A real-data rollout needs the owner's explicit approval of its limits. */
export const DEFAULT_PROPOSAL_LIMITS: ProposalLimits = Object.freeze({ unit: 10, project: 50 });
/** The engine-assigned envelope returned to the proposing unit. */
export interface CandidateReceipt {
  authorizedEnrollment: string;
  candidate: { id: string; kind: "observation"; status: "candidate" | "dismissed"; verification: "unverified" };
}
export { DEFAULT_READ_LIMITS, TASK_LIFETIME_MS };
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const unavailable = () => new EnrollmentError("Task read access is unavailable. Refresh the workbench.");
const maxSelection = 50;
const maxSpan = 256;

interface Observation {
  revision: string;
  digest: string;
  start: number;
  end: number;
}
// Typed references only. No free text, path, destination, collection or audience comes from the caller.
function observation(input: unknown): Observation | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const f = input as Record<string, unknown>;
  if (Object.keys(f).sort().join(",") !== "digest,end,revision,start") return null;
  const { revision, digest: hash, start, end } = f;
  if (!uuid(revision) || !digest(hash) || !Number.isSafeInteger(start) || !Number.isSafeInteger(end)) return null;
  const [s, e] = [start as number, end as number];
  return s >= 0 && e > s && e - s <= maxSpan ? { revision, digest: hash, start: s, end: e } : null;
}

/** One instance for each engine boot. Only the owner control plane can call the setup methods. */
export class ClaudeTaskReads {
  private readonly db: Db;
  private readonly clock: () => number;
  private readonly engine = randomUUID();
  private readonly units = new Map<string, ReadUnitGrant>();
  private readonly enrollments: KnowledgeEnrollment;
  private readonly audit: AuditLog;
  private readonly meter: ReturnType<typeof createReadMeter>;
  private readonly projectKey: (root: string) => string;
  private readonly proposalLimits: ProposalLimits;

  constructor(db: Db, limits: ReadLimits = DEFAULT_READ_LIMITS, clock = Date.now, proposalLimits: ProposalLimits = DEFAULT_PROPOSAL_LIMITS) {
    this.db = db;
    this.clock = clock;
    if (![proposalLimits.unit, proposalLimits.project].every((n) => Number.isSafeInteger(n) && n >= 0)) throw unavailable();
    this.proposalLimits = { ...proposalLimits };
    this.enrollments = new KnowledgeEnrollment(db);
    this.audit = new AuditLog(db);
    const key = db.prepare("SELECT accounting_key AS key FROM knowledge_read_settings WHERE singleton=1").get()?.key;
    if (!(key instanceof Uint8Array) || key.length !== 32) throw unavailable();
    this.meter = createReadMeter(db, "knowledge_read_debits", key, limits, clock, TASK_LIFETIME_MS);
    // The same opaque project identity as read accounting, so re-enrolling a project restores no capacity.
    this.projectKey = (root) =>
      createHmac("sha256", key)
        .update(JSON.stringify(["project", root]))
        .digest("hex");
    this.transaction(() => {
      db.prepare("UPDATE knowledge_read_settings SET engine=? WHERE singleton=1").run(this.engine);
      db.exec("UPDATE knowledge_read_units SET revoked=1 WHERE revoked=0");
      // A transport receipt can't survive a restart: a release still pending reads as unknown. (A ledger from before
      // migration 16 has no delivery records.)
      for (const t of ["knowledge_context_attempts", "knowledge_context_slots"])
        if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t))
          db.exec(`UPDATE ${t} SET transport='unknown' WHERE transport='pending'`);
    });
  }

  private transaction<T>(work: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
  }

  private trust() {
    const row = this.db.prepare("SELECT profile,epoch FROM knowledge_read_settings WHERE singleton=1 AND engine=?").get(this.engine);
    if (!row) throw unavailable();
    return row as { profile: string | null; epoch: string | null };
  }
  private collection(enrollment: string) {
    return this.db.prepare("SELECT id,name,audience,include_new FROM knowledge_read_collections WHERE enrollment=?").get(enrollment) as
      | { id: string; name: string; audience: string; include_new: number }
      | undefined;
  }
  private ownerAudit(action: string, id: string | null) {
    this.audit.record({ kind: "user" }, "knowledge-" + action, id, "recorded", null, this.clock());
  }
  view(enrollment?: string, items?: readonly string[]) {
    const trust = this.trust();
    const c = enrollment && this.enrollments.permits(enrollment) ? this.collection(enrollment) : undefined;
    if (items && (!Array.isArray(items) || items.length > maxSelection || !items.every(uuid))) throw unavailable();
    const classified = !c
      ? []
      : items
        ? items.filter((item) => !!this.db.prepare("SELECT 1 FROM knowledge_read_items WHERE enrollment=? AND item=?").get(enrollment!, item))
        : this.db
            .prepare("SELECT item FROM knowledge_read_items WHERE enrollment=? ORDER BY rowid DESC LIMIT ?")
            .all(enrollment!, maxSelection)
            .map((row) => String(row.item));
    const units = [];
    for (const [unit, g] of this.units) {
      if (this.valid(g)) units.push({ unit, enrollment: g.enrollment, collection: g.collection, audience: g.audience, expiresAt: g.expiresAt });
    }
    return { ...trust, collection: c ? { id: c.id, name: c.name, audience: c.audience, includeNew: !!c.include_new, classified } : null, units };
  }

  setTrust(profile: string | null, expectedEpoch: string | null) {
    if (profile !== null && !digest(profile)) throw unavailable();
    this.transaction(() => {
      const trust = this.trust();
      if (trust.epoch !== expectedEpoch) throw unavailable();
      if (trust.profile === profile) return;
      this.db.prepare("UPDATE knowledge_read_settings SET profile=?,epoch=? WHERE singleton=1").run(profile, randomUUID());
      this.db.exec("UPDATE knowledge_read_units SET revoked=1 WHERE revoked=0");
      this.ownerAudit(profile === null ? "trust-withdraw" : "trust", null);
    });
    return this.view();
  }
  configure(enrollment: string, options: CollectionSettings, expectedCollection: string | null) {
    if (
      !uuid(enrollment) ||
      !options ||
      typeof options.name !== "string" ||
      !options.name.trim() ||
      options.name.length > 80 ||
      /\p{Cc}/u.test(options.name) ||
      !uuid(options.audience) ||
      typeof options.includeNew !== "boolean"
    )
      throw unavailable();
    this.transaction(() => {
      this.trust();
      const old = this.collection(enrollment);
      if (!this.enrollments.permits(enrollment) || (old?.id ?? null) !== expectedCollection) throw unavailable();
      const name = options.name.trim();
      if (old?.name === name && old.audience === options.audience && !!old.include_new === options.includeNew) return;
      // A changed audience requires a new explicit selection as well as fresh unit grants.
      if (old && old.audience !== options.audience) this.db.prepare("DELETE FROM knowledge_read_items WHERE enrollment=?").run(enrollment);
      const id = randomUUID();
      this.db
        .prepare(`INSERT INTO knowledge_read_collections(enrollment,id,name,audience,include_new) VALUES(?,?,?,?,?)
        ON CONFLICT(enrollment) DO UPDATE SET id=excluded.id,name=excluded.name,audience=excluded.audience,include_new=excluded.include_new`)
        .run(enrollment, id, name, options.audience, Number(options.includeNew));
      this.ownerAudit("collection", id);
    });
    return this.view(enrollment);
  }
  classify(enrollment: string, collection: string, items: readonly string[], share: boolean) {
    if (
      !uuid(enrollment) ||
      !uuid(collection) ||
      !Array.isArray(items) ||
      !items.length ||
      items.length > maxSelection ||
      !items.every(uuid) ||
      typeof share !== "boolean"
    )
      throw unavailable();
    this.transaction(() => {
      this.trust();
      if (!this.enrollments.permits(enrollment) || this.collection(enrollment)?.id !== collection) throw unavailable();
      let changed = false;
      for (const item of new Set(items)) {
        if (!this.db.prepare("SELECT 1 FROM knowledge_revisions WHERE enrollment=? AND item=? AND body IS NOT NULL").get(enrollment, item)) throw unavailable();
        const result = share
          ? this.db.prepare("INSERT OR IGNORE INTO knowledge_read_items(enrollment,item) VALUES(?,?)").run(enrollment, item)
          : this.db.prepare("DELETE FROM knowledge_read_items WHERE enrollment=? AND item=?").run(enrollment, item);
        if (result.changes) changed = true;
      }
      if (changed) {
        this.db.prepare("UPDATE knowledge_read_collections SET id=? WHERE enrollment=?").run(randomUUID(), enrollment);
        this.ownerAudit(share ? "classify" : "unclassify", enrollment);
      }
    });
    return this.view(enrollment, items);
  }

  grant(input: ReadUnitGrant) {
    const now = this.clock();
    if (
      !input ||
      ![input.unit, input.enrollment, input.collection, input.audience, input.epoch].every(uuid) ||
      !digest(input.profile) ||
      !Number.isSafeInteger(input.launchedAt) ||
      input.launchedAt <= 0 ||
      input.launchedAt > now ||
      !Number.isSafeInteger(input.expiresAt) ||
      // An empty list is a frozen-pilot case-only unit: granted for its task, with no memory operation.
      !Array.isArray(input.operations) ||
      input.operations.length > operationNames.length ||
      !input.operations.every((op) => operationNames.includes(op)) ||
      input.operations.includes("context") !== (input.context !== undefined) ||
      // Reads by reference follow the unit's own packet, so they exist only with one.
      (input.operations.includes("reference") && !input.operations.includes("context")) ||
      (input.context !== undefined &&
        (typeof input.context.query !== "string" ||
          !input.context.query.trim() ||
          input.context.query.length > CONTEXT_LIMITS.query ||
          contextTerms(input.context.query).length === 0 ||
          !Number.isSafeInteger(input.context.budget) ||
          input.context.budget < CONTEXT_LIMITS.minBudget ||
          input.context.budget > CONTEXT_LIMITS.maxBudget ||
          (input.context.delivery !== undefined && input.context.delivery !== "tool" && input.context.delivery !== "push") ||
          // A registered selector, by id; an unknown one refuses the grant.
          (input.context.selector !== undefined && (typeof input.context.selector !== "string" || !contextSelector(input.context.selector))) ||
          // The budget must hold at least the empty packet as that delivery sends it.
          Buffer.byteLength(contextText({ authorizedEnrollment: input.enrollment, entries: [] }, input.context.delivery ?? "tool"), "utf8") >
            input.context.budget))
    )
      throw unavailable();
    const grant = {
      ...input,
      ...(input.context && {
        context: Object.freeze({
          query: input.context.query,
          budget: input.context.budget,
          delivery: input.context.delivery ?? "tool",
          selector: input.context.selector ?? DEFAULT_CONTEXT_SELECTOR,
        }),
      }),
      operations: [...new Set(input.operations)],
      expiresAt: Math.min(input.expiresAt, input.launchedAt + TASK_LIFETIME_MS),
    };
    this.transaction(() => {
      const trust = this.trust();
      const c = this.collection(grant.enrollment);
      if (
        trust.profile !== grant.profile ||
        trust.epoch !== grant.epoch ||
        this.clock() >= grant.expiresAt ||
        !this.enrollments.permits(grant.enrollment) ||
        !c ||
        c.id !== grant.collection ||
        c.audience !== grant.audience ||
        !this.db.prepare("INSERT OR IGNORE INTO knowledge_read_units(unit,revoked) VALUES(?,0)").run(grant.unit).changes
      )
        throw unavailable();
      if (grant.context) this.db.prepare("INSERT INTO knowledge_context_offers(unit,at) VALUES(?,?)").run(grant.unit, now);
      this.ownerAudit("grant", grant.unit);
    });
    this.units.set(grant.unit, grant);
    return { unit: grant.unit, expiresAt: grant.expiresAt };
  }
  revoke(unit: string) {
    if (!uuid(unit)) throw unavailable();
    this.transaction(() => {
      this.trust();
      const changed = this.db
        .prepare("INSERT INTO knowledge_read_units(unit,revoked) VALUES(?,1) ON CONFLICT(unit) DO UPDATE SET revoked=1 WHERE revoked=0")
        .run(unit);
      if (changed.changes) this.ownerAudit("revoke", unit);
    });
    this.units.delete(unit);
  }
  /** Whether the unit's grant is live and unrevoked now: for an adapter about to send what the store released. */
  unitLive(unit: string): boolean {
    const g = this.units.get(unit);
    return !!g && this.valid(g);
  }
  private valid(g: ReadUnitGrant) {
    if (this.clock() >= g.expiresAt) {
      this.units.delete(g.unit);
      return false;
    }
    const trust = this.db.prepare("SELECT 1 FROM knowledge_read_settings WHERE engine=? AND profile=? AND epoch=?").get(this.engine, g.profile, g.epoch);
    return (
      !!trust &&
      !!this.db.prepare("SELECT 1 FROM knowledge_read_units WHERE unit=? AND revoked=0").get(g.unit) &&
      this.collection(g.enrollment)?.id === g.collection &&
      this.enrollments.permits(g.enrollment)
    );
  }

  private disclose<T extends object | null>(
    caller: ReadObservation | null,
    operation: "search" | "read" | "context" | "reference",
    request: string,
    args: string[],
    select: (g: ReadUnitGrant) => T,
    current: () => boolean,
    /** Context only: its call position and initiator, and where to record a refusal with the grant's state at that decision. */
    context?: { position: number | null; initiator: "agent" | "adapter"; refused: (grantLive: boolean) => void },
  ): T | null {
    const g = caller && this.units.get(caller.unit);
    // The binding is checked first, then the grant is sampled: a refusal records the grant's state at the decision.
    const bound =
      !!g && caller.profile === g.profile && caller.audience === g.audience && g.operations.includes(operation) && uuid(request) && current() === true;
    const live = !!g && this.valid(g);
    if (!bound || !live) {
      this.deny(operation, caller);
      context?.refused(live);
      return null;
    }
    const project = this.db.prepare("SELECT root FROM knowledge_enrollments WHERE id=? AND withdrawn_at IS NULL").get(g.enrollment)?.root;
    if (typeof project !== "string") {
      this.deny(operation, caller);
      context?.refused(this.valid(g));
      return null;
    }
    const result = select(g);
    // A reference that names nothing available now is refused outright, and audited as such: no debit, no admission.
    if (result === null && operation === "reference") {
      this.deny(operation, caller);
      return null;
    }
    const permitted = this.meter.admit(
      { ...g, project },
      operation,
      request,
      args,
      result,
      () => current() === true && isDeepStrictEqual(result, select(g)) && this.valid(g),
      context && { ...context, text: contextText(result, g.context?.delivery ?? "tool"), grantLive: () => this.valid(g) },
    );
    return permitted ? result : null;
  }
  deny(operation: Operation, caller: ReadObservation | null) {
    this.audit.record(
      { kind: "system", component: operation === "propose" ? "knowledge-propose" : "knowledge-read" },
      operation,
      caller && uuid(caller.unit) ? caller.unit : null,
      "unavailable",
      null,
      this.clock(),
    );
    return null;
  }
  // The schema permits one collection per enrollment. Changing its audience clears that enrollment's classified items.
  private readonly visible = `FROM knowledge_revisions r JOIN knowledge_read_items i ON i.enrollment=r.enrollment AND i.item=r.item
    WHERE r.enrollment=? AND r.body IS NOT NULL AND r.digest IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM knowledge_revisions n WHERE n.enrollment=r.enrollment AND n.predecessor=r.id)`;
  search(caller: ReadObservation | null, query: string, requestId: string, current = () => false) {
    if (typeof query !== "string" || !query.trim() || query.length > 200 || query.includes("\0")) {
      this.deny("search", caller);
      return null;
    }
    const term = query.trim();
    return this.disclose(
      caller,
      "search",
      requestId,
      [term],
      (g) => ({
        authorizedEnrollment: g.enrollment,
        matches: this.db
          .prepare(`SELECT r.id AS revision,r.digest ${this.visible}
      AND instr(lower(r.body),lower(?))>0 ORDER BY r.rowid DESC LIMIT 10`)
          .all(g.enrollment, term)
          .map((row) => ({ revision: String(row.revision), digest: String(row.digest) })),
      }),
      current,
    );
  }
  /**
   * The unit's one context packet (docs/post-admission-delivery.md), selected from the query fixed in its grant and
   * released through the same checks as every read. Assembly happens here; inside the meter's transaction the packet
   * is recomputed and must be identical, or nothing is released or debited. The meter's slot admits one packet per
   * unit: the same request may replay it, and any other request is refused.
   */
  context(caller: ReadObservation | null, requestId: string, current = () => false, initiator: "agent" | "adapter" = "agent") {
    const g = caller && this.units.get(caller.unit);
    const position = Number.isSafeInteger(caller?.position) && caller!.position! >= 0 ? caller!.position! : null;
    // Every attempt is kept, so a refusal followed by a release (or the reverse) under one key reads as it happened.
    // A release is recorded with its slot and debit, and a refusal the meter decides in the same transaction, each with
    // the grant's state at that decision.
    let recorded = false;
    const refused = (grantLive: boolean) => {
      recorded = true;
      this.contextAttemptRecord(caller, requestId, position, "refused", initiator, grantLive);
    };
    // A tool delivery is released only to the agent's call, a push only to its adapter: the debit measures the text
    // that delivery sends.
    const result =
      g?.context && (g.context.delivery === "push") === (initiator === "adapter")
        ? this.disclose(
            caller,
            "context",
            requestId,
            [g.context.query, String(g.context.budget), g.context.delivery ?? "tool", g.context.selector ?? DEFAULT_CONTEXT_SELECTOR],
            (grant) => this.selectContext(grant),
            current,
            { position, initiator, refused },
          )
        : (this.deny("context", caller), null);
    if (result === null && !recorded) refused(!!g && this.valid(g));
    return result;
  }

  /** How a unit's packet reaches the model, as fixed in its grant; null without a context grant. */
  contextDelivery(unit: string): ContextDelivery | null {
    return this.units.get(unit)?.context?.delivery ?? null;
  }

  /** A context call the tool boundary rejected for its arguments (the tool takes none): counted, never released. */
  contextRejected(caller: ReadObservation | null, requestId: string) {
    const position = Number.isSafeInteger(caller?.position) && caller!.position! >= 0 ? caller!.position! : null;
    const g = caller && this.units.get(caller.unit);
    this.contextAttemptRecord(caller, requestId, position, "rejected-arguments", "agent", !!g && this.valid(g));
    this.deny("context", caller);
  }

  /**
   * A refused or rejected attempt, with what the delivery classification needs from records alone: who initiated it,
   * and whether the unit's grant was live and unrevoked when it was refused.
   */
  private contextAttemptRecord(
    caller: ReadObservation | null,
    requestId: string,
    position: number | null,
    outcome: "refused" | "rejected-arguments",
    initiator: "agent" | "adapter",
    grantLive: boolean,
  ) {
    if (!caller || !uuid(caller.unit) || !uuid(requestId)) return;
    const live = grantLive ? 1 : 0;
    this.db
      .prepare(`INSERT INTO knowledge_context_attempts(unit,request,attempt,at,position,outcome,initiator,grant_live)
        VALUES(?,?,(SELECT coalesce(max(attempt),0)+1 FROM knowledge_context_attempts WHERE unit=? AND request=?),?,?,?,?,?)`)
      .run(caller.unit, requestId, caller.unit, requestId, this.clock(), position, outcome, initiator, live);
  }

  /** The newest attempt under a key: read synchronously after a release, it is that release's own attempt. */
  contextAttempt(unit: string, requestId: string): number | null {
    const row = this.db.prepare("SELECT max(attempt) AS attempt FROM knowledge_context_attempts WHERE unit=? AND request=?").get(unit, requestId);
    return row && Number.isSafeInteger(row.attempt) ? Number(row.attempt) : null;
  }

  /**
   * After the response carrying a released packet was written (or its connection closed first). Only a response the
   * transport took records the delivered entries; otherwise delivery stays unknown. A debit alone proves nothing.
   */
  contextTransport(unit: string, requestId: string, attempt: number | null, outcome: "handed" | "unknown", entries: readonly string[]) {
    // The attempt's own stage is final once set; the slot summarizes the packet across its attempts. Both commit
    // together, so an interruption can't leave the attempt and its slot disagreeing.
    this.transaction(() => {
      if (attempt !== null)
        this.db
          .prepare("UPDATE knowledge_context_attempts SET transport=? WHERE unit=? AND request=? AND attempt=? AND transport='pending'")
          .run(outcome, unit, requestId, attempt);
      this.db
        .prepare(
          // A receipt is final. A same-key retry the transport took after a lost response replaces "unknown".
          `UPDATE knowledge_context_slots SET transport=?, entries=? WHERE unit=? AND request=? AND transport IN (${outcome === "handed" ? "'pending','unknown'" : "'pending'"})`,
        )
        .run(outcome, outcome === "handed" ? JSON.stringify(entries) : null, unit, requestId);
    });
  }

  /**
   * Content-free delivery records for one unit: whether the tool was offered, its slot, and every attempt in order.
   * Offered with no attempts means the agent never called it; not offered means the unit had no context grant.
   */
  contextRecords(unit: string) {
    const offered = !!this.db.prepare("SELECT 1 FROM knowledge_context_offers WHERE unit=?").get(unit);
    const slot = this.db.prepare("SELECT request,at,position,items,bytes,transport,entries,released FROM knowledge_context_slots WHERE unit=?").get(unit) as
      | {
          request: string;
          at: number;
          position: number | null;
          items: number;
          bytes: number;
          transport: string;
          entries: string | null;
          released: string | null;
        }
      | undefined;
    const attempts = (
      this.db
        .prepare("SELECT request,attempt,at,position,outcome,transport,initiator,grant_live FROM knowledge_context_attempts WHERE unit=? ORDER BY rowid")
        .all(unit) as Array<{
        request: string;
        attempt: number;
        at: number;
        position: number | null;
        outcome: string;
        transport: string | null;
        initiator: string | null;
        grant_live: number | null;
      }>
    ).map(({ grant_live, ...a }) => ({ ...a, grantLive: grant_live === null ? null : grant_live === 1 }));
    return {
      offered,
      slot: slot && {
        ...slot,
        entries: slot.entries === null ? null : (JSON.parse(slot.entries) as string[]),
        released: slot.released === null ? null : (JSON.parse(slot.released) as ReleasedEntry[]),
      },
      attempts,
    };
  }

  /**
   * Deterministic selection: the grant's selector ranks the newest visible revisions, and this one packer fills the
   * budget with the exact text the model receives. A quote that doesn't fit whole is cut to the selector's window, if
   * enough of it fits, and marked truncated, with its code-point offsets.
   */
  private selectContext(g: ReadUnitGrant): { authorizedEnrollment: string; entries: ContextEntry[] } {
    const { query, budget, delivery = "tool", selector = DEFAULT_CONTEXT_SELECTOR } = g.context!;
    const terms = contextTerms(query);
    const rows = this.db
      .prepare(`SELECT r.item AS source,r.id AS revision,r.digest,r.body,r.observed_at AS observedAt ${this.visible} ORDER BY r.rowid DESC LIMIT ?`)
      .all(g.enrollment, CONTEXT_LIMITS.scan) as Array<{ source: string; revision: string; digest: string; body: string; observedAt: number }>;
    const visible = rows.map((row) => ({
      source: String(row.source),
      revision: String(row.revision),
      digest: String(row.digest),
      body: String(row.body),
      observedAt: Number(row.observedAt),
    }));
    const ranked = contextSelector(selector)!.rank(visible, terms);
    const packet = { authorizedEnrollment: g.enrollment, entries: [] as ContextEntry[] };
    // The exact text the model receives: the relay's tool text, or the pushed frame and packet.
    const size = () => Buffer.byteLength(contextText(packet, delivery), "utf8");
    for (const { revision: row, hits } of ranked) {
      if (packet.entries.length >= CONTEXT_LIMITS.entries) break;
      const entry: ContextEntry = {
        ref: contextRef(g.unit, packet.entries.length + 1),
        source: String(row.source),
        revision: String(row.revision),
        digest: String(row.digest),
        observedAt: Number(row.observedAt),
        status: "current",
        provenance: "owner-submission",
        quote: row.body,
        truncated: false,
      };
      packet.entries.push(entry);
      if (size() <= budget) continue;
      const cut = this.cutQuote(entry, [...row.body], hits, size, budget);
      if (cut) break;
      // Too little of this quote fits: skip it and try the next, possibly shorter, candidate.
      packet.entries.pop();
    }
    return packet;
  }

  /**
   * Cuts a quote that doesn't fit whole to the window with the most query matches, ties going to the earliest start,
   * each start taking the longest window that fits. The size is exact without trying every window: the packet's text is
   * its size with an empty quote (which depends only on how many digits the offsets have) plus each code point's
   * escaped bytes, which JSON adds independently. False, with the entry unchanged, if no window of the minimum
   * length fits.
   */
  private cutQuote(entry: ContextEntry, points: string[], hits: readonly (readonly [number, number])[], size: () => number, budget: number) {
    const n = points.length;
    const shortest = Math.min(CONTEXT_LIMITS.minQuote, n);
    const bases = new Map<string, number>();
    const base = (start: number, end: number) => {
      const key = `${String(start).length}:${String(end).length}`;
      let b = bases.get(key);
      if (b === undefined) {
        Object.assign(entry, { truncated: true, start, end, quote: "" });
        b = size();
        bases.set(key, b);
      }
      return b;
    };
    const fits = (start: number, end: number) => base(start, end) + prefix[end] - prefix[start] <= budget;
    const restore = () => {
      Object.assign(entry, { truncated: false, quote: points.join("") });
      delete entry.start;
      delete entry.end;
    };
    // No start has fewer offset digits than 0, and every code point takes at least a byte: if that bound doesn't fit,
    // no minimum quote fits anywhere, decided without reading the body.
    if (base(0, shortest) + shortest > budget) {
      restore();
      return false;
    }
    const prefix = [0];
    for (const p of points) prefix.push(prefix.at(-1)! + jsonBytes(p));
    // Nor if even the cheapest minimum-length window doesn't fit with the first offsets: one linear pass decides.
    let cheapest = Number.POSITIVE_INFINITY;
    for (let start = 0; start + shortest <= n; start++) cheapest = Math.min(cheapest, prefix[start + shortest] - prefix[start]);
    if (base(0, shortest) + cheapest > budget) {
      restore();
      return false;
    }
    /** The longest window from `start` that fits, as its end, or -1. */
    const longest = (start: number) => {
      let low = start,
        high = n;
      if (!fits(start, start)) return -1;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (fits(start, mid)) low = mid;
        else high = mid - 1;
      }
      return low;
    };
    // Among windows of at least the minimum length. Without matches to place, only the prefix is a candidate.
    let best: { start: number; end: number; hits: number } | null = null;
    for (let start = 0; start < (hits.length > 0 ? n : 1); start++) {
      const end = longest(start);
      if (end < 0 || end - start < shortest) continue;
      const within = spansWithin(hits, start, end);
      if (!best || within > best.hits) best = { start, end, hits: within };
    }
    if (!best) {
      restore();
      return false;
    }
    Object.assign(entry, { truncated: true, start: best.start, end: best.end, quote: points.slice(best.start, best.end).join("") });
    if (size() > budget) throw new Error("context packer: a cut quote exceeded its budget");
    return true;
  }

  /** The released mapping of a unit's packet, once its transport receipt is handed. Owner side and store side only. */
  private handedEntries(unit: string): ReleasedEntry[] | null {
    const slot = this.db.prepare("SELECT transport,released FROM knowledge_context_slots WHERE unit=?").get(unit) as
      | { transport: string; released: string | null }
      | undefined;
    return slot?.transport === "handed" && slot.released !== null ? (JSON.parse(slot.released) as ReleasedEntry[]) : null;
  }

  /**
   * A read through a citation reference: only an entry of the caller's own handed packet, and only while its exact
   * revision and digest are still visible under the live grant. Released through the same checks as every read.
   */
  readReference(caller: ReadObservation | null, ref: string, requestId: string, current = () => false) {
    const parsed = parseRef(ref);
    if (!parsed || !caller || parsed.unit !== caller.unit) {
      this.deny("reference", caller);
      return null;
    }
    return this.disclose(
      caller,
      "reference",
      requestId,
      [ref],
      (g) => {
        const entry = this.handedEntries(g.unit)?.[parsed.position - 1];
        if (!entry || entry.ref !== ref) return null;
        const row = this.db
          .prepare(`SELECT r.item AS source,r.id AS revision,r.digest,r.body AS quote,r.observed_at AS observedAt
        ${this.visible} AND r.id=? AND r.digest=? AND r.item=?`)
          .get(g.enrollment, entry.revision, entry.digest, entry.source) as Parameters<typeof projectEvidence>[0] | undefined;
        return row ? { authorizedEnrollment: g.enrollment, ref, source: projectEvidence(row) } : null;
      },
      current,
    );
  }

  /**
   * Owner side, after the task: the source and revision a reference named in the unit's handed packet, kept even if the
   * revision was deleted since. R1's masking maps a packet entry reference through this. Null for anything else.
   */
  resolveReference(unit: string, ref: string): { source: string; revision: string } | null {
    const parsed = parseRef(ref);
    const entry = parsed && parsed.unit === unit ? this.handedEntries(unit)?.[parsed.position - 1] : undefined;
    return entry && entry.ref === ref ? { source: entry.source, revision: entry.revision } : null;
  }

  /**
   * Owner side, after the task: checks an answer's citations against the unit's handed packet. Content-free: the cited
   * entries' identities, and counts of unknown, unavailable and unlocated citations. A located quote shows where a
   * passage is, not that a claim follows from it. Deleted, withdrawn, unshared or superseded material is unavailable,
   * even if a withdrawn enrollment kept its body.
   */
  citationCheck(unit: string, answer: string) {
    const entries = this.handedEntries(unit) ?? [];
    const cited = new Map<string, ReleasedEntry>();
    let citations = 0,
      unknown = 0,
      unavailable = 0,
      unlocated = 0;
    const normalize = (text: string) => text.replace(/\s+/gu, " ").trim();
    for (const m of answer.matchAll(CITATION)) {
      citations++;
      const parsed = parseRef(m[1]);
      const entry = parsed && parsed.unit === unit ? entries[parsed.position - 1] : undefined;
      if (!entry || entry.ref !== m[1]) {
        unknown++;
        continue;
      }
      cited.set(entry.ref, entry);
      // Still current, shared and in a live enrollment: otherwise it is no longer available to cite.
      const row = this.db
        .prepare(`SELECT r.body FROM knowledge_revisions r JOIN knowledge_enrollments e ON e.id=r.enrollment
          JOIN knowledge_read_items i ON i.enrollment=r.enrollment AND i.item=r.item
          WHERE r.id=? AND r.digest=? AND r.item=? AND r.body IS NOT NULL AND e.withdrawn_at IS NULL
          AND NOT EXISTS(SELECT 1 FROM knowledge_revisions n WHERE n.enrollment=r.enrollment AND n.predecessor=r.id)`)
        .get(entry.revision, entry.digest, entry.source) as { body: string } | undefined;
      if (!row) {
        unavailable++;
        continue;
      }
      if (m[2] !== undefined && !normalize(row.body).includes(normalize(m[2]))) unlocated++;
    }
    return { citations, cited: [...cited.values()], unknown, unavailable, unlocated };
  }

  read(caller: ReadObservation | null, revision: string, hash: string, requestId: string, current = () => false) {
    if (!uuid(revision) || !digest(hash)) {
      this.deny("read", caller);
      return null;
    }
    return this.disclose(
      caller,
      "read",
      requestId,
      [revision, hash],
      (g) => {
        const row = this.db
          .prepare(`SELECT r.item AS source,r.id AS revision,r.digest,r.body AS quote,r.observed_at AS observedAt
        ${this.visible} AND r.id=? AND r.digest=?`)
          .get(g.enrollment, revision, hash) as Parameters<typeof projectEvidence>[0] | undefined;
        if (!row) return null;
        // Unverified observations on this exact revision, recomputed under the live grant on every read. Dismissed,
        // deleted and erased candidates drop out. They are span references into the quote above, so a reader learns
        // only that an agent task flagged that span.
        const observations = this.db
          .prepare(`SELECT id,span_start AS start,span_end AS end FROM knowledge_candidates
            WHERE enrollment=? AND audience=? AND revision=? AND digest=? AND status='candidate' ORDER BY span_start,span_end,id LIMIT 20`)
          .all(g.enrollment, g.audience, revision, hash)
          .map((r) => ({
            id: String(r.id),
            kind: "observation" as const,
            status: "candidate" as const,
            verification: "unverified" as const,
            start: Number(r.start),
            end: Number(r.end),
          }));
        return { authorizedEnrollment: g.enrollment, source: projectEvidence(row), observations };
      },
      current,
    );
  }

  /**
   * File one unverified observation on an exact span of a current revision the unit may read.
   * The engine derives the project, collection, audience and author from the live grant. A retry
   * with the same request key returns the original candidate only while the caller remains
   * authorized. The same span proposed by another unit for the same receiving audience resolves to the existing candidate.
   * Nothing here changes a revision, a verification facet or any governance state.
   */
  propose(caller: ReadObservation | null, input: unknown, requestId: string, current = () => false): CandidateReceipt | null {
    const finding = observation(input);
    const g = caller && this.units.get(caller.unit);
    if (
      !finding ||
      !g ||
      caller.profile !== g.profile ||
      caller.audience !== g.audience ||
      !g.operations.includes("propose") ||
      !uuid(requestId) ||
      current() !== true ||
      !this.valid(g)
    )
      return this.deny("propose", caller);
    const root = this.db.prepare("SELECT root FROM knowledge_enrollments WHERE id=? AND withdrawn_at IS NULL").get(g.enrollment)?.root;
    if (typeof root !== "string") return this.deny("propose", caller);
    const project = this.projectKey(root);
    const source = () =>
      this.db.prepare(`SELECT r.item,r.body,r.digest ${this.visible} AND r.id=? AND r.digest=?`).get(g.enrollment, finding.revision, finding.digest) as
        | { item: string; body: string; digest: string }
        | undefined;
    const actor = { kind: "system", component: "knowledge-propose" } as const;
    let outcome: "candidate" | "duplicate" | "replayed" | "conflict" | "limited" | "unavailable" = "unavailable";
    let receipt: CandidateReceipt | null = null;
    const now = this.clock();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const cited = source();
      const chars = cited ? Array.from(cited.body) : [];
      if (cited && finding.end <= chars.length && chars.slice(finding.start, finding.end).join("").trim()) {
        const prior = this.db
          .prepare(`SELECT c.id,c.enrollment,c.revision,c.digest,c.span_start AS start,c.span_end AS end,c.status
            FROM knowledge_candidate_requests q JOIN knowledge_candidates c ON c.id=q.candidate WHERE q.unit=? AND q.request=?`)
          .get(g.unit, requestId);
        let id: string | null = null;
        let status: "candidate" | "dismissed" = "candidate";
        if (prior) {
          const same =
            prior.enrollment === g.enrollment &&
            prior.revision === finding.revision &&
            prior.digest === finding.digest &&
            prior.start === finding.start &&
            prior.end === finding.end;
          outcome = same ? "replayed" : "conflict";
          if (same) [id, status] = [String(prior.id), prior.status === "dismissed" ? "dismissed" : "candidate"];
        } else {
          const existing = this.db
            .prepare("SELECT id,status FROM knowledge_candidates WHERE enrollment=? AND audience=? AND revision=? AND span_start=? AND span_end=?")
            .get(g.enrollment, g.audience, finding.revision, finding.start, finding.end);
          const unitUsed = Number(this.db.prepare("SELECT count(*) AS n FROM knowledge_candidate_requests WHERE unit=?").get(g.unit)?.n);
          const projectUsed = Number(
            this.db
              .prepare("SELECT count(*) AS n FROM knowledge_candidate_requests WHERE project=? AND created=1 AND at>?")
              .get(project, now - TASK_LIFETIME_MS)?.n,
          );
          if (unitUsed >= this.proposalLimits.unit || (!existing && projectUsed >= this.proposalLimits.project)) outcome = "limited";
          else {
            if (existing) {
              [id, status] = [String(existing.id), existing.status === "dismissed" ? "dismissed" : "candidate"];
              outcome = "duplicate";
            } else {
              id = randomUUID();
              this.db
                .prepare(`INSERT INTO knowledge_candidates(id,enrollment,collection,audience,item,revision,digest,span_start,span_end,kind,author_unit,proposed_at)
                  VALUES(?,?,?,?,?,?,?,?,?,'observation',?,?)`)
                .run(id, g.enrollment, g.collection, g.audience, cited.item, finding.revision, finding.digest, finding.start, finding.end, g.unit, now);
              outcome = "candidate";
            }
            this.db
              .prepare("INSERT INTO knowledge_candidate_requests(unit,request,candidate,project,created,at) VALUES(?,?,?,?,?,?)")
              .run(g.unit, requestId, id, project, Number(outcome === "candidate"), now);
          }
        }
        // Recheck the grant, the live caller and the cited revision immediately before commit.
        if (id && current() === true && this.valid(g) && isDeepStrictEqual(cited, source())) {
          receipt = { authorizedEnrollment: g.enrollment, candidate: { id, kind: "observation", status, verification: "unverified" } };
          this.audit.record(actor, "propose", g.unit, outcome, id, now);
          this.db.exec("COMMIT");
          return receipt;
        }
        if (id) outcome = "unavailable";
      }
    } finally {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
    }
    // Content-free: the unit and an enumerated outcome only.
    this.audit.record(actor, "propose", g.unit, outcome, null, now);
    return null;
  }
}
