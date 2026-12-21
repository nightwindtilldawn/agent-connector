// The Provider Capability Registry's store (docs/provider-capability-registry.md). Observations are append-only;
// what consumers read is resolved from them by the field table's rules. Reference fields are read from the current
// snapshot; operational fields (what one account or installation has now) are never in a snapshot, so no rollback
// can bring one back, and past their freshness limit they are unusable until read again.
//
// Nothing here authorizes anything. Consumers get read functions; the registry has no call that changes a billing
// rule, a launcher, a credential, a permission or a session, and it never opens a network connection.
import { createHash, randomUUID } from "node:crypto";
import type { Db } from "../db.ts";
import {
  canonicalScope,
  checkScope,
  checkValue,
  type Dimension,
  type DimensionState,
  FIELDS,
  type FieldDef,
  fieldDef,
  isDimension,
  RegistryError,
  SCHEMA,
  type Scope,
  type SourceKind,
} from "./fields.ts";

export interface Query {
  kind: string;
  subject: string;
  field: string;
  scope?: Scope;
}

export interface Observation extends Required<Query> {
  seq: number;
  value: unknown;
  source: { kind: SourceKind; id: string; locator: string | null };
  /** When this value was first read, and when the same source last read it again unchanged. */
  fetchedAt: number;
  confirmedAt: number;
  /** When the fact itself ends, if the source said (a promotion's end, a benefit's expiry). */
  validUntil: number | null;
  evidence: string | null;
  /** False for a reference observation a rollback set aside. */
  included: boolean;
}

export interface NewObservation extends Query {
  value: unknown;
  source: { kind: Exclude<SourceKind, "owner">; id: string; locator?: string };
  fetchedAt?: number;
  validUntil?: number;
  evidence?: string;
}

export interface Resolved {
  /** "stale": an operational fact too old to use. "disputed": sources that decide the field disagree. */
  status: "resolved" | "unknown" | "stale" | "disputed";
  value?: unknown;
  basis: "authoritative" | "supplement" | "pin" | null;
  /** A reference value past its freshness limit: still readable, marked. */
  stale: boolean;
  /** The fact's own end has passed. */
  expired?: true;
  /** When the observations behind the value were last confirmed. */
  at?: number;
  /** The observations behind the value, and those that disagree with it. */
  seqs: number[];
  others: number[];
}

export type { DimensionState } from "./fields.ts";

export interface Entry extends Required<Query> {
  resolved: Resolved;
}

export interface SnapshotInfo {
  id: number;
  at: number;
  parent: number | null;
  restoredFrom: number | null;
  reason: string;
  hash: string;
  current: boolean;
}

export interface TurnReference {
  id: string;
  at: number;
  snapshot: number | null;
  items: Entry[];
}

interface StoredEntry {
  kind: string;
  subject: string;
  field: string;
  scope: string;
  status: "resolved" | "disputed";
  value?: unknown;
  basis: Resolved["basis"];
  seqs: number[];
  others: number[];
  /** Agreeing supplements may become decisive when the authoritative sources expire. */
  standby?: number[];
  validUntil: number | null;
}
interface View {
  schema: string;
  entries: StoredEntry[];
}
interface Head {
  id: number | null;
  ranges: Array<[number, number]>;
  next: number;
  view: Map<string, StoredEntry>;
}

const unknownResult = (): Resolved => ({ status: "unknown", basis: null, stale: false, seqs: [], others: [] });
/** Interpret an already resolved verification dimension so the status and evidence always refer to the same read. */
export function dimensionState(r: Resolved, minimumConfirmedAt?: number): DimensionState {
  if (r.status !== "resolved") return r.status;
  if (r.stale || (minimumConfirmedAt !== undefined && (r.at ?? 0) < minimumConfirmedAt)) return "stale";
  return r.value === true ? "confirmed" : "denied";
}

function checkTurnAccount(items: Query[]) {
  const accounts = new Set<string>();
  for (const { scope } of items) {
    if (scope?.account === undefined) continue;
    // The reader's "agent|" key groups unnamed accounts for history only. Each reading is its own
    // identity here, including the legacy bucket with no connection.
    const anonymous = /^[^|]+\|$/.test(scope.account);
    accounts.add(JSON.stringify([scope.account, anonymous ? scope.connection : null]));
  }
  if (accounts.size > 1) throw new RegistryError("A turn reference cannot include more than one account.");
}
const keyOf = (kind: string, subject: string, field: string, scope: string) => JSON.stringify([kind, subject, field, scope]);
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const named = (text: unknown, what: string): string => {
  if (typeof text !== "string" || !text || text.length > 200) throw new RegistryError(`A registry ${what} is 1 to 200 characters.`);
  return text;
};

