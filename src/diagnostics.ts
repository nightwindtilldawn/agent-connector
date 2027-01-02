// Operational evidence only. An adapter can test a signed-out contract.
// No result here supplies consent, account facts or a dispatch capability.
import { createHash, randomUUID } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, realpathSync } from "node:fs";
import { constants } from "node:os";
import { pathToFileURL } from "node:url";
import { SCHEMA_VERSION, supportedVersion } from "./migrations.ts";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "./config.ts";
import type { Db } from "./db.ts";
import { profileQuery, type ExecutionProfileDescriptor } from "./execution-profile.ts";
import { Registry, type Query } from "./registry/registry.ts";
import { writeTransaction } from "./transaction.ts";
import { z } from "zod";

// Operator checks must share the engine's installation history. Never
// create or migrate a ledger here or fall back to a disposable version floor.
export async function withDiagnosticLedger<T>(use: (db: Db) => Promise<T>) {
  const path = join(config.dataDir, "ledger.db");
  // Refuse a runtime that treats SQLite URI filenames as literal paths.
  // This read-only probe cannot create a file on an unsupported build.
  const probe = new DatabaseSync("file::memory:?mode=memory", { readOnly: true });
  try {
    if (probe.prepare("PRAGMA database_list").get()?.file !== "") throw Error("SQLite URI open unavailable.");
  } finally {
    probe.close();
  }
  const target = realpathSync.native(path);
  const before = lstatSync(path, { bigint: true });
  if (!before.isFile() || !before.ino || before.size < 100n) throw Error("No current ledger.");
  const unchanged = (file: typeof before) => file.isFile() && before.dev === file.dev && before.ino === file.ino && before.birthtimeNs === file.birthtimeNs;
  const uri = pathToFileURL(target);
  uri.searchParams.set("mode", "rw");
  const db = new DatabaseSync(uri.href, { open: false });
  // Keep the original identity alive across open. No deletion, repair,
  // migration or disposable fallback if the named file changed.
  const fd = openSync(path, "r");
  try {
    if (!unchanged(fstatSync(fd, { bigint: true }))) throw Error("Changed ledger.");
    db.open();
    try {
      if (realpathSync.native(path) !== target || !unchanged(lstatSync(path, { bigint: true }))) throw Error("Changed ledger.");
      // Confirm schema and write availability without keeping a transaction
      // across the operator callback or touching operational rows.
      db.exec("BEGIN IMMEDIATE");
      try {
        if (db.prepare("PRAGMA user_version").get()?.user_version !== SCHEMA_VERSION) throw Error("Incompatible ledger.");
        // The number alone doesn't say whose ledger it is: one another line of development made is left as it is.
        supportedVersion(db);
        db.prepare("SELECT seq, subject, field, source_id, confirmed_at, valid_until FROM registry_observation LIMIT 0").all();
      } finally {
        db.exec("ROLLBACK");
      }
      return await use(db);
    } finally {
      db.close();
    }
  } finally {
    closeSync(fd);
  }
}

