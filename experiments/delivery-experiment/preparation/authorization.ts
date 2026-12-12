// R1's execution authorization gate. The formal experiment runs only under an explicit owner authorization record: a
// file the owner keeps outside the repository checkout, naming this protocol version, a bounded scope and a window.
//
// - The production gate (productionGate) takes no caller-supplied input but the use: it derives the record's path, its
//   state folder, the repository root and the clock itself, from fixed locations (PRODUCTION_LOCATIONS). A caller can't
//   point it at another record or reset its reservation history by naming another folder.
// - It refuses everything until the owner binding of the execution authorization is configured (OWNER_BINDING). How a
//   record is proven to be the owner's can't be settled in code alone; it is an open decision for the owner (README).
// - Tests use testGate, a separate constructor with injected locations and clock. Its permits are marked as test
//   permits, and execution/seam.ts refuses them; no production module refers to it (test/r1-preparation.test.ts).
// - The gate reads the record itself, from the owner's file. Nothing passes it record text.
// - The first use retains a copy of the record in the gate's state folder. A record later read with other content
//   under the same id is refused, and so is every later use of that id.
// - The clock must be within the record's window, at or after its issue time and before its expiry, and never earlier
//   than a use already logged.
// - Each semantic use is reserved atomically by an exclusive-create file, named by a canonical use key built field by
//   field. A case attempt or a probe is used once, under any authorization, even with concurrent callers.
// - The reservation and the log entry each hold the full record, its scope and the use. A use whose reservation or log
//   entry can't be written durably doesn't happen.
// - A permit is bound to its authorization's window and consumed at use (consumePermit, through execution/seam.ts
//   requireAuthorized), in the same state folder: a probe permit covers exactly one probe run; a case-attempt permit
//   covers its four constituent tasks (each arm's preparer and receiver), each exactly once, recorded per task. A late
//   or repeated use is refused and logged.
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
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ARMS, type Arm, ASSIGNMENT, HARNESSES, type Harness, LIMITS, PROTOCOL, ROLES, type Role, THRESHOLDS } from "../protocol.ts";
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

/** One execution under a permit: a case attempt's task, or a probe's one run. */
export type Step = { kind: "task"; arm: Arm; role: Role } | { kind: "probe-run" };

export interface LogEntry {
  schema: "r1-authorization-use/3";
  /** permitted: a use reserved and its permit minted; consumed: one step executed under a permit. */
  outcome: "permitted" | "consumed" | "refused";
  at: number;
  /** The canonical use key, when the use was well formed. */
  useKey: string | null;
  /** The step's key, for a consumption or its refusal. */
  step: string | null;
  use: unknown;
  authorization: string | null;
  /** The full record as read, its digest and its scope: retained for audit with every use. */
  record: string | null;
  recordSha256: string | null;
  scope: ExecutionAuthorization["scope"] | null;
  reason?: string;
}

/** A permit: only a gate mints one, and only after the use was reserved and logged. It is valid only in its window. */
export interface Permit {
  readonly schema: "r1-permit/2";
  readonly authorization: string;
  readonly recordSha256: string;
  readonly useKey: string;
  readonly kind: Use["kind"];
  readonly at: number;
  /** The authorization's expiry: no step runs under the permit at or after it. */
  readonly expiresAt: number;
  readonly protocolSha256: string;
  /** Which gate minted it. Execution accepts only the production gate's. */
  readonly origin: "production" | "test";
}

/** A test gate's injected locations and clock. The production gate takes none of these. */
export interface TestGateConfig {
  recordPath: string;
  stateDir: string;
  repositoryRoot: string;
  clock: () => number;
}

/**
 * The production gate's fixed locations, derived here and nowhere else: the repository root from this module's own
 * place, and the owner's record and the gate's state in one folder under the user's home, outside the checkout.
 */
export const PRODUCTION_LOCATIONS: Readonly<{ repositoryRoot: string; recordPath: string; stateDir: string }> = (() => {
  const home = join(homedir(), ".agent-connector", "r1-authorization");
  return Object.freeze({
    repositoryRoot: fileURLToPath(new URL("../../../", import.meta.url)),
    recordPath: join(home, "authorization.json"),
    stateDir: join(home, "gate"),
  });
})();

/**
 * Owner binding of the execution authorization: to be decided by the owner before any genuine run. It is how the gate
 * establishes that a record is the owner's, which a path check alone can't. Until it is configured, the production
 * gate refuses every use. Nothing in this change configures it.
 */
export const OWNER_BINDING: null = null;
export const OWNER_BINDING_OPEN =
  "Owner binding of the execution authorization: to be decided by the owner before any genuine run. None is configured, so the gate refuses.";

/** An authorization lasts at most this long: a bounded window, not a standing permission. */
export const MAX_AUTHORIZATION_MS = 30 * 24 * 60 * 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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

/**
 * Whether a path is the checkout or inside it. Outside means the relative path climbs out by an exact ".." component,
 * or is absolute, as Windows gives for another drive. A name merely starting with "..", such as "..cache", is inside.
 */
