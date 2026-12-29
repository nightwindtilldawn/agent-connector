// The owner's authorization of operations (docs/operation-authorization.md). A requester asks and records each step;
// the owner approves, declines or revokes on the planning board; this decides, in one write transaction each.
//
// Every decision first settles what has expired, then checks, then commits with its audit entry, refusals included.
// Storage enforces what no code path may skip (migration 19): a decided request stays decided, its scope and secret
// never change, a step is recorded only under a live approval that names its use, and each step exists once, ever.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Db } from "./db.ts";
import type { OperationRequestView, OperationsView, OperationState } from "./api-types.ts";
import { AuditLog } from "./messaging/audit.ts";
import type { Principal } from "./messaging/principal.ts";
import { approvalMs, canonicalScope, operationOf, planOf, type OperationScope } from "./operation-registry.ts";
import { writeTransaction } from "./transaction.ts";

export const REQUEST_MS = 30 * 60_000;
const REQUESTS_PER_HOUR = 20;
const RECENT_SHOWN = 10;
const HASH = /^[0-9a-f]{64}$/;

const OWNER: Principal = { kind: "user" };
const ENGINE: Principal = { kind: "system", component: "operations" };
/** Whoever holds the hook key: every agent's hooks can read it, so it names nobody. */
const REQUESTER: Principal = { kind: "unidentified", reason: "hook-key" };

/** A refusal: nothing it names was changed. `code` is the reason recorded with its audit entry. */
export class OperationError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`Refused: ${code.replaceAll("-", " ")}.`);
    this.code = code;
  }
}

interface Row {
  id: string;
  operation: string;
  scope: string;
  digest: string;
  approval_ms: number;
  secret_hash: string;
  state: OperationState;
  created_at: number;
  expires_at: number;
  decided_at: number | null;
  valid_until: number | null;
  ended_at: number | null;
}

/** What a decision names: exactly what the board showed. */
export interface Shown {
  request: unknown;
  operation: unknown;
  digest: unknown;
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
/** What an approval is bound to. The scope is canonical, so the same scope always gives the same digest. */
export const scopeDigest = (operation: string, scope: OperationScope) => sha256(JSON.stringify(["operation-scope/1", operation, scope.uses, scope.binds]));

/** What the engine itself knows of the things a scope names: why they can't be asked for or approved, or null. */
export type Vouch = (operation: string, scope: OperationScope) => string | null;
/** Where nobody can say it, what has to be vouched for isn't allowed. */
const unvouched: Vouch = (operation) => (operationOf(operation)?.vouched ? "unknown-plan" : null);

export class Operations {
  private readonly db: Db;
  private readonly audit: AuditLog;
  private readonly clock: () => number;
  private readonly vouch: Vouch;

  constructor(db: Db, clock: () => number = Date.now, vouch: Vouch = unvouched) {
    this.db = db;
    this.audit = new AuditLog(db);
    this.clock = clock;
    this.vouch = vouch;
  }

  // ---- the requester ----

  /** Asks for an operation. Only a card on the board follows. */
  request(operation: unknown, scopeInput: unknown, secretHash: unknown): OperationRequestView {
    return this.decide(REQUESTER, "operation-request", null, (now) => {
      const op = operationOf(operation);
      if (!op) return "unknown-operation";
      const scope = canonicalScope(op, scopeInput);
      if (typeof scope === "string") return scope;
      if (typeof secretHash !== "string" || !HASH.test(secretHash)) return "no-secret";
      const recent = this.db
        .prepare("SELECT count(*) AS n FROM operation_requests WHERE operation = ? AND created_at > ?")
        .get(operation as string, now - 3_600_000);
      if (Number(recent?.n) >= REQUESTS_PER_HOUR) return "too-many-requests";
      if (this.db.prepare("SELECT 1 FROM operation_requests WHERE operation = ? AND state IN ('pending', 'approved')").get(operation as string))
        return "another-request-is-open";
      const refused = this.vouch(operation as string, scope) ?? this.usesRefusal(operation as string, scope);
      if (refused) return refused;
      const id = randomUUID();
      this.db
        .prepare(
          "INSERT INTO operation_requests (id, operation, scope, digest, plan, approval_ms, secret_hash, state, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
        )
        .run(
          ...([id, operation as string, JSON.stringify(scope), scopeDigest(operation as string, scope), JSON.stringify(planOf(op, scope))] as const),
          ...([approvalMs(op, scope), secretHash, now, now + REQUEST_MS] as const),
        );
      return this.row(id) as Row;
    });
  }

  /** The requester's own request, with its recorded steps. */
  own(id: unknown, secret: unknown): OperationRequestView {
    this.settle();
    const row = this.authenticated(id, secret);
    // Only a refusal is recorded: the requester looks every few seconds.
    return row ? this.view(row) : this.refuse(REQUESTER, "operation-view", id, "unknown-request");
  }