// This is deliberately narrower than ProfileOperation. Discovery and
// staging cannot publish any execution, billing, Memory or trust result.
const passiveOperations = ["image-x64", "stage-integrity"] as const;
const diagnosticOperations = [...passiveOperations, "isolated-version", "account-status", "quota-read"] as const;
export type DiagnosticOperation = (typeof diagnosticOperations)[number];
export interface DiagnosticCheck {
  operation: DiagnosticOperation;
  contract: string;
  // Call again after each await and at the point of every client launch.
  run(valid: () => boolean, lease: string): Promise<boolean>;
}
export interface DiagnosticCandidate {
  profile: ExecutionProfileDescriptor;
  current(): boolean;
  checks: readonly DiagnosticCheck[];
}
const lifetime = 7 * 86400000;
const leaseMs = 120000;
const reader = { kind: "reader", id: "installation/1" } as const;
const digest = (...parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const producer = (op: DiagnosticOperation) => "isolated/" + op + "/1";
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const inventorySchema = z.strictObject({
  version: z.string(),
  build: hash,
  fingerprint: z.union([hash, z.literal("")]),
  generation: z.uuid(),
  contracts: z.partialRecord(z.enum(diagnosticOperations), z.strictObject({ key: hash, epoch: z.uuid() })).optional(),
  lease: z.uuid().optional(),
  until: z.number().int().positive().optional(),
});
type Inventory = z.infer<typeof inventorySchema>;

export function installationQuery(d: Pick<ExecutionProfileDescriptor, "provider" | "harness" | "installation">): Query {
  return { kind: "installation", subject: digest(d.provider, d.harness, d.installation), field: "installation", scope: { harness: d.harness } };
}

export function diagnosticQuery(d: ExecutionProfileDescriptor, generation: string, check: DiagnosticCheck) {
  if (!diagnosticOperations.includes(check.operation) || !check.contract.trim()) throw Error("Unsupported diagnostic.");
  return profileQuery(
    { ...d, installationIdentity: digest(d.installationIdentity, generation), configuration: digest(d.configuration, check.contract) },
    check.operation,
  );
}

// Automatic checks still require ordered numeric versions. Only an explicit
// isolated command may report a prerelease or a hexadecimal build label.
export const numericVersion = /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2,3}$/;
function release(value: string, isolated: boolean) {
  const suffix = isolated ? /^(\d+\.\d+\.\d+)(?:-([a-z]{1,16})\.(\d+(?:\.\d+)?)|\+[a-f0-9]{1,40})$/.exec(value) : null;
  const core = suffix?.[1] ?? value;
  if (!numericVersion.test(core)) throw Error("Unrecognized version.");
  const sequence = suffix?.[3]?.split(".") ?? [];
  if (sequence.some((n) => !/^(?:0|[1-9]\d{0,8})$/.test(n))) throw Error("Unrecognized prerelease.");
  return { core: core.split(".").map(Number), tag: suffix?.[2], sequence: sequence.map(Number) };
}

function compare(version: string, previous: string, isolated: boolean) {
  const a = release(version, isolated),
    b = release(previous, isolated);
  for (let i = 0; i < 4; i++) if ((a.core[i] ?? 0) !== (b.core[i] ?? 0)) return (a.core[i] ?? 0) - (b.core[i] ?? 0);
  if (!a.tag || !b.tag) return Number(!!b.tag) - Number(!!a.tag);
  if (a.tag !== b.tag) throw Error("Incomparable prerelease channels.");
  for (let i = 0; i < Math.min(a.sequence.length, b.sequence.length); i++) if (a.sequence[i] !== b.sequence[i]) return a.sequence[i] - b.sequence[i];
  return a.sequence.length - b.sequence.length;
}

export class DiagnosticLifecycle {
  private readonly registry: Registry;
  private readonly db: Db;
  private readonly now: () => number;
  constructor(db: Db, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
    this.registry = new Registry(db, { now });
  }
  private atomic<T>(work: () => T) {
    return writeTransaction(this.db, work);
  }

  private inventory(q: Query): Inventory | undefined {
    const r = this.registry.resolve(q);
    if (r.status === "unknown" && !r.expired) return;
    const last = this.registry.history(q).at(-1);
    if (
      r.status !== "resolved" ||
      r.seqs.length !== 1 ||
      !last ||
      r.seqs[0] !== last.seq ||
      last.source.id !== reader.id ||
      last.confirmedAt > this.now() ||
      last.validUntil !== null
    )
      throw Error("Unverified inventory.");
    const entry = inventorySchema.parse(JSON.parse(String(r.value)));
    if (!!entry.lease !== !!entry.until) throw Error("Malformed check lease.");
    return entry;
  }
  private save(q: Query, record: Inventory) {
    this.registry.observe({ ...q, value: JSON.stringify(inventorySchema.parse(record)), source: reader });
  }
  // Removal or failed signature verification also breaks continuity. Preserve
  // the high water mark so reinstalling an old image cannot bypass rollback.
  invalidate(q: Query, expected?: number) {
    this.atomic(() => {
      if (expected !== undefined && this.registry.history(q).at(-1)?.seq !== expected) return;
      const old = this.inventory(q);
      if (old?.fingerprint) this.save(q, { version: old.version, build: old.build, fingerprint: "", generation: randomUUID() });
    });
  }