export class Registry {
  private readonly db: Db;
  private readonly fields: Readonly<Record<string, FieldDef>>;
  private readonly now: () => number;
  private cached?: Head;

  constructor(db: Db, options: { fields?: Readonly<Record<string, FieldDef>>; now?: () => number } = {}) {
    this.db = db;
    this.fields = options.fields ?? FIELDS;
    this.now = options.now ?? Date.now;
    // A snapshot holds reference fields, so none of them may be about an account, an organization or a connection.
    for (const [name, def] of Object.entries(this.fields)) {
      const keys = [...def.requires, ...(def.allows ?? [])];
      if (def.class === "reference" && keys.some((k) => k === "account" || k === "organization" || k === "connection")) {
        throw new RegistryError(`"${name}" is about an account, so it can't be a reference field.`);
      }
    }
  }

  // --- writing: the registry's own sources only ---

  /** Records what a source read. Refused when the field, the source's kind, the scope or the value isn't declared. */
  observe(input: NewObservation): number {
    const def = fieldDef(input.field, this.fields);
    const kind = input.source?.kind as SourceKind;
    if (kind === "owner") throw new RegistryError("An owner's value is a pin.");
    if (!def.authoritative.includes(kind) && !def.supplement?.includes(kind)) throw new RegistryError(`A ${kind} source may not speak to "${input.field}".`);
    return this.write(def, input, { kind, id: named(input.source.id, "source id"), locator: input.source.locator ?? null });
  }

  /**
   * The owner settles a reference field. Refused for operational fields and for every verification dimension: an
   * account is entitled, eligible or qualified only when a reader, a provider or a qualification result says so.
   */
  pin(query: Query, value: unknown): number {
    const def = fieldDef(query.field, this.fields);
    if (def.class === "operational" || isDimension(query.field)) throw new RegistryError(`"${query.field}" can't be pinned: only its own sources decide it.`);
    return this.write(def, { ...query, value }, { kind: "owner", id: "owner", locator: null });
  }

