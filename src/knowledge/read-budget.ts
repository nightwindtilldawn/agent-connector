import { createHmac } from "node:crypto";
import type { Db } from "../db.ts";
import { AuditLog } from "../messaging/audit.ts";
import { toolResultText } from "../tool-text.ts";

interface Capacity {
  callsPerMinute: number;
  items: number;
  bytes: number;
}
export interface ReadLimits {
  unit: Capacity;
  project: Capacity;
}
interface ReadScope {
  unit: string;
  enrollment: string;
  collection: string;
  audience: string;
  project: string;
}
const uuid = (s: string) => /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);

export const TASK_LIFETIME_MS = 8 * 60 * 60 * 1000;
// Limited rollout: one minute for call rate, up to one task lifetime for volume.
export const DEFAULT_READ_LIMITS: ReadLimits = {
  unit: { callsPerMinute: 60, items: 200, bytes: 1_000_000 },
  project: { callsPerMinute: 180, items: 600, bytes: 3_000_000 },
};

/** Reserve in one shared ledger. The isolated qualification fixture supplies its own table and ephemeral key. */
export function createReadMeter(
  db: Db,
  table: "knowledge_read_debits" | "fixture_task_debits",
  key: Uint8Array,
  limits: ReadLimits,
  clock: () => number,
  lifetimeMs: number,
) {
  const policy = structuredClone(limits);
  for (const cap of [policy.unit, policy.project]) {
    if (![cap.callsPerMinute, cap.items, cap.bytes].every((n) => Number.isSafeInteger(n) && n >= 0)) throw Error("Invalid read capacity.");
  }
  const opaque = (value: string) => createHmac("sha256", key).update(value).digest("hex");
  const audit = new AuditLog(db);
  const usage = (field: "unit" | "project") =>
    db.prepare(`SELECT count(*) FILTER (WHERE at > ?) AS calls,
    coalesce(sum(items),0) AS items, coalesce(sum(bytes),0) AS bytes FROM ${table} WHERE ${field}=? AND at>?`);
  const unitUsage = usage("unit");
  const projectUsage = usage("project");
  return {
    // The caller already resolved the live scope and recomputed the authorized result. Never replay cached data.
    admit(
      scope: ReadScope,
      operation: "read" | "search" | "context" | "reference",
      requestId: string,
      args: readonly string[],
      result: object | null,
      stillAuthorized?: () => boolean,
      /**
       * Context only: the call's position among the unit's tool calls, recorded with its slot; whether the agent called
       * for the packet or its adapter released it for a push; the exact text the model receives; and how to record a
       * refusal decided here, with the grant's state at that decision.
       */
      context?: {
        position: number | null;
        initiator: "agent" | "adapter";
        text: string;
        refused: (grantLive: boolean) => void;
        grantLive: () => boolean;
      },
    ): boolean {
      const position = context?.position ?? null;
      const initiator = context?.initiator ?? "agent";
      if (
        ![scope.unit, scope.enrollment, scope.collection, scope.audience, requestId].every(uuid) ||
        !scope.project ||
        (operation !== "read" && operation !== "search" && operation !== "context" && operation !== "reference") ||
        (operation === "context" && (table !== "knowledge_read_debits" || context === undefined))
      )
        return false;
      const payload = JSON.stringify(result);
      // A context packet, and a read by reference, are counted as the exact text the model receives; others as before.
      const bytes = Buffer.byteLength(
        operation === "context" ? (context as { text: string }).text : operation === "reference" ? toolResultText(result) : payload,
        "utf8",
      );
      // The public envelope includes its authorized enrollment in bytes. Count the actual hits, or packet entries, as items.
      // Own properties only: an array result has an inherited `entries` method.
      const hits =
        result && Object.hasOwn(result, "matches")
          ? (result as { matches: unknown }).matches
          : result && Object.hasOwn(result, "entries")
            ? (result as { entries: unknown }).entries
            : result;
      // A read by reference returns one revision, as a read does.
      const single = operation === "read" || operation === "reference";
      if (!single !== Array.isArray(hits)) return false;
      const items = Array.isArray(hits) ? hits.length : result === null ? 0 : 1;
      const project = opaque(JSON.stringify(["project", scope.project]));
      const fingerprint = opaque(JSON.stringify(["request", project, scope.enrollment, scope.collection, scope.audience, operation, args, payload]));
      db.exec("BEGIN IMMEDIATE");
      // Everything a release writes is tentative until the final recheck; a failed recheck keeps only its refusal.
      db.exec("SAVEPOINT tentative");
      try {
        const now = clock();
        const cutoff = Math.max(Number.MIN_SAFE_INTEGER, now - lifetimeMs);
        if (table === "knowledge_read_debits") db.prepare(`DELETE FROM ${table} WHERE at<=?`).run(cutoff);
        // A unit's delivery records go together, once its newest record is past the window: a delivered packet never
        // loses its offer, nor an attempt its slot.
        if (operation === "context") {
          const stale = `SELECT unit FROM (SELECT unit,at FROM knowledge_context_offers UNION ALL SELECT unit,at FROM knowledge_context_slots
            UNION ALL SELECT unit,at FROM knowledge_context_attempts) GROUP BY unit HAVING max(at)<=?`;
          for (const t of ["knowledge_context_slots", "knowledge_context_attempts", "knowledge_context_offers"])
            db.prepare(`DELETE FROM ${t} WHERE unit IN (${stale})`).run(cutoff);
        }
        // One context packet per unit: the slot, keyed by unit, holds the first admitted request and its packet.
        const slot =
          operation === "context"
            ? (db.prepare("SELECT request, fingerprint FROM knowledge_context_slots WHERE unit=?").get(scope.unit) as
                | { request: string; fingerprint: string }
                | undefined)
            : undefined;
        const prior = slot ?? db.prepare(`SELECT fingerprint FROM ${table} WHERE unit=? AND request=?`).get(scope.unit, requestId);
        let outcome: "admitted" | "replayed" | "conflict" | "limited";
        if (slot) {
          outcome = slot.request === requestId && slot.fingerprint === fingerprint ? "replayed" : "conflict";
        } else if (prior) {
          outcome = prior.fingerprint === fingerprint ? "replayed" : "conflict";
        } else {
          const fits = (used: Record<string, unknown>, cap: Capacity) =>
            Number(used.calls) < cap.callsPerMinute && items <= cap.items - Number(used.items) && bytes <= cap.bytes - Number(used.bytes);
          const since = now - 60_000;
          if (fits(unitUsage.get(since, scope.unit, cutoff)!, policy.unit) && fits(projectUsage.get(since, project, cutoff)!, policy.project)) {
            db.prepare(`INSERT INTO ${table}(unit,request,project,fingerprint,at,items,bytes) VALUES(?,?,?,?,?,?,?)`).run(
              scope.unit,
              requestId,
              project,
              fingerprint,
              now,
              items,
              bytes,
            );
            // The released entries' content-free identities commit with the slot and debit; a transport receipt
            // later confirms delivery. References resolve, and masking maps, only through a handed slot.
            if (operation === "context")
              db.prepare(
                "INSERT INTO knowledge_context_slots(unit,request,fingerprint,at,position,items,bytes,transport,released) VALUES(?,?,?,?,?,?,?,'pending',?)",
              ).run(
                scope.unit,
                requestId,
                fingerprint,
                now,
                position,
                items,
                bytes,
                JSON.stringify(
                  (hits as Array<{ ref: string; source: string; revision: string; digest: string }>).map(({ ref, source, revision, digest }) => ({
                    ref,
                    source,
                    revision,
                    digest,
                  })),
                ),
              );
            outcome = "admitted";
          } else outcome = "limited";
        }
        // A released attempt commits with its slot and debit, so an interruption can't leave a release unrecorded.
        if (operation === "context" && (outcome === "admitted" || outcome === "replayed"))
          db.prepare(`INSERT INTO knowledge_context_attempts(unit,request,attempt,at,position,outcome,transport,initiator,grant_live)
            VALUES(?,?,(SELECT coalesce(max(attempt),0)+1 FROM knowledge_context_attempts WHERE unit=? AND request=?),?,?,?,'pending',?,1)`).run(
            scope.unit,
            requestId,
            scope.unit,
            requestId,
            now,
            position,
            items > 0 ? "released" : "released-empty",
            initiator,
          );
        const actor = { kind: "system", component: "knowledge-read" } as const;
        audit.record(actor, operation, scope.unit, outcome, null, now);
        // A refused context attempt commits with this decision's audit entry, with the grant's state now.
        if (context && (outcome === "conflict" || outcome === "limited")) context.refused(context.grantLive());
        if ((outcome === "admitted" || outcome === "replayed") && stillAuthorized && !stillAuthorized()) {
          const live = context?.grantLive() ?? false;
          // The tentative release goes; its refusal audit and attempt commit together.
          db.exec("ROLLBACK TO tentative");
          audit.record(actor, operation, scope.unit, "unavailable", null, now);
          context?.refused(live);
          db.exec("COMMIT");
          return false;
        }
        db.exec("COMMIT");
        return outcome === "admitted" || outcome === "replayed";
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
    },
  };
}