  // A delayed discovery failure must never retire a newer installation or
  // cancel another process's check lease.
  onDiscoveryFailure(q: Query) {
    const seq = this.registry.history(q).at(-1)?.seq;
    return () => {
      if (seq !== undefined) this.invalidate(q, seq);
    };
  }

  private state(q: Query, check: DiagnosticCheck) {
    const { operation } = check;
    const result = this.registry.resolve(q);
    const rows = this.registry.history(q);
    const row = rows.at(-1);
    // A second producer cannot silently renew or resurrect this producer's pass.
    if (rows.some((r) => r.source.id !== producer(operation) || r.source.kind !== "qualification")) return "blocked";
    if (!row) return "missing";
    if (
      row.value !== true ||
      row.source.locator !== "isolated/" + digest(check.contract) ||
      row.confirmedAt > this.now() ||
      row.fetchedAt !== row.confirmedAt ||
      row.validUntil !== row.fetchedAt + lifetime ||
      row.evidence !== digest(q.subject, operation, row.fetchedAt, true)
    )
      return "blocked";
    if (row.validUntil <= this.now()) return "missing";
    return result.status === "resolved" &&
      result.value === true &&
      result.basis === "authoritative" &&
      !result.stale &&
      !result.expired &&
      !result.others.length &&
      result.seqs.length === 1 &&
      result.seqs[0] === row.seq
      ? "verified"
      : "blocked";
  }

  async refresh(candidate: DiagnosticCandidate) {
    return this.qualify(candidate);
  }

  // The version itself is unknown until the isolated command exits. Reserve
  // its slot before launch and retire any previous answer, including on error.
  async version(profile: ExecutionProfileDescriptor, contract: string, current: () => boolean, read: (valid: () => boolean) => Promise<string>) {
    if (!profile.harness.endsWith("/version") || !contract.trim() || !hash.safeParse(profile.build).success) throw Error("Invalid version check.");
    const slot = installationQuery(profile);
    const lease = randomUUID();
    this.atomic(() => {
      const old = this.inventory(slot);
      if (!current() || (old?.until ?? 0) > this.now()) throw Error("Version check unavailable.");
      this.save(slot, {
        version: old?.version ?? "unreported",
        build: old?.build ?? profile.build,
        fingerprint: "",
        generation: randomUUID(),
        lease,
        until: this.now() + leaseMs,
      });
    });
    const valid = () => {
      const state = this.inventory(slot);
      return current() && state?.lease === lease && (state.until ?? 0) > this.now();
    };
    try {
      if (!valid()) throw Error("Version check revoked.");
      const version = await read(valid);
      if (!valid()) throw Error("Version check superseded.");
      const verified = await this.qualify(
        { profile: { ...profile, harnessVersion: version }, current, checks: [{ operation: "isolated-version", contract, run: async () => current() }] },
        lease,
      );
      if (!verified("isolated-version")) throw Error("Unknown isolated version.");
      return version;
    } finally {
      this.atomic(() => {
        const row = this.inventory(slot);
        if (row?.lease === lease) this.save(slot, { ...row, lease: undefined, until: undefined });
      });
    }
  }