export function insideCheckout(root: string, p: string): boolean {
  const rel = relative(resolve(root), resolve(p));
  if (isAbsolute(rel)) return false;
  return rel.split(/[\\/]/)[0] !== "..";
}
const inside = insideCheckout;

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
      if (e?.schema !== "r1-authorization-use/3") throw Error("Malformed authorization log.");
      return e;
    });
}

/** The canonical key of a step under a use; null when it doesn't belong to that kind of use. */
export function stepKey(kind: Use["kind"], step: unknown): string | null {
  if (!step || typeof step !== "object") return null;
  const s = step as Record<string, unknown>;
  if (kind === "case-attempt" && s.kind === "task" && exactKeys(s, ["kind", "arm", "role"]))
    return (ARMS as readonly unknown[]).includes(s.arm) && (ROLES as readonly unknown[]).includes(s.role) ? `task.${s.arm}.${s.role}` : null;
  if (kind === "probe" && s.kind === "probe-run" && exactKeys(s, ["kind"])) return "probe-run";
  return null;
}

type Decision = { permitted: true; permit: Permit } | { permitted: false; reason: string };
type Consumption = { consumed: true } | { consumed: false; reason: string };

const minted = new WeakMap<object, Gate>();
/**
 * Production provenance is module-private: a gate is a production gate only if productionGate() put it here, and only
 * productionGate() does. The class's constructor, reachable through any instance, makes test gates only.
 */
const productionGates = new WeakSet<Gate>();
const ownerBound = () => OWNER_BINDING !== null;

class Gate {
  readonly #recordPath: string;
  readonly #stateDir: string;
  readonly #repositoryRoot: string;
  readonly #clock: () => number;

  constructor(locations: { recordPath: string; stateDir: string; repositoryRoot: string }, clock: () => number) {
    this.#recordPath = locations.recordPath;
    this.#stateDir = locations.stateDir;
    this.#repositoryRoot = locations.repositoryRoot;
    this.#clock = clock;
  }

