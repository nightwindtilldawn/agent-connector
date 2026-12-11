// R1's execution authorization gate. The formal experiment runs only under an explicit owner authorization that names
// this protocol version, a bounded scope and an expiry; every use is logged before it is permitted, and anything
// absent, malformed, expired, exhausted or mismatched is refused.
//
// This gate is in addition to, never instead of, the safeguards that already hold for genuine runs: the launchers'
// entry-point allowlists for subscription delivery, the refusal of purchased credits, the pinned-build checks, and
// the owner's approval of project knowledge. Letting an execution runner launch genuine sessions needs its own
// reviewed change to those allowlists; this module grants nothing to a launcher.
import { closeSync, existsSync, fsyncSync, openSync, readFileSync, writeSync } from "node:fs";
import { createHash } from "node:crypto";
import { ASSIGNMENT, HARNESSES, type Harness, LIMITS, PROTOCOL, THRESHOLDS } from "../protocol.ts";
import { PROBES } from "../probes.ts";

export interface ExecutionAuthorization {
  schema: "r1-execution-authorization/1";
  /** A UUID the owner gives this authorization. */
  id: string;
  protocol: { id: string; version: number; sha256: string };
  issuedBy: "owner";
  issuedAt: number;
  expiresAt: number;
  scope: {
    cases: number[];
    harnesses: Harness[];
    /** Whether T5 probes may run. */
    probes: boolean;
    /** 1, or 2 to allow the one rerun after an infrastructure fault. */
    maxAttemptsPerCase: number;
  };
  /** The owner's words, kept with every use. */
  statement: string;
}

export type Use = { kind: "case-attempt"; case: number; attempt: number } | { kind: "probe"; harness: Harness; probe: string };

export interface LogEntry {
  schema: "r1-authorization-use/1";
  authorization: string | null;
  /** The authorization record's SHA-256 as read for this use: a record changed during a run is refused. */
  recordSha256: string | null;
  at: number;
  use: Use;
  outcome: "permitted" | "refused";
  reason?: string;
}

export interface AuthorizationLog {
  read(): LogEntry[];
  /** Must be durable before it returns; a throw refuses the use. */
  append(entry: LogEntry): void;
}

/** An authorization lasts at most this long: a bounded window, not a standing permission. */
export const MAX_AUTHORIZATION_MS = 30 * 24 * 60 * 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sameUse = (a: Use, b: Use) => JSON.stringify(a) === JSON.stringify(b);

function parse(text: string | null): ExecutionAuthorization | string {
  if (text === null) return "No authorization.";
  let r: ExecutionAuthorization;
  try {
    r = JSON.parse(text);
  } catch {
    return "The authorization isn't valid JSON.";
  }
  if (!r || r.schema !== "r1-execution-authorization/1") return "The authorization has an unknown schema.";
  if (typeof r.id !== "string" || !UUID.test(r.id)) return "The authorization has no valid id.";
  if (r.issuedBy !== "owner") return "Only the owner can authorize R1.";
  if (typeof r.statement !== "string" || !r.statement.trim()) return "The authorization has no statement.";
  if (!r.protocol || r.protocol.id !== PROTOCOL.id || r.protocol.version !== PROTOCOL.version || r.protocol.sha256 !== PROTOCOL.sha256)
    return "The authorization names another protocol.";
  if (!Number.isSafeInteger(r.issuedAt) || !Number.isSafeInteger(r.expiresAt) || r.expiresAt <= r.issuedAt || r.expiresAt - r.issuedAt > MAX_AUTHORIZATION_MS)
    return "The authorization's window is missing or unbounded.";
  const s = r.scope;
  if (
    !s ||
    !Array.isArray(s.cases) ||
    !s.cases.every((c) => Number.isSafeInteger(c) && c >= 1 && c <= LIMITS.cases) ||
    !Array.isArray(s.harnesses) ||
    !s.harnesses.every((h) => (HARNESSES as readonly string[]).includes(h)) ||
    typeof s.probes !== "boolean" ||
    !Number.isSafeInteger(s.maxAttemptsPerCase) ||
    s.maxAttemptsPerCase < 1 ||
    s.maxAttemptsPerCase > 1 + THRESHOLDS.rerunsAfterFault
  )
    return "The authorization's scope is malformed.";
  return r;
}