  private async qualify(candidate: DiagnosticCandidate, reserved?: string) {
    const { current } = candidate;
    const d = Object.freeze({ ...candidate.profile });
    const checks = candidate.checks.map((check) => Object.freeze({ ...check }));
    if (
      !checks.length ||
      new Set(checks.map((c) => c.operation)).size !== checks.length ||
      !/^[a-f0-9]{64}$/.test(d.build) ||
      Object.values(d).some((s) => typeof s !== "string" || !s.trim())
    )
      throw Error("Invalid installation.");
    // Signed binaries without version resources can prove file properties.
    // Only passive checks may use unordered releases. The digest and file
    // generation are still mandatory and cannot qualify native commands.
    const passive = checks.every((c) => passiveOperations.some((op) => op === c.operation));
    if (!!reserved !== d.harness.endsWith("/version") || checks.some((c) => (c.operation === "isolated-version") !== !!reserved))
      throw Error("Invalid operation scope.");
    if (passive !== d.harness.endsWith("/image") || (!passive && checks.some((c) => passiveOperations.some((op) => op === c.operation))))
      throw Error("Invalid check scope.");
    if (!passive || d.harnessVersion !== "unreported") release(d.harnessVersion, !!reserved);
    const slot = installationQuery(d);
    const fingerprint = digest(d.installationIdentity, d.build, d.harnessVersion);
    const session = this.atomic(() => {
      if (!current()) throw Error("Installation changed.");
      const old = this.inventory(slot);
      if (reserved && (old?.lease !== reserved || (old.until ?? 0) <= this.now())) throw Error("Expired version reservation.");
      // A previously observed image cannot become a newer release just by
      // changing its output, even after intermediate upgrades or a restart.
      if (
        reserved &&
        this.registry.history(slot).some((row) => {
          if (row.source.id !== reader.id) return false;
          const prior = inventorySchema.parse(JSON.parse(String(row.value)));
          return prior.fingerprint && prior.build === d.build && prior.version !== d.harnessVersion;
        })
      )
        return;
      if (old && !passive && (!reserved || old.version !== "unreported")) {
        const order = compare(d.harnessVersion, old.version, !!reserved);
        // A changed label cannot order a repack or contradict the same bytes.
        const changedLabel = !!reserved && d.harnessVersion !== old.version;
        if (order < 0 || (order === 0 && (d.build !== old.build || changedLabel)) || (order !== 0 && d.build === old.build)) {
          if (old.fingerprint) this.save(slot, { version: old.version, build: old.build, generation: randomUUID(), fingerprint: "" });
          return;
        }
      }
      const record: Inventory = old?.fingerprint === fingerprint ? old : { version: d.harnessVersion, build: d.build, generation: randomUUID(), fingerprint };
      if (record.lease && (record.until ?? 0) > this.now()) throw Error("Check in progress.");
      const contracts: NonNullable<Inventory["contracts"]> = {};
      const queries = checks.map((check) => {
        const key = digest(d.configuration, d.executionEnvironment, d.destination, d.disclosure, d.id, check.contract);
        const previous = record.contracts?.[check.operation];
        const epoch = previous?.key === key ? previous.epoch : randomUUID();
        contracts[check.operation] = { key, epoch };
        return { check, epoch, q: diagnosticQuery(d, digest(record.generation, epoch), check) };
      });
      const changed = JSON.stringify(record.contracts) !== JSON.stringify(contracts);
      const pending = queries.filter(({ q, check }) => this.state(q, check) === "missing");
      const lease = pending.length ? randomUUID() : undefined;
      if (lease || record.lease || record !== old || changed) this.save(slot, { ...record, contracts, lease, until: lease ? this.now() + leaseMs : undefined });
      return { record, queries, pending, lease };
    });
    if (!session) throw Error("Downgrade or changed release requires review.");
    const { record, queries, pending, lease } = session;
    const live = () => {
      const row = this.inventory(slot);
      return current() && row?.generation === record.generation && row.fingerprint === fingerprint;
    };
    if (lease) {
      try {
        for (const { check, q } of pending) {
          const valid = () => {
            const slotNow = this.inventory(slot);
            return live() && slotNow?.lease === lease && (slotNow.until ?? 0) > this.now() && this.state(q, check) === "missing";
          };
          if (!valid()) throw Error("Check superseded.");
          const passed = await check.run(valid, lease);
          this.atomic(() => {
            if (!valid()) throw Error("Evidence changed.");
            const at = this.now();
            this.registry.observe({
              ...q,
              value: passed === true,
              source: { kind: "qualification", id: producer(check.operation), locator: "isolated/" + digest(check.contract) },
              fetchedAt: at,
              validUntil: at + lifetime,
              evidence: digest(q.subject, check.operation, at, passed === true),
            });
          });
        }
      } finally {
        this.atomic(() => {
          const row = this.inventory(slot);
          if (row?.lease === lease) this.save(slot, { ...row, lease: undefined, until: undefined });
        });
      }
    }
    return Object.assign(
      (op: DiagnosticOperation) => {
        const entry = queries.find((e) => e.check.operation === op);
        return !!entry && live() && this.inventory(slot)?.contracts?.[op]?.epoch === entry.epoch && this.state(entry.q, entry.check) === "verified";
      },
      { generation: record.generation },
    );
  }
}