  get #origin(): Permit["origin"] {
    return productionGates.has(this) ? "production" : "test";
  }

  /** A production gate acts only under the configured owner binding; a test gate never mints a production permit. */
  get #bound(): boolean {
    return productionGates.has(this) ? ownerBound() : true;
  }

  #log(entry: LogEntry) {
    append(join(this.#stateDir, "log.jsonl"), entry);
  }

  /** Logs a refusal, only into the gate's own state folder, never into the checkout; the refusal stands either way. */
  #refusal(entry: LogEntry) {
    try {
      const owned = typeof this.#stateDir === "string" && isAbsolute(this.#stateDir) && !inside(this.#repositoryRoot, this.#stateDir);
      if (owned && existsSync(this.#stateDir)) this.#log(entry);
    } catch {}
  }

  #locationsOwned() {
    return [this.#recordPath, this.#stateDir].every((p) => typeof p === "string" && isAbsolute(p) && !inside(this.#repositoryRoot, p));
  }

  /**
   * Permits one use, or refuses it. A permitted use is reserved and logged durably before the permit is returned. A
   * refusal is logged too where the log can be written.
   */
  authorize(use: Use): Decision {
    const now = this.#clock();
    const key = useKey(use);
    let recordText: string | null = null;
    let record: ExecutionAuthorization | null = null;
    const entry = (outcome: LogEntry["outcome"], reason?: string): LogEntry => ({
      schema: "r1-authorization-use/3",
      outcome,
      at: now,
      useKey: key,
      step: null,
      use,
      authorization: record?.id ?? null,
      record: recordText,
      recordSha256: recordText === null ? null : sha256(recordText),
      scope: record?.scope ?? null,
      ...(reason ? { reason } : {}),
    });
    const refuse = (reason: string): Decision => {
      this.#refusal(entry("refused", reason));
      return { permitted: false, reason };
    };

    if (!this.#bound) return refuse(OWNER_BINDING_OPEN);
    if (!Number.isSafeInteger(now)) return refuse("The clock gives no time.");
    if (!this.#locationsOwned()) return refuse("The record and the gate's state must be the owner's, outside the repository checkout.");
    if (!existsSync(this.#stateDir)) return refuse("The gate's state folder doesn't exist.");
    try {
      recordText = readFileSync(this.#recordPath, "utf8");
    } catch {
      return refuse("No authorization record.");
    }
    const parsed = parse(recordText);
    if (typeof parsed === "string") return refuse(parsed);
    record = parsed;
    if (key === null) return refuse("The use is malformed.");

    let log: LogEntry[];
    try {
      log = readLog(this.#stateDir);
    } catch {
      return refuse("The authorization log can't be read.");
    }
    // The clock: within the record's window, the record not issued in the future, and never behind a logged use.
    if (now < record.issuedAt) return refuse("The authorization is issued in the future, or the clock is behind it.");
    if (now >= record.expiresAt) return refuse("The authorization has expired.");
    if (log.some((e) => e.at > now)) return refuse("The clock is behind a use already logged.");

    // The record is retained on first use; any other content under this id is refused, then and from then on.
    const records = join(this.#stateDir, "records");
    const uses = join(this.#stateDir, "uses");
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
      this.#log(permitted);
    } catch {
      // The reservation stands, so the use is spent without happening: fail closed.
      return { permitted: false, reason: "The use couldn't be logged." };
    }
    const permit: Permit = Object.freeze({
      schema: "r1-permit/2",
      authorization: record.id,
      recordSha256: sha256(recordText),
      useKey: key,
      kind: use.kind,
      at: now,
      expiresAt: record.expiresAt,
      protocolSha256: PROTOCOL.sha256,
      origin: this.#origin,
    });
    minted.set(permit, this);
    return { permitted: true, permit };
  }

  /**
   * Consumes one step under a permit this gate minted: in the permit's window, and at most once, by an exclusive-create
   * record beside the use's reservation. A late, repeated or foreign step is refused and logged.
   */
  consume(permit: Permit, step: Step): Consumption {
    const now = this.#clock();
    const own = minted.get(permit) === this;
    const sKey = own ? stepKey(permit.kind, step) : null;
    const entry = (outcome: LogEntry["outcome"], reason?: string): LogEntry => ({
      schema: "r1-authorization-use/3",
      outcome,
      at: now,
      useKey: own ? permit.useKey : null,
      step: sKey,
      use: null,
      authorization: own ? permit.authorization : null,
      record: null,
      recordSha256: own ? permit.recordSha256 : null,
      scope: null,
      ...(reason ? { reason } : {}),
    });
    const refuse = (reason: string): Consumption => {
      this.#refusal(entry("refused", reason));
      return { consumed: false, reason };
    };
    if (!this.#bound) return refuse(OWNER_BINDING_OPEN);
    if (!own) return refuse("The permit wasn't minted by this gate.");
    if (sKey === null) return refuse("The step doesn't belong to the permit's use.");
    if (!Number.isSafeInteger(now)) return refuse("The clock gives no time.");
    if (now < permit.at) return refuse("The clock is behind the permit.");
    if (now >= permit.expiresAt) return refuse("The authorization has expired: the permit can't be used.");
    if (!this.#locationsOwned() || !existsSync(this.#stateDir)) return refuse("The gate's state folder isn't available.");
    if (existsSync(join(this.#stateDir, "records", `${permit.authorization}.changed`))) return refuse("The authorization record changed after it was first used.");
    let log: LogEntry[];
    try {
      log = readLog(this.#stateDir);
    } catch {
      return refuse("The authorization log can't be read.");
    }
    if (log.some((e) => e.at > now)) return refuse("The clock is behind a use already logged.");
    const done = entry("consumed");
    try {
      const dir = join(this.#stateDir, "consumed");
      mkdirSync(dir, { recursive: true });
      createExclusive(join(dir, `${permit.useKey}.${sKey}.json`), JSON.stringify(done));
    } catch (e) {
      return refuse((e as NodeJS.ErrnoException).code === "EEXIST" ? "Already consumed: each step runs once." : "The step couldn't be recorded.");
    }
    try {
      this.#log(done);
    } catch {
      return { consumed: false, reason: "The step couldn't be logged." };
    }
    return { consumed: true };
  }
}

export type AuthorizationGate = Pick<Gate, "authorize" | "consume">;

/**
 * The gate a genuine run uses: fixed locations, the system clock, and the owner binding. It refuses every use while the
 * owner binding is open.
 */
export function productionGate(): AuthorizationGate {
  const gate = new Gate(PRODUCTION_LOCATIONS, Date.now);
  productionGates.add(gate);
  return gate;
}

/**
 * Test-only: a gate with injected locations and clock, for synthetic tests. Its permits are test permits, which
 * execution refuses. No production module refers to this constructor.
 */
export function testGate(config: TestGateConfig): AuthorizationGate {
  return new Gate(config, config.clock);
}

/**
 * Whether a permit may authorize genuine execution: minted by a gate productionGate() created, under the configured
 * owner binding. Checked again at execution, not only at issuance.
 */
export function isProductionPermit(permit: unknown): boolean {
  const gate = isPermit(permit) ? minted.get(permit) : undefined;
  return !!gate && productionGates.has(gate) && ownerBound() && (permit as Permit).origin === "production";
}

/** Consumes one step under a permit, through the gate that minted it. */
export function consumePermit(permit: Permit, step: Step): Consumption {
  const gate = isPermit(permit) ? minted.get(permit) : undefined;
  return gate ? gate.consume(permit, step) : { consumed: false, reason: "The permit wasn't minted by a gate." };
}

/** Whether this is a permit a gate minted, unchanged. */
export const isPermit = (x: unknown): x is Permit => typeof x === "object" && x !== null && minted.has(x);

/** The reserved uses, for audit. */
export function reservedUses(stateDir: string): string[] {
  const uses = join(stateDir, "uses");
  return existsSync(uses) ? readdirSync(uses).map((f) => f.replace(/\.json$/, "")) : [];
}

/** The consumed steps, for audit: use key and step key. */
export function consumedSteps(stateDir: string): string[] {
  const dir = join(stateDir, "consumed");
  return existsSync(dir) ? readdirSync(dir).map((f) => f.replace(/\.json$/, "")) : [];
}