  private write(
    def: FieldDef,
    input: Query & { value: unknown; fetchedAt?: number; validUntil?: number; evidence?: string },
    source: Observation["source"],
  ): number {
    const kind = named(input.kind, "kind");
    const subject = named(input.subject, "subject");
    const scope = input.scope ?? {};
    checkScope(input.field, def, scope);
    checkValue(input.field, def, input.value);
    const now = this.now();
    const at = Math.min(Number.isFinite(input.fetchedAt) ? (input.fetchedAt as number) : now, now);
    const validUntil = Number.isFinite(input.validUntil) ? (input.validUntil as number) : null;
    const canon = canonicalScope(scope);
    const value = JSON.stringify(input.value);
    // Confirmation advances a timestamp only when both the value and its provenance are unchanged. A rollback
    // can set a reference observation aside, in which case reading the same value again is a new observation.
    const last = this.rows({ kind, subject, field: input.field, scope }, canon).findLast((o) => o.source.kind === source.kind && o.source.id === source.id);
    if (
      last &&
      (def.class === "operational" || last.included) &&
      JSON.stringify(last.value) === value &&
      last.validUntil === validUntil &&
      last.source.locator === source.locator &&
      last.evidence === (input.evidence ?? null)
    ) {
      if (at > last.confirmedAt) this.db.prepare("UPDATE registry_observation SET confirmed_at = ? WHERE seq = ?").run(at, last.seq);
      return last.seq;
    }
    const done = this.db
      .prepare(
        `INSERT INTO registry_observation(kind, subject, field, scope, account, value, source_kind, source_id, locator, fetched_at, confirmed_at, valid_until, evidence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(kind, subject, input.field, canon, scope.account ?? null, value, source.kind, source.id, source.locator, at, at, validUntil, input.evidence ?? null);
    return Number(done.lastInsertRowid);
  }

  // --- reading ---

  /** One field's value for exactly this scope. A field that needs an account refuses a query that names none. */
  resolve(query: Query): Resolved {
    const def = fieldDef(query.field, this.fields);
    const scope = query.scope ?? {};
    checkScope(query.field, def, scope);
    const canon = canonicalScope(scope);
    if (def.class === "operational") return this.live(query, def, canon);
    const head = this.head();
    return this.shown(def, head, head.view.get(keyOf(query.kind, query.subject, query.field, canon)));
  }

  /** One verification dimension for one scope. Only "confirmed" satisfies a requirement. */
  verify(query: Omit<Query, "field"> & { dimension: Dimension }, options: { maxAgeMs?: number } = {}): DimensionState {
    if (!isDimension(query.dimension)) throw new RegistryError(`"${query.dimension}" is not a verification dimension.`);
    const r = this.resolve({ kind: query.kind, subject: query.subject, field: query.dimension, scope: query.scope });
    return dimensionState(r, options.maxAgeMs === undefined ? undefined : this.now() - options.maxAgeMs);
  }

  // Bound the Settings history independently of the number of old builds.
  // Re-resolve each selected exact key. Never use the sequence window as authority.
  recentLocalKeys(kind: "installation" | "route-capability"): Query[] {
    const field = kind === "installation" ? "installation" : "qualification";
    const rows = this.db
      .prepare("SELECT subject, scope FROM registry_observation WHERE account IS NULL AND kind = ? AND field = ? ORDER BY seq DESC LIMIT 128")
      .all(kind, field);
    const keys = new Map<string, Query>();
    for (const row of rows) {
      const scope = JSON.parse(String(row.scope)) as Scope;
      if (Object.keys(scope).some((key) => key !== "harness" && key !== "harnessVersion")) continue;
      keys.set(JSON.stringify([row.subject, row.scope]), { kind, field, subject: String(row.subject), scope });
    }
    return [...keys.values()];
  }

  /**
   * Everything held: reference fields, facts of this installation, and the named account's facts. Facts of any
   * other account are never returned, and with no account named, no account's facts are.
   */
  list(filter: { kind?: string; account?: string } = {}): Entry[] {
    const out: Entry[] = [];
    const head = this.head();
    for (const e of head.view.values()) {
      if (filter.kind && e.kind !== filter.kind) continue;
      out.push({
        kind: e.kind,
        subject: e.subject,
        field: e.field,
        scope: JSON.parse(e.scope) as Scope,
        resolved: this.shown(fieldDef(e.field, this.fields), head, e),
      });
    }
    const operational = Object.keys(this.fields).filter((f) => this.fields[f].class === "operational");
    if (operational.length) {
      const keys = this.db
        .prepare(
          `SELECT DISTINCT kind, subject, field, scope FROM registry_observation
           WHERE field IN (${operational.map(() => "?").join(",")}) AND (account IS NULL OR account = ?) ORDER BY kind, subject, field, scope`,
        )
        .all(...operational, filter.account ?? null) as Array<{ kind: string; subject: string; field: string; scope: string }>;
      for (const k of keys) {
        if (filter.kind && k.kind !== filter.kind) continue;
        const scope = JSON.parse(k.scope) as Scope;
        out.push({ ...k, scope, resolved: this.live({ ...k, scope }, this.fields[k.field], k.scope) });
      }
    }
    return out;
  }

  /** Every observation of one field for exactly this scope, oldest first, including those a rollback set aside. */
  history(query: Query): Observation[] {
    const scope = query.scope ?? {};
    checkScope(query.field, fieldDef(query.field, this.fields), scope);
    return this.rows(query, canonicalScope(scope));
  }

  // --- snapshots ---

  /**
   * Resolves every reference field from the observations in force and makes the result current. An unchanged view
   * makes no snapshot; a view that fails validation is refused and the current snapshot stays.
   */
  promote(reason: string): number | null {
    const head = this.head();
    const top = this.top();
    const ranges = extend(head.ranges, head.next, top);
    const view = this.build(ranges, top + 1);
    const content = JSON.stringify(view);
    this.validate(view);
    const hash = sha(content);
    if (head.id !== null && hash === this.snapshotRow(head.id).hash) return head.id;
    if (head.id === null && !view.entries.length) return null;
    return this.makeCurrent({ parent: head.id, restoredFrom: null, ranges, next: top + 1, content, hash, reason });
  }

  /**
   * Makes an earlier reference view current again. The reference observations recorded since stay in history and
   * are left out of resolution. Operational facts are not in any snapshot: this neither restores nor removes one,
   * and never makes one younger.
   */
  rollback(to: number, reason: string): number {
    const target = this.snapshotRow(to);
    if (sha(target.content) !== target.hash) throw new RegistryError(`Snapshot ${to} doesn't match its record. It was not restored.`);
    this.validate(JSON.parse(target.content) as View);
    const head = this.head();
    if (head.id === to) return to;
    return this.makeCurrent({
      parent: head.id,
      restoredFrom: to,
      ranges: extend(JSON.parse(target.ranges), target.next, target.next - 1),
      next: this.top() + 1,
      content: target.content,
      hash: target.hash,
      reason,
    });
  }

  snapshots(): SnapshotInfo[] {
    const current = this.head().id;
    return (this.db.prepare("SELECT id, at, parent, restored_from, reason, hash FROM registry_snapshot ORDER BY id").all() as any[]).map((r) => ({
      id: r.id,
      at: r.at,
      parent: r.parent,
      restoredFrom: r.restored_from,
      reason: r.reason,
      hash: r.hash,
      current: r.id === current,
    }));
  }

  // --- turn references ---

  /** What the registry said about these fields now, kept unchanged whatever is refreshed, rolled back or expires later. */
  reference(queries: Query[]): TurnReference {
    checkTurnAccount(queries);
    const at = this.now();
    const items = queries.map((q) => ({ kind: q.kind, subject: q.subject, field: q.field, scope: q.scope ?? {}, resolved: this.resolve(q) }));
    const ref: TurnReference = { id: randomUUID(), at, snapshot: this.head().id, items };
    const content = JSON.stringify({ schema: SCHEMA, items });
    this.db
      .prepare("INSERT INTO registry_reference(id, at, snapshot, content, hash) VALUES (?, ?, ?, ?, ?)")
      .run(ref.id, at, ref.snapshot, content, sha(content));
    return ref;
  }

  readReference(id: string): TurnReference | null {
    const row = this.db.prepare("SELECT id, at, snapshot, content, hash FROM registry_reference WHERE id = ?").get(id) as any;
    if (!row) return null;
    if (sha(row.content) !== row.hash) throw new RegistryError(`Registry reference ${id} doesn't match its record.`);
    const { items } = JSON.parse(row.content) as { items: Entry[] };
    checkTurnAccount(items); // Older writers could persist mixed references. Keep the record sealed.
    return { id: row.id, at: row.at, snapshot: row.snapshot, items };
  }

  // --- resolution ---

  /** A snapshot's entry as it reads now: an ended fact is no longer shown, an old one is marked. */
  private shown(def: FieldDef, head: Head, entry: StoredEntry | undefined): Resolved {
    if (!entry) return unknownResult();
    const now = this.now();
    // Expiry may resolve a dispute, remove dissent or leave a second source in force. Consider only the
    // observations promoted into this snapshot. No pending writes or rows set aside by rollback can enter.
    if (entry.status === "disputed" || entry.others.length || (entry.validUntil !== null && entry.validUntil <= now)) {
      const query = { kind: entry.kind, subject: entry.subject, field: entry.field };
      const { validUntil: _end, standby: _standby, ...result } = this.live(query, def, entry.scope, head.ranges, Number.POSITIVE_INFINITY);
      if (result.expired) result.others = [...entry.seqs, ...entry.others];
      if (result.at !== undefined && def.maxAgeMs !== null) result.stale = now - result.at > def.maxAgeMs;
      return result;
    }
    const at = entry.seqs.length
      ? Number(
          (
            this.db
              .prepare(`SELECT max(confirmed_at) AS at FROM registry_observation WHERE seq IN (${entry.seqs.map(() => "?").join(",")})`)
              .get(...entry.seqs) as any
          ).at,
        )
      : 0;
    const stale = def.maxAgeMs !== null && now - at > def.maxAgeMs;
    return { status: "resolved", value: structuredClone(entry.value), basis: entry.basis, stale, at, seqs: [...entry.seqs], others: [] };
  }

  /** §6.1: each source's newest observation stands for it; authoritative sources decide, and never by age or count. */
  private live(
    query: Query,
    def: FieldDef,
    canon: string,
    ranges?: Array<[number, number]>,
    next?: number,
  ): Resolved & { validUntil?: number | null; standby?: number[] } {
    const now = this.now();
    const newest = new Map<string, Observation>();
    for (const o of this.rows(query, canon, ranges, next)) if (o.included) newest.set(o.source.kind + "\n" + o.source.id, o);
    let rows = [...newest.values()].filter((o) => o.validUntil === null || o.validUntil > now);
    const expired = newest.size > 0 && !rows.length;
    if (def.class === "operational" && def.maxAgeMs !== null) {
      const fresh = rows.filter((o) => now - o.confirmedAt <= (def.maxAgeMs as number));
      if (rows.length && !fresh.length) return { status: "stale", basis: null, stale: true, seqs: [], others: rows.map((o) => o.seq) };
      rows = fresh;
    }
    if (!rows.length) return expired ? { ...unknownResult(), expired: true } : unknownResult();
    const pins = rows.filter((o) => o.source.kind === "owner");
    const authoritative = rows.filter((o) => def.authoritative.includes(o.source.kind));
    const supplements = rows.filter((o) => def.supplement?.includes(o.source.kind));
    let chosen: Observation[];
    let basis: Resolved["basis"];
    if (pins.length) {
      chosen = [pins[pins.length - 1]];
      basis = "pin";
    } else {
      // A ranked field listens to the highest-ranked kind that has spoken; otherwise every authoritative source must agree.
      const top = def.ranked ? def.authoritative.find((k) => authoritative.some((o) => o.source.kind === k)) : undefined;
      const deciding = authoritative.length ? (top ? authoritative.filter((o) => o.source.kind === top) : authoritative) : supplements;
      if (!deciding.length) return unknownResult();
      if (!deciding.every((o) => same(o.value, deciding[0].value)))
        return { status: "disputed", basis: null, stale: false, seqs: [], others: rows.map((o) => o.seq) };
      chosen = (authoritative.length ? authoritative : supplements).filter((o) => same(o.value, deciding[0].value));
      basis = authoritative.length ? "authoritative" : "supplement";
    }
    const value = chosen[0].value;
    const ends = chosen.map((o) => o.validUntil).filter((v): v is number => v !== null);
    const standby = basis === "authoritative" && ends.length ? supplements.filter((o) => same(o.value, value)).map((o) => o.seq) : [];
    return {
      status: "resolved",
      value,
      basis,
      stale: false,
      at: Math.max(...chosen.map((o) => o.confirmedAt)),
      seqs: chosen.map((o) => o.seq),
      others: rows.filter((o) => !same(o.value, value)).map((o) => o.seq),
      ...(standby.length ? { standby } : {}),
      validUntil: ends.length ? Math.min(...ends) : null,
    };
  }

  private build(ranges: Array<[number, number]>, next: number): View {
    const reference = Object.keys(this.fields).filter((f) => this.fields[f].class === "reference");
    if (!reference.length) return { schema: SCHEMA, entries: [] };
    const keys = this.db
      .prepare(
        `SELECT DISTINCT kind, subject, field, scope FROM registry_observation WHERE field IN (${reference.map(() => "?").join(",")}) ORDER BY kind, subject, field, scope`,
      )
      .all(...reference) as Array<{ kind: string; subject: string; field: string; scope: string }>;
    const entries: StoredEntry[] = [];
    for (const k of keys) {
      const r = this.live({ ...k, scope: JSON.parse(k.scope) as Scope }, this.fields[k.field], k.scope, ranges, next);
      if (r.status !== "resolved" && r.status !== "disputed") continue;
      entries.push({
        ...k,
        status: r.status,
        ...(r.status === "resolved" ? { value: r.value } : {}),
        basis: r.basis,
        seqs: r.seqs,
        others: r.others,
        ...(r.standby ? { standby: r.standby } : {}),
        validUntil: r.validUntil ?? null,
      });
    }
    return { schema: SCHEMA, entries };
  }

  /** A view may hold only declared reference fields with values and scopes of the declared shape. */
  private validate(view: View) {
    if (view?.schema !== SCHEMA || !Array.isArray(view.entries)) throw new RegistryError("That is not a registry snapshot this version reads.");
    for (const e of view.entries) {
      const def = fieldDef(e.field, this.fields);
      if (def.class !== "reference") throw new RegistryError(`A snapshot can't hold "${e.field}": it is not a reference field.`);
      checkScope(e.field, def, JSON.parse(e.scope) as Scope);
      if (e.status === "resolved") checkValue(e.field, def, e.value);
      else if (e.status !== "disputed") throw new RegistryError("A snapshot entry is resolved or disputed.");
    }
  }

  // --- storage ---

  private rows(query: Query, canon: string, ranges?: Array<[number, number]>, next?: number): Observation[] {
    const operational = fieldDef(query.field, this.fields).class === "operational";
    const head = ranges ? { ranges, next: next as number } : operational ? undefined : this.head();
    const rows = this.db
      .prepare("SELECT * FROM registry_observation WHERE kind = ? AND subject = ? AND field = ? AND scope = ? ORDER BY confirmed_at, seq")
      .all(query.kind, query.subject, query.field, canon) as any[];
    return rows.map((r) => ({
      seq: r.seq,
      kind: r.kind,
      subject: r.subject,
      field: r.field,
      scope: JSON.parse(r.scope) as Scope,
      value: JSON.parse(r.value),
      source: { kind: r.source_kind, id: r.source_id, locator: r.locator },
      fetchedAt: r.fetched_at,
      confirmedAt: r.confirmed_at,
      validUntil: r.valid_until,
      evidence: r.evidence,
      included: !head || r.seq >= head.next || head.ranges.some(([a, b]) => r.seq >= a && r.seq <= b),
    }));
  }

  private top(): number {
    return Number((this.db.prepare("SELECT coalesce(max(seq), 0) AS top FROM registry_observation").get() as any).top);
  }

  private snapshotRow(id: number): { id: number; ranges: string; next: number; content: string; hash: string } {
    const row = this.db.prepare("SELECT id, ranges, next, content, hash FROM registry_snapshot WHERE id = ?").get(id) as any;
    if (!row) throw new RegistryError(`There is no registry snapshot ${id}.`);
    return row;
  }

  /** The current snapshot. One that doesn't match its record is not read: reference fields are then unknown. */
  private head(): Head {
    const row = this.db
      .prepare("SELECT s.id, s.ranges, s.next, s.content, s.hash FROM registry_head h JOIN registry_snapshot s ON s.id = h.snapshot")
      .get() as any;
    if (!row) return { id: null, ranges: [], next: 1, view: new Map() };
    const cached = this.cached;
    if (cached && cached.id === row.id) return cached;
    const view = new Map<string, StoredEntry>();
    if (sha(row.content) === row.hash) for (const e of (JSON.parse(row.content) as View).entries) view.set(keyOf(e.kind, e.subject, e.field, e.scope), e);
    const head: Head = { id: row.id, ranges: JSON.parse(row.ranges), next: row.next, view };
    this.cached = head;
    return head;
  }

  private makeCurrent(s: {
    parent: number | null;
    restoredFrom: number | null;
    ranges: Array<[number, number]>;
    next: number;
    content: string;
    hash: string;
    reason: string;
  }): number {
    this.db.exec("SAVEPOINT registry_promote");
    try {
      const done = this.db
        .prepare("INSERT INTO registry_snapshot(at, parent, restored_from, ranges, next, content, hash, reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(this.now(), s.parent, s.restoredFrom, JSON.stringify(s.ranges), s.next, s.content, s.hash, named(s.reason, "reason"));
      const id = Number(done.lastInsertRowid);
      this.db.prepare("INSERT INTO registry_head(id, snapshot) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET snapshot = excluded.snapshot").run(id);
      this.db.exec("RELEASE registry_promote");
      return id;
    } catch (error) {
      this.db.exec("ROLLBACK TO registry_promote; RELEASE registry_promote");
      throw error;
    }
  }
}

/** The observations in force after `next..top` join them: closed ranges of sequence numbers, merged where they touch. */
function extend(ranges: Array<[number, number]>, next: number, top: number): Array<[number, number]> {
  const out = ranges.map(([a, b]) => [a, b] as [number, number]);
  if (next > top) return out;
  const last = out[out.length - 1];
  if (last && last[1] + 1 === next) last[1] = top;
  else out.push([next, top]);
  return out;
}