function decide(r: ExecutionAuthorization, digest: string, use: Use, prior: LogEntry[], now: number): string | null {
  if (now < r.issuedAt) return "The authorization isn't in effect yet.";
  if (now >= r.expiresAt) return "The authorization has expired.";
  // Once a record with this id has been presented with other content, the id is refused from then on, both versions.
  if (prior.some((e) => e.authorization === r.id && e.recordSha256 !== digest)) return "The authorization record changed after it was first used.";
  const permitted = prior.filter((e) => e.outcome === "permitted");
  // Each use happens once, under any authorization: a case attempt or a probe is never repeated by a new record.
  if (permitted.some((e) => sameUse(e.use, use))) return "Already used.";
  if (use.kind === "case-attempt") {
    if (!r.scope.cases.includes(use.case)) return "The case isn't in the authorization's scope.";
    const row = ASSIGNMENT.find((a) => a.case === use.case);
    if (!row || !r.scope.harnesses.includes(row.receiver) || !r.scope.harnesses.includes(row.preparer)) return "The case's harnesses aren't in scope.";
    if (!Number.isSafeInteger(use.attempt) || use.attempt < 1 || use.attempt > r.scope.maxAttemptsPerCase) return "Attempts for this case are exhausted.";
    if (use.attempt > 1 && !permitted.some((e) => e.use.kind === "case-attempt" && e.use.case === use.case && e.use.attempt === use.attempt - 1))
      return "A rerun needs the earlier attempt.";
    return null;
  }
  if (!r.scope.probes) return "Probes aren't in the authorization's scope.";
  if (!r.scope.harnesses.includes(use.harness)) return "The harness isn't in scope.";
  if (!PROBES.some((p) => p.id === use.probe)) return "Unknown probe.";
  return null;
}

/**
 * Permits one use, or refuses it. A permitted use is logged durably before it is returned, so a use that couldn't be
 * logged doesn't happen. A refusal is logged too where the log can be written.
 */
export function authorize(
  recordText: string | null,
  use: Use,
  log: AuthorizationLog,
  now: number,
): { permitted: true; entry: LogEntry; authorization: ExecutionAuthorization } | { permitted: false; reason: string } {
  const digest = recordText === null ? null : createHash("sha256").update(recordText).digest("hex");
  const parsed = parse(recordText);
  let prior: LogEntry[];
  try {
    prior = log.read();
  } catch {
    return { permitted: false, reason: "The authorization log can't be read." };
  }
  const reason = typeof parsed === "string" ? parsed : decide(parsed, digest!, use, prior, now);
  const entry: LogEntry = {
    schema: "r1-authorization-use/1",
    authorization: typeof parsed === "string" ? null : parsed.id,
    recordSha256: digest,
    at: now,
    use,
    outcome: reason ? "refused" : "permitted",
    ...(reason ? { reason } : {}),
  };
  try {
    log.append(entry);
  } catch {
    return { permitted: false, reason: reason ?? "The use couldn't be logged." };
  }
  if (reason || typeof parsed === "string") return { permitted: false, reason: reason ?? "Refused." };
  return { permitted: true, entry, authorization: parsed };
}

/** An append-only JSON-lines log, synced to disk on every entry. A malformed line makes it unreadable: fail closed. */
export function fileLog(path: string): AuthorizationLog {
  return {
    read() {
      if (!existsSync(path)) return [];
      return readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const e = JSON.parse(line) as LogEntry;
          if (e?.schema !== "r1-authorization-use/1") throw Error("Malformed authorization log.");
          return e;
        });
    },
    append(entry) {
      const fd = openSync(path, "a");
      try {
        writeSync(fd, `${JSON.stringify(entry)}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    },
  };
}