  /**
   * Records one step, immediately before it runs. Only a fresh record is a success: the same step again is refused,
   * even from the same requester, so an answer that was lost can't permit a second run.
   */
  step(id: unknown, secret: unknown, use: unknown, step: unknown): OperationRequestView {
    return this.decide(REQUESTER, "operation-step", id, (now) => {
      const row = this.authenticated(id, secret);
      if (!row) return "unknown-request";
      if (row.state !== "approved") return `request-${row.state}`;
      if (now >= (row.valid_until as number)) return "request-expired";
      const scope = JSON.parse(row.scope) as OperationScope;
      if (typeof use !== "string" || typeof step !== "string" || !scope.uses.includes(use)) return "use-not-approved";
      if (!operationOf(row.operation)?.use(use)?.steps.includes(step)) return "unknown-step";
      const prior = this.db.prepare("SELECT request, step FROM operation_steps WHERE operation = ? AND use = ?").all(row.operation, use) as Array<{
        request: string;
        step: string;
      }>;
      if (prior.some((p) => p.request !== row.id)) return "use-already-spent";
      if (prior.some((p) => p.step === step)) return "step-already-recorded";
      this.db.prepare("INSERT INTO operation_steps (operation, use, step, request, at) VALUES (?, ?, ?, ?, ?)").run(row.operation, use, step, row.id, now);
      return row;
    });
  }

  /** The requester gives up what is left: a pending request is withdrawn, an approved one ends. */
  end(id: unknown, secret: unknown): OperationRequestView {
    return this.decide(REQUESTER, "operation-end", id, (now) => {
      const row = this.authenticated(id, secret);
      if (!row) return "unknown-request";
      if (row.state !== "pending" && row.state !== "approved") return `request-${row.state}`;
      return this.move(row, row.state === "pending" ? "withdrawn" : "ended", now);
    });
  }

  // ---- the owner ----

  /** Approves or declines exactly what the board showed: the request, its operation and its scope's digest. */
  decideRequest(input: Shown, approve: boolean): OperationRequestView {
    return this.decide(OWNER, approve ? "operation-approve" : "operation-decline", input.request, (now) => {
      const row = this.row(input.request);
      if (!row) return "unknown-request";
      if (row.state !== "pending") return `request-${row.state}`;
      const op = operationOf(row.operation);
      const scope = op && canonicalScope(op, JSON.parse(row.scope));
      if (input.operation !== row.operation || input.digest !== row.digest) return "scope-changed";
      if (!approve) return this.move(row, "declined", now);
      // The registry may have changed since the request, with a newer engine.
      if (!op || !scope || typeof scope === "string" || scopeDigest(row.operation, scope) !== row.digest) return "scope-no-longer-allowed";
      const refused = this.vouch(row.operation, scope) ?? this.usesRefusal(row.operation, scope);
      if (refused) return refused;
      if (approvalMs(op, scope) !== row.approval_ms || JSON.stringify(planOf(op, scope)) !== this.plan(row.id)) return "scope-no-longer-allowed";
      return this.move(row, "approved", now, now + row.approval_ms);
    });
  }

  revoke(input: Shown): OperationRequestView {
    return this.decide(OWNER, "operation-revoke", input.request, (now) => {
      const row = this.row(input.request);
      if (!row) return "unknown-request";
      if (input.operation !== row.operation || input.digest !== row.digest) return "scope-changed";
      return row.state === "approved" ? this.move(row, "revoked", now) : `request-${row.state}`;
    });
  }

  /** A browser's attempt to approve, which only the desktop app may do: refused and recorded. */
  refuseApproval(input: Shown): never {
    return this.refuse(OWNER, "operation-approve", input.request, "approve-in-the-app");
  }

  /** What the board shows: the open requests, then the latest closed ones. */
  board(canApprove: boolean): OperationsView {
    this.settle();
    const rows = (where: string, limit: number) =>
      (this.db.prepare(`SELECT * FROM operation_requests WHERE ${where} ORDER BY created_at DESC, id LIMIT ?`).all(limit) as unknown as Row[]).map((r) =>
        this.view(r),
      );
    return { canApprove, open: rows("state IN ('pending', 'approved')", 50), closed: rows("state NOT IN ('pending', 'approved')", RECENT_SHOWN) };
  }

  // ---- inside ----

  /** Why these uses can't be asked for or approved now. */
  private usesRefusal(operation: string, scope: OperationScope): string | null {
    const spent = this.db.prepare("SELECT 1 FROM operation_steps WHERE operation = ? AND use = ?");
    for (const use of scope.uses) {
      if (spent.get(operation, use)) return "use-already-spent";
      const after = operationOf(operation)?.use(use)?.after;
      if (after && !spent.get(operation, after)) return "first-attempt-missing";
    }
    return null;
  }

  private row(id: unknown): Row | null {
    return typeof id === "string" ? ((this.db.prepare("SELECT * FROM operation_requests WHERE id = ?").get(id) as unknown as Row | undefined) ?? null) : null;
  }

