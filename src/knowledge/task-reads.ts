import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "../db.ts";
import { AuditLog } from "../messaging/audit.ts";
import { EnrollmentError, KnowledgeEnrollment } from "./enrollment.ts";
import { projectEvidence } from "./pinned-source.ts";
import { createReadMeter, DEFAULT_READ_LIMITS, type ReadLimits, TASK_LIFETIME_MS } from "./read-budget.ts";

type Operation = "search" | "read";
export interface ReadObservation {
  unit: string;
  audience: string;
  profile: string;
}
export interface ReadUnitGrant extends ReadObservation {
  epoch: string;
  enrollment: string;
  collection: string;
  launchedAt: number;
  expiresAt: number;
  operations: readonly Operation[];
}
export interface CollectionSettings {
  name: string;
  audience: string;
  includeNew: boolean;
}
export { DEFAULT_READ_LIMITS, TASK_LIFETIME_MS };
const uuid = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v);
const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
const unavailable = () => new EnrollmentError("Task read access is unavailable. Refresh the workbench.");
const maxSelection = 50;

/** One instance for each engine boot. Only the owner control plane can call the setup methods. */
export class ClaudeTaskReads {
  private readonly db: Db;
  private readonly clock: () => number;
  private readonly engine = randomUUID();
  private readonly units = new Map<string, ReadUnitGrant>();
  private readonly enrollments: KnowledgeEnrollment;
  private readonly audit: AuditLog;
  private readonly meter: ReturnType<typeof createReadMeter>;

  constructor(db: Db, limits: ReadLimits = DEFAULT_READ_LIMITS, clock = Date.now) {
    this.db = db;
    this.clock = clock;
    this.enrollments = new KnowledgeEnrollment(db);
    this.audit = new AuditLog(db);
    const key = db.prepare("SELECT accounting_key AS key FROM knowledge_read_settings WHERE singleton=1").get()?.key;
    if (!(key instanceof Uint8Array) || key.length !== 32) throw unavailable();
    this.meter = createReadMeter(db, "knowledge_read_debits", key, limits, clock, TASK_LIFETIME_MS);
    this.transaction(() => {
      db.prepare("UPDATE knowledge_read_settings SET engine=? WHERE singleton=1").run(this.engine);
      db.exec("UPDATE knowledge_read_units SET revoked=1 WHERE revoked=0");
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
      !Array.isArray(input.operations) ||
      !input.operations.length ||
      input.operations.length > 2 ||
      !input.operations.every((op) => op === "search" || op === "read")
    )
      throw unavailable();
    const grant = { ...input, operations: [...new Set(input.operations)], expiresAt: Math.min(input.expiresAt, input.launchedAt + TASK_LIFETIME_MS) };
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
    operation: Operation,
    request: string,
    args: string[],
    select: (g: ReadUnitGrant) => T,
    current: () => boolean,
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
    );
    return permitted ? result : null;
  }
  deny(operation: Operation, caller: ReadObservation | null) {
    this.audit.record(
      { kind: "system", component: "knowledge-read" },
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
        return row ? { authorizedEnrollment: g.enrollment, source: projectEvidence(row) } : null;
      },
      current,
    );
  }
}
