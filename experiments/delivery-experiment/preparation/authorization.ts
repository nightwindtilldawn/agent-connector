// R1's execution authorization gate. The formal experiment runs only under an explicit owner authorization record: a
// file the owner keeps outside the repository checkout, naming this protocol version, a bounded scope and a window.
//
// - The gate reads the record itself, from the owner's file. Nothing passes it record text.
// - The first use retains a copy of the record in the gate's state folder. A record later read with other content
//   under the same id is refused, and so is every later use of that id.
// - The clock must be within the record's window, at or after its issue time and before its expiry, and never earlier
//   than a use already logged.
// - Each semantic use is reserved atomically by an exclusive-create file, named by a canonical use key built field by
//   field. A case attempt or a probe is used once, under any authorization, even with concurrent callers.
// - The reservation and the log entry each hold the full record, its scope and the use. A use whose reservation or log
//   entry can't be written durably doesn't happen.
//
// Fail closed: anything absent, malformed, out of window, out of scope, exhausted or changed is refused.
//
// This gate is in addition to, never instead of, the safeguards that already hold for genuine runs: the launchers'
// entry-point allowlists for subscription delivery, the refusal of purchased credits, the pinned-build checks, and the
// owner's approval of project knowledge. Genuine execution also needs its own, separately reviewed launcher entry
// point, with the subscription restriction and the purchased-credit refusal unchanged. This module grants nothing to
// a launcher.
import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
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
  schema: "r1-authorization-use/2";
  outcome: "permitted" | "refused";
  at: number;
  /** The canonical use key, when the use was well formed. */
  useKey: string | null;
  use: unknown;
  authorization: string | null;
  /** The full record as read, its digest and its scope: retained for audit with every use. */
  record: string | null;
  recordSha256: string | null;
  scope: ExecutionAuthorization["scope"] | null;
  reason?: string;
}

/** A permit: only this module mints one, and only after the use was reserved and logged. */
export interface Permit {
  readonly schema: "r1-permit/1";
  readonly authorization: string;
  readonly useKey: string;
  readonly at: number;
  readonly protocolSha256: string;
}

export interface GateConfig {
  /** The owner's authorization record file. Absolute, and outside the repository checkout. */
  recordPath: string;
  /** Where reservations, retained records and the log live. Absolute, and outside the repository checkout. */
  stateDir: string;
  /** The repository checkout, which neither path may be inside. */
  repositoryRoot: string;
  /** The runner's clock. Tests pass their own; a real run uses Date.now. */
  clock?: () => number;
}

/** An authorization lasts at most this long: a bounded window, not a standing permission. */
export const MAX_AUTHORIZATION_MS = 30 * 24 * 60 * 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const permits = new WeakSet<object>();
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const exactKeys = (o: object, keys: string[]) => Object.keys(o).sort().join(",") === [...keys].sort().join(",");

/** The canonical key of a use, built field by field and never from JSON property order; null when malformed. */
export function useKey(use: unknown): string | null {
  if (!use || typeof use !== "object") return null;
  const u = use as Record<string, unknown>;
  if (u.kind === "case-attempt" && exactKeys(u, ["kind", "case", "attempt"])) {
    if (!Number.isSafeInteger(u.case) || !Number.isSafeInteger(u.attempt)) return null;
    if ((u.case as number) < 1 || (u.case as number) > LIMITS.cases || (u.attempt as number) < 1 || (u.attempt as number) > 1 + THRESHOLDS.rerunsAfterFault) return null;
    return `case-attempt.case-${u.case}.attempt-${u.attempt}`;
  }
  if (u.kind === "probe" && exactKeys(u, ["kind", "harness", "probe"])) {
    if (!(HARNESSES as readonly unknown[]).includes(u.harness) || !PROBES.some((p) => p.id === u.probe)) return null;
    return `probe.${u.harness}.${u.probe}`;
  }
  return null;
}

