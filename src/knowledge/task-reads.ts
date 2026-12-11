import { createHmac, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db.ts";
import { AuditLog } from "../messaging/audit.ts";
import { EnrollmentError, KnowledgeEnrollment } from "./enrollment.ts";
import { projectEvidence } from "./pinned-source.ts";
import { createReadMeter, DEFAULT_READ_LIMITS, type ReadLimits, TASK_LIFETIME_MS } from "./read-budget.ts";
import { toolResultText } from "../tool-text.ts";

type Operation = "search" | "read" | "propose" | "context";
const operationNames: readonly Operation[] = ["search", "read", "propose", "context"];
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
   */
  context?: { query: string; budget: number };
}

/** One entry of a context packet: the exact handles `memory_get_source` accepts, and the quote cut to fit. */
export interface ContextEntry {
  source: string;
  revision: string;
  digest: string;
  observedAt: number;
  provenance: "owner-submission";
  quote: string;
  truncated: boolean;
}
export const CONTEXT_LIMITS = Object.freeze({ query: 2000, minBudget: 256, maxBudget: 4096, entries: 10, terms: 20, scan: 2000, minQuote: 80 });
const STOP_WORDS = new Set(
  "the and for are but not you all any can had her was one our out has his how its may new now see two who did get him let say she too use with that this from they will what when your have been into than then them were which their there these those about after before should could would".split(
    " ",
  ),
);
/** The selection terms of a query: lower-cased words of three or more letters or digits, without common words. */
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
      (input.context !== undefined &&
        (typeof input.context.query !== "string" ||
          !input.context.query.trim() ||
          input.context.query.length > CONTEXT_LIMITS.query ||
          contextTerms(input.context.query).length === 0 ||
          !Number.isSafeInteger(input.context.budget) ||
          input.context.budget < CONTEXT_LIMITS.minBudget ||
          input.context.budget > CONTEXT_LIMITS.maxBudget))
    )
      throw unavailable();
    const grant = {
      ...input,
      ...(input.context && { context: Object.freeze({ query: input.context.query, budget: input.context.budget }) }),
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
    operation: "search" | "read" | "context",
    request: string,
    args: string[],
    select: (g: ReadUnitGrant) => T,
    current: () => boolean,
    position: number | null = null,
  ): T | null {
    const g = caller && this.units.get(caller.unit);
    if (
      !g ||
      caller.profile !== g.profile ||
      caller.audience !== g.audience ||
      !g.operations.includes(operation) ||
      !uuid(request) ||
      current() !== true ||
      !this.valid(g)
    ) {
      this.deny(operation, caller);
      return null;
    }
    const project = this.db.prepare("SELECT root FROM knowledge_enrollments WHERE id=? AND withdrawn_at IS NULL").get(g.enrollment)?.root;
    if (typeof project !== "string") {
      this.deny(operation, caller);
      return null;
    }
    const result = select(g);
    const permitted = this.meter.admit(
      { ...g, project },
      operation,
      request,
      args,
      result,
      () => current() === true && isDeepStrictEqual(result, select(g)) && this.valid(g),
      position,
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
  context(caller: ReadObservation | null, requestId: string, current = () => false) {
    const g = caller && this.units.get(caller.unit);
    const position = Number.isSafeInteger(caller?.position) && caller!.position! >= 0 ? caller!.position! : null;
    const result = g?.context
      ? this.disclose(caller, "context", requestId, [g.context.query, String(g.context.budget)], (grant) => this.selectContext(grant), current, position)
      : (this.deny("context", caller), null);
    // Every attempt is kept, so a refusal followed by a release (or the reverse) under one key reads as it happened.
    // A release was recorded with its slot and debit, in the meter's transaction.
    if (result === null) this.contextAttemptRecord(caller, requestId, position, "refused");
    return result;
  }

  /** A context call the tool boundary rejected for its arguments (the tool takes none): counted, never released. */
  contextRejected(caller: ReadObservation | null, requestId: string) {
    const position = Number.isSafeInteger(caller?.position) && caller!.position! >= 0 ? caller!.position! : null;
    this.contextAttemptRecord(caller, requestId, position, "rejected-arguments");
    this.deny("context", caller);
  }

  private contextAttemptRecord(caller: ReadObservation | null, requestId: string, position: number | null, outcome: "refused" | "rejected-arguments") {
    if (!caller || !uuid(caller.unit) || !uuid(requestId)) return;
    this.db
      .prepare(`INSERT INTO knowledge_context_attempts(unit,request,attempt,at,position,outcome)
        VALUES(?,?,(SELECT coalesce(max(attempt),0)+1 FROM knowledge_context_attempts WHERE unit=? AND request=?),?,?,?)`)
      .run(caller.unit, requestId, caller.unit, requestId, this.clock(), position, outcome);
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
    const slot = this.db.prepare("SELECT request,at,position,items,bytes,transport,entries FROM knowledge_context_slots WHERE unit=?").get(unit) as
      | { request: string; at: number; position: number | null; items: number; bytes: number; transport: string; entries: string | null }
      | undefined;
    const attempts = this.db
      .prepare("SELECT request,attempt,at,position,outcome,transport FROM knowledge_context_attempts WHERE unit=? ORDER BY rowid")
      .all(unit) as Array<{ request: string; attempt: number; at: number; position: number | null; outcome: string; transport: string | null }>;
    return { offered, slot: slot && { ...slot, entries: slot.entries === null ? null : (JSON.parse(slot.entries) as string[]) }, attempts };
  }

  /**
   * Deterministic selection, version 1: visible revisions ranked by how many distinct query terms they contain
   * (exact substring, case-insensitive), then newest first, packed until the whole serialized packet reaches the
   * budget. A quote that doesn't fit whole is cut, if enough of it fits, and marked truncated.
   */
  private selectContext(g: ReadUnitGrant): { authorizedEnrollment: string; entries: ContextEntry[] } {
    const { query, budget } = g.context!;
    const terms = contextTerms(query);
    const rows = this.db
      .prepare(`SELECT r.item AS source,r.id AS revision,r.digest,r.body,r.observed_at AS observedAt ${this.visible} ORDER BY r.rowid DESC LIMIT ?`)
      .all(g.enrollment, CONTEXT_LIMITS.scan) as Array<{ source: string; revision: string; digest: string; body: string; observedAt: number }>;
    const ranked = rows
      .map((row, recency) => {
        const body = row.body.toLowerCase();
        return { row, recency, score: terms.filter((t) => body.includes(t)).length };
      })
      .filter((r) => r.score > 0)
      .sort((a, b) => b.score - a.score || a.recency - b.recency);
    const packet = { authorizedEnrollment: g.enrollment, entries: [] as ContextEntry[] };
    // The exact text the model receives, as the relay formats it.
    const size = () => Buffer.byteLength(toolResultText(packet), "utf8");
    for (const { row } of ranked) {
      if (packet.entries.length >= CONTEXT_LIMITS.entries) break;
      const entry: ContextEntry = {
        source: String(row.source),
        revision: String(row.revision),
        digest: String(row.digest),
        observedAt: Number(row.observedAt),
        provenance: "owner-submission",
        quote: row.body,
        truncated: false,
      };
      packet.entries.push(entry);
      if (size() <= budget) continue;
      // Cut on code points, keeping the longest prefix that fits.
      const points = [...row.body];
      let low = 0,
        high = points.length;
      entry.truncated = true;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        entry.quote = points.slice(0, mid).join("");
        if (size() <= budget) low = mid;
        else high = mid - 1;
      }
      entry.quote = points.slice(0, low).join("");
      // Too little of this quote fits: skip it and try the next, possibly shorter, candidate. Otherwise the budget is full.
      if (low < Math.min(CONTEXT_LIMITS.minQuote, points.length)) {
        packet.entries.pop();
        continue;
      }
      break;
    }
    return packet;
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