// The only reasons the log may give: what a watched check throws itself. Any
// other error may carry a path, a command or its output. Add a new reason here.
const publicReasons = new Set([
  "Changed image.",
  "Changed installation.",
  "Changed native directory.",
  "Changed temporary directory.",
  "Check cleanup unconfirmed.",
  "Check in progress.",
  "Check superseded.",
  "Check withdrawn before launch.",
  "Diagnostic lease withdrawn.",
  "Downgrade or changed release requires review.",
  "Evidence changed.",
  "Image verification unavailable.",
  "Installation changed.",
  "Invalid check scope.",
  "Invalid installation.",
  "Invalid operation scope.",
  "Isolated check unavailable.",
  "Malformed check lease.",
  "Missing or redirected installation.",
  "Native installation unavailable.",
  "Unconfirmed check shutdown.",
  "Unqualified native directory.",
  "Unrecognized version.",
  "Unsupported check argument.",
  "Unsupported diagnostic.",
  "Unverified installation.",
  "Unverified inventory.",
]);
const publicCodes = new Set([...Object.keys(constants.errno), "ERR_SQLITE_ERROR"]);
function failureReason(error: unknown) {
  const { message = "", code = "" } = error instanceof Error ? (error as NodeJS.ErrnoException) : {};
  if (publicReasons.has(message)) return message;
  return publicCodes.has(code) ? `Unexpected failure (${code}).` : "Unexpected failure.";
}

// The inexpensive poll only hints at changes. Always verify the actual image before use.
export function watchDiagnostics(
  db: Db,
  slot: Query,
  identity: (signal: AbortSignal) => string | undefined | Promise<string | undefined>,
  refresh: (signal: AbortSignal) => Promise<void>,
  mode: "enrolled" | "passive" = "enrolled",
  name = slot.scope?.harness ?? "an unnamed client",
) {
  const registry = new Registry(db);
  const controller = new AbortController();
  const { signal } = controller;

  let last: string | undefined;
  let next = 0;
  let running: Promise<void> | undefined;
  function poll() {
    if (running || signal.aborted) return;
    running = (async () => {
      if (mode === "enrolled" && registry.resolve(slot).status !== "resolved") return;
      const observation = identity(signal);
      const file = typeof observation === "string" || observation === undefined ? observation : await observation;
      if (signal.aborted) return;
      if (mode === "passive" && !file && registry.resolve(slot).status === "unknown") return;
      if (last === file && Date.now() < next) return;
      last = file;
      next = Date.now() + 15 * 60000;
      await refresh(signal);
    })()
      .catch((error) => {
        if (signal.aborted) return;
        console.error(
          `[diagnostics] Offline verification unavailable for ${name} (${mode} check): ${failureReason(error)} Check the installation and review changed builds.`,
        );
      })
      .finally(() => {
        running = undefined;
      });
  }
  const interval = setInterval(poll, 60000);
  interval.unref();
  poll();
  return async () => {
    clearInterval(interval);
    controller.abort();
    await running;
  };
}