  /** The request, if the caller holds its secret. An unknown request and a wrong secret look the same. */
  private authenticated(id: unknown, secret: unknown): Row | null {
    const row = this.row(id);
    if (!row || typeof secret !== "string" || !HASH.test(secret)) return null;
    return timingSafeEqual(Buffer.from(sha256(secret), "hex"), Buffer.from(row.secret_hash, "hex")) ? row : null;
  }

  private move(row: Row, state: OperationState, now: number, validUntil: number | null = null): Row {
    if (row.state === "pending")
      this.db
        .prepare("UPDATE operation_requests SET state = ?, decided_at = ?, valid_until = ?, ended_at = ? WHERE id = ?")
        .run(state, now, validUntil, state === "approved" ? null : now, row.id);
    else this.db.prepare("UPDATE operation_requests SET state = ?, ended_at = ? WHERE id = ?").run(state, now, row.id);
    return this.row(row.id) as Row;
  }

  private plan(id: string): string {
    return String(this.db.prepare("SELECT plan FROM operation_requests WHERE id = ?").get(id)?.plan);
  }

  /** Records a refusal on its own, and throws it. A refusal names only a request that exists, never a made-up id. */
  private refuse(actor: Principal, action: string, id: unknown, code: string): never {
    this.audit.record(actor, action, this.row(id)?.id ?? null, "refused", code, this.clock());
    throw new OperationError(code);
  }

  /**
   * The time, or null when it is earlier than anything these records hold, refusals included: a clock set back can't
   * reopen a window. If the clock was once far ahead, operations stay refused until it catches up.
   */
  private now(): number | null {
    const now = this.clock();
    const last = this.db
      .prepare(
        `SELECT max(
          coalesce((SELECT max(max(created_at, coalesce(decided_at, 0), coalesce(ended_at, 0))) FROM operation_requests), 0),
          coalesce((SELECT max(at) FROM operation_steps), 0),
          coalesce((SELECT max(at) FROM audit_log WHERE action LIKE 'operation-%'), 0)) AS at`,
      )
      .get();
    return Number.isSafeInteger(now) && now >= Number(last?.at) ? now : null;
  }

  private expire(now: number) {
    const due = this.db
      .prepare("SELECT * FROM operation_requests WHERE (state = 'pending' AND expires_at <= ?) OR (state = 'approved' AND valid_until <= ?)")
      .all(now, now) as unknown as Row[];
    for (const row of due) {
      this.move(row, "expired", now);
      this.audit.record(ENGINE, "operation-expire", row.id, "expired", null, now);
    }
  }

  private transaction<T>(run: () => T): T {
    return writeTransaction(this.db, run);
  }

  private settle() {
    const ok = this.transaction(() => {
      const now = this.now();
      if (now !== null) this.expire(now);
      return now !== null;
    });
    if (!ok) this.refuse(ENGINE, "operation-view", null, "clock-went-back");
  }

  /** One decision: settle, decide, record. `run` returns the request as it now is, or why it refuses. */
  private decide(actor: Principal, action: string, id: unknown, run: (now: number) => Row | string): OperationRequestView {
    const result = this.transaction(() => {
      const now = this.now();
      if (now === null) {
        this.audit.record(actor, action, this.row(id)?.id ?? null, "refused", "clock-went-back", this.clock());
        return "clock-went-back";
      }
      this.expire(now);
      const done = run(now);
      // A refusal names only a request that exists, never an id the caller made up.
      const subject = typeof done === "string" ? (this.row(id)?.id ?? null) : done.id;
      this.audit.record(actor, action, subject, typeof done === "string" ? "refused" : "done", typeof done === "string" ? done : null, now);
      return typeof done === "string" ? done : this.view(done);
    });
    if (typeof result === "string") throw new OperationError(result);
    return result;
  }

  private view(row: Row): OperationRequestView {
    const op = operationOf(row.operation);
    const scope = JSON.parse(row.scope) as OperationScope;
    const steps = this.db.prepare("SELECT use, step, at FROM operation_steps WHERE request = ? ORDER BY at, rowid").all(row.id) as Array<{
      use: string;
      step: string;
      at: number;
    }>;
    return {
      id: row.id,
      operation: row.operation,
      title: op?.title ?? row.operation,
      summary: op?.summary ?? "",
      billing: op?.billing ?? "",
      digest: row.digest,
      state: row.state,
      uses: scope.uses.map((name) => ({ name, label: op?.use(name)?.label ?? name })),
      binds: Object.entries(scope.binds).map(([name, value]) => ({ name, label: op?.binds[name]?.label ?? name, value })),
      approvalMs: row.approval_ms,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      decidedAt: row.decided_at,
      validUntil: row.valid_until,
      endedAt: row.ended_at,
      steps: steps.map((s) => ({ use: s.use, step: s.step, at: Number(s.at) })),
    };
  }
}