function parse(text: string): ExecutionAuthorization | string {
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

const inside = (root: string, p: string) => {
  const rel = relative(resolve(root), resolve(p));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/** Writes a new file exclusively and durably. Throws EEXIST if it already exists. */
function createExclusive(path: string, text: string) {
  const fd = openSync(path, "wx");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function append(path: string, entry: LogEntry) {
  const fd = openSync(path, "a");
  try {
    writeSync(fd, `${JSON.stringify(entry)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** The log's entries. A malformed line makes it unreadable: fail closed. */
export function readLog(stateDir: string): LogEntry[] {
  const path = join(stateDir, "log.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const e = JSON.parse(line) as LogEntry;
      if (e?.schema !== "r1-authorization-use/2") throw Error("Malformed authorization log.");
      return e;
    });
}

/**
 * Permits one use, or refuses it. A permitted use is reserved and logged durably before the permit is returned. A
 * refusal is logged too where the log can be written.
 */
export function authorize(config: GateConfig, use: Use): { permitted: true; permit: Permit } | { permitted: false; reason: string } {
  const now = (config.clock ?? Date.now)();
  const key = useKey(use);
  let recordText: string | null = null;
  let record: ExecutionAuthorization | null = null;
  const entry = (outcome: LogEntry["outcome"], reason?: string): LogEntry => ({
    schema: "r1-authorization-use/2",
    outcome,
    at: now,
    useKey: key,
    use,
    authorization: record?.id ?? null,
    record: recordText,
    recordSha256: recordText === null ? null : sha256(recordText),
    scope: record?.scope ?? null,
    ...(reason ? { reason } : {}),
  });
  const refuse = (reason: string) => {
    try {
      // Only into the owner's state folder: never into the checkout, even to log a refusal.
      const owned = typeof config.stateDir === "string" && isAbsolute(config.stateDir) && !inside(config.repositoryRoot, config.stateDir);
      if (owned && existsSync(config.stateDir)) append(join(config.stateDir, "log.jsonl"), entry("refused", reason));
    } catch {
      // The refusal stands whether or not it could be logged.
    }
    return { permitted: false as const, reason };
  };

  if (!Number.isSafeInteger(now)) return refuse("The clock gives no time.");
  for (const p of [config.recordPath, config.stateDir])
    if (typeof p !== "string" || !isAbsolute(p) || inside(config.repositoryRoot, p)) return refuse("The record and the gate's state must be the owner's, outside the repository checkout.");
  if (!existsSync(config.stateDir)) return refuse("The gate's state folder doesn't exist.");
  try {
    recordText = readFileSync(config.recordPath, "utf8");
  } catch {
    return refuse("No authorization record.");
  }
  const parsed = parse(recordText);
  if (typeof parsed === "string") return refuse(parsed);
  record = parsed;
  if (key === null) return refuse("The use is malformed.");

  let log: LogEntry[];
  try {
    log = readLog(config.stateDir);
  } catch {
    return refuse("The authorization log can't be read.");
  }
  // The clock: within the record's window, the record not issued in the future, and never behind a logged use.
  if (now < record.issuedAt) return refuse("The authorization is issued in the future, or the clock is behind it.");
  if (now >= record.expiresAt) return refuse("The authorization has expired.");
  if (log.some((e) => e.at > now)) return refuse("The clock is behind a use already logged.");

  // The record is retained on first use; any other content under this id is refused, then and from then on.
  const records = join(config.stateDir, "records");
  const uses = join(config.stateDir, "uses");
  try {
    mkdirSync(records, { recursive: true });
    mkdirSync(uses, { recursive: true });
    const kept = join(records, `${record.id}.json`);
    const changed = join(records, `${record.id}.changed`);
    if (existsSync(changed)) return refuse("The authorization record changed after it was first used.");
    try {
      createExclusive(kept, recordText);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      if (readFileSync(kept, "utf8") !== recordText) {
        try {
          createExclusive(changed, `${now}\n`);
        } catch {}
        return refuse("The authorization record changed after it was first used.");
      }
    }
  } catch {
    return refuse("The authorization record couldn't be retained.");
  }

  // Scope.
  const reserved = (k: string) => existsSync(join(uses, `${k}.json`));
  if (use.kind === "case-attempt") {
    if (!record.scope.cases.includes(use.case)) return refuse("The case isn't in the authorization's scope.");
    const row = ASSIGNMENT.find((a) => a.case === use.case);
    if (!row || !record.scope.harnesses.includes(row.receiver) || !record.scope.harnesses.includes(row.preparer)) return refuse("The case's harnesses aren't in scope.");
    if (use.attempt > record.scope.maxAttemptsPerCase) return refuse("Attempts for this case are exhausted.");
    if (use.attempt > 1 && !reserved(`case-attempt.case-${use.case}.attempt-${use.attempt - 1}`)) return refuse("A rerun needs the earlier attempt.");
  } else {
    if (!record.scope.probes) return refuse("Probes aren't in the authorization's scope.");
    if (!record.scope.harnesses.includes(use.harness)) return refuse("The harness isn't in scope.");
  }

  // Reserve the use atomically, then log it. Either failing means the use doesn't happen.
  const permitted = entry("permitted");
  try {
    createExclusive(join(uses, `${key}.json`), JSON.stringify(permitted));
  } catch (e) {
    return refuse((e as NodeJS.ErrnoException).code === "EEXIST" ? "Already used." : "The use couldn't be reserved.");
  }
  try {
    append(join(config.stateDir, "log.jsonl"), permitted);
  } catch {
    // The reservation stands, so the use is spent without happening: fail closed.
    return { permitted: false, reason: "The use couldn't be logged." };
  }
  const permit: Permit = Object.freeze({ schema: "r1-permit/1", authorization: record.id, useKey: key, at: now, protocolSha256: PROTOCOL.sha256 });
  permits.add(permit);
  return { permitted: true, permit };
}

/** Whether this is a permit this module minted. */
export const isPermit = (x: unknown): x is Permit => typeof x === "object" && x !== null && permits.has(x);

/** The reserved uses, for audit. */
export function reservedUses(stateDir: string): string[] {
  const uses = join(stateDir, "uses");
  return existsSync(uses) ? readdirSync(uses).map((f) => f.replace(/\.json$/, "")) : [];
}
