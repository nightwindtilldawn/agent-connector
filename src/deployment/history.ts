// The deployment history (ADR 0010, decisions 7 to 9): which version this installation ran and when, who had it moved
// there and on whose word, and what every deployment and restoration did, step by step. It is a small SQLite file of its
// own beside the ledger, because a restoration replaces the ledger. Rows are added, and finished ones never change.
//
// Two programs write it: the engine, which records its own runs, and the command that carries a plan out
// (src/deployment/run.ts), which records each step before and after it. This folder uses nothing but Node, so that the
// command can run from a copy while the installation's own code is replaced.
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

export const HISTORY_FILE = "deployments.db";
const VERSION = 1;

/** A version of the application: a commit, and the ledger schema its code writes. Null: not known. */
export interface Version {
  commit: string | null;
  tree: string | null;
  branch: string | null;
  schema: number | null;
}
/** Who had it done. `unknown` is an answer: nobody recorded it, and it is never worked out from other signs. */
export type By = { kind: "session"; session: string } | { kind: "owner" } | { kind: "unknown" };
/** On whose word. */
export type Authorization =
  | { kind: "approved"; request: string; digest: string; at: number }
  /** What the owner said of it afterwards, as their statement. */
  | { kind: "stated"; words: string; at: number }
  | { kind: "none" }
  | { kind: "unknown" };
export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}
export type DeploymentKind = "first" | "deployment" | "restoration" | "outside";
/**
 * `running`: a command is carrying it out, or was stopped while it did. `done`: the version runs and its checks passed.
 * `failed`: it runs, or should, and a check failed. `undone`: taken back before it had any effect.
 */
export type DeploymentState = "running" | "done" | "failed" | "undone" | "seen";
export interface Deployment {
  id: string;
  kind: DeploymentKind;
  state: DeploymentState;
  /** The installation's folder. */
  folder: string;
  from: Version;
  to: Version;
  by: By;
  authorization: Authorization;
  pulls: Array<{ number: number | null; title: string; commit: string }>;
  checkpoint: string | null;
  /** The deployment a restoration takes back. */
  restores: string | null;
  plan: string | null;
  checksBefore: Check[];
  checksAfter: Check[];
  startedAt: number;
  /** When the engine was stopped and when it answered again. For one seen from outside: last seen, and seen again. */
  downFrom: number | null;
  downTo: number | null;
  endedAt: number | null;
  detail: string | null;
  steps: Array<{ step: string; state: "begun" | "done" | "failed"; at: number; detail: string | null }>;
}
export interface Plan {
  id: string;
  digest: string;
  kind: "deployment" | "restoration";
  by: By;
  body: Record<string, unknown>;
  at: number;
}
export interface Checkpoint {
  id: string;
  folder: string;
  version: Version;
  /** Of its manifest, which names the digest of every file in it. */
  digest: string;
  bytes: number;
  files: number;
  at: number;
  verifiedAt: number | null;
  /** Why it can't be used, as the last verification found, or null. */
  problem: string | null;
}

type Row = Record<string, unknown>;
const json = (v: unknown) => JSON.stringify(v);
export const digestOf = (v: unknown) => createHash("sha256").update(canonical(v)).digest("hex");
/** The same text for the same value, whatever the order of its keys. */
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .filter((k) => (v as Row)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Row)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

const SCHEMA = `
  CREATE TABLE runs ( -- one start of the engine
    id TEXT PRIMARY KEY, pid INTEGER NOT NULL, folder TEXT NOT NULL, commit_id TEXT, tree TEXT, branch TEXT, schema INTEGER, changed INTEGER NOT NULL,
    started_at INTEGER NOT NULL, seen_at INTEGER NOT NULL, ended_at INTEGER
  ) WITHOUT ROWID;
  CREATE INDEX runs_started ON runs(started_at);
  CREATE TABLE plans (
    id TEXT PRIMARY KEY, digest TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('deployment', 'restoration')), by TEXT NOT NULL, body TEXT NOT NULL, at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TRIGGER plans_fixed BEFORE UPDATE ON plans BEGIN SELECT RAISE(ABORT, 'A plan never changes.'); END;
  CREATE TABLE checkpoints (
    id TEXT PRIMARY KEY, folder TEXT NOT NULL, version TEXT NOT NULL, digest TEXT NOT NULL, bytes INTEGER NOT NULL, files INTEGER NOT NULL,
    at INTEGER NOT NULL, verified_at INTEGER, problem TEXT
  ) WITHOUT ROWID;
  CREATE TABLE deployments (
    n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, kind TEXT NOT NULL CHECK (kind IN ('first', 'deployment', 'restoration', 'outside')),
    state TEXT NOT NULL CHECK (state IN ('running', 'done', 'failed', 'undone', 'seen')), folder TEXT NOT NULL,
    was TEXT NOT NULL, becomes TEXT NOT NULL, by TEXT NOT NULL, authorization TEXT NOT NULL, pulls TEXT NOT NULL DEFAULT '[]',
    checkpoint TEXT REFERENCES checkpoints(id), restores TEXT, plan TEXT REFERENCES plans(id), request TEXT,
    checks_before TEXT NOT NULL DEFAULT '[]', checks_after TEXT NOT NULL DEFAULT '[]',
    started_at INTEGER NOT NULL, down_from INTEGER, down_to INTEGER, ended_at INTEGER, detail TEXT,
    CHECK ((state = 'running') = (ended_at IS NULL)),
    CHECK (kind NOT IN ('deployment', 'restoration') OR request IS NOT NULL) -- none is carried out without an approval
  );
  CREATE UNIQUE INDEX deployments_one ON deployments(state) WHERE state = 'running';
  CREATE TRIGGER deployments_final BEFORE UPDATE ON deployments WHEN OLD.ended_at IS NOT NULL BEGIN SELECT RAISE(ABORT, 'A finished deployment never changes.'); END;
  CREATE TRIGGER deployments_kept BEFORE DELETE ON deployments BEGIN SELECT RAISE(ABORT, 'The history is kept.'); END;
  CREATE TABLE steps (
    deployment TEXT NOT NULL REFERENCES deployments(id), n INTEGER NOT NULL, step TEXT NOT NULL, state TEXT NOT NULL CHECK (state IN ('begun', 'done', 'failed')),
    at INTEGER NOT NULL, detail TEXT, PRIMARY KEY (deployment, n)
  ) WITHOUT ROWID;
  CREATE TRIGGER steps_fixed BEFORE UPDATE ON steps BEGIN SELECT RAISE(ABORT, 'A recorded step never changes.'); END;
  CREATE TRIGGER steps_kept BEFORE DELETE ON steps BEGIN SELECT RAISE(ABORT, 'A recorded step is kept.'); END;
  CREATE TABLE approvals ( -- each is used once, also where the ledger it was given in is replaced by an earlier one
    request TEXT PRIMARY KEY, deployment TEXT NOT NULL REFERENCES deployments(id), plan TEXT NOT NULL REFERENCES plans(id), at INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE TRIGGER approvals_fixed BEFORE UPDATE ON approvals BEGIN SELECT RAISE(ABORT, 'A used approval never changes.'); END;
  CREATE TRIGGER approvals_kept BEFORE DELETE ON approvals BEGIN SELECT RAISE(ABORT, 'A used approval is kept.'); END;
  CREATE TABLE statements ( -- what the owner said afterwards of one nobody recorded
    deployment TEXT NOT NULL REFERENCES deployments(id), at INTEGER NOT NULL, by TEXT NOT NULL, words TEXT NOT NULL, PRIMARY KEY (deployment, at)
  ) WITHOUT ROWID;
`;

const same = (a: Version, b: Version) => a.commit === b.commit;

export class DeploymentHistory {
  private readonly db: DatabaseSync;
  private readonly clock: () => number;
  readonly file: string;

  constructor(dataDir: string, clock: () => number = Date.now) {
    this.clock = clock;
    this.file = join(dataDir, HISTORY_FILE);
    this.db = new DatabaseSync(this.file, { timeout: 10_000 });
    try {
      // One plain file, whole after every commit: two programs share it, and it is copied into each checkpoint.
      this.db.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON");
      this.write(() => {
        const version = Number(this.db.prepare("PRAGMA user_version").get()?.user_version);
        if (version > VERSION) throw new Error("The deployment history was written by a newer Agent Connector.");
        if (version === 0) this.db.exec(`${SCHEMA} PRAGMA user_version = ${VERSION}`);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  /** Whether this data folder has a history yet: looking never makes one. */
  static exists(dataDir: string): boolean {
    return existsSync(join(dataDir, HISTORY_FILE));
  }
  close(): void {
    if (this.db.isOpen) this.db.close();
  }
  private write<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.db.isTransaction) this.db.exec("ROLLBACK");
      throw error;
    }
  }

  // ---- the engine's own runs ----

  /**
   * The engine started, on this version. Where that isn't the version on record and no command put it there, somebody
   * moved the installation: that is recorded, with what can be seen of it, and with nobody's name.
   */
  started(run: { pid: number; folder: string; version: Version; changed: boolean; movedAt?: number | null }): { run: string; outside: Deployment | null } {
    return this.write(() => {
      const now = this.clock();
      const last = this.last();
      const before = this.db.prepare("SELECT max(seen_at) AS at FROM runs").get()?.at as number | null;
      const id = `er-${randomUUID().slice(0, 12)}`;
      const v = run.version;
      this.db
        .prepare("INSERT INTO runs (id, pid, folder, commit_id, tree, branch, schema, changed, started_at, seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, run.pid, run.folder, v.commit, v.tree, v.branch, v.schema, Number(run.changed), now, now);
      // A command is at work: it says itself what it did. And without a commit there is nothing to compare.
      if (this.running() || v.commit === null || (last && same(last.to, v))) return { run: id, outside: null };
      const kind = last ? "outside" : "first";
      const detail = run.movedAt ? `Git's own log of the folder says it was moved at ${new Date(run.movedAt).toISOString()}.` : null;
      const row = this.insert({
        ...{ kind, state: "seen", folder: run.folder, from: last?.to ?? UNKNOWN, to: v, by: { kind: "unknown" }, authorization: { kind: "unknown" } },
        ...{ startedAt: run.movedAt ?? now, downFrom: last ? before : null, downTo: last ? now : null, endedAt: now, detail },
      });
      return { run: id, outside: row };
    });
  }
  /** The latest start, which is this one's where the engine asks. */
  lastRun(): { pid: number; folder: string; version: Version; changed: boolean; startedAt: number } | null {
    const r = this.db.prepare("SELECT * FROM runs ORDER BY started_at DESC, seen_at DESC LIMIT 1").get() as Row | undefined;
    if (!r) return null;
    const version = { commit: r.commit_id, tree: r.tree, branch: r.branch, schema: r.schema } as Version;
    return { pid: Number(r.pid), folder: String(r.folder), version, changed: !!r.changed, startedAt: Number(r.started_at) };
  }
  /** The engine still runs. This is what an outage nobody recorded is measured by. */
  seen(run: string): void {
    this.db.prepare("UPDATE runs SET seen_at = ? WHERE id = ? AND ended_at IS NULL").run(this.clock(), run);
  }
  stopped(run: string): void {
    this.db.prepare("UPDATE runs SET seen_at = ?, ended_at = ? WHERE id = ? AND ended_at IS NULL").run(this.clock(), this.clock(), run);
  }

  // ---- plans ----

  /** Keeps a plan. The digest is of everything it says, so an approval of it can't be used for another. */
  plan(kind: Plan["kind"], by: By, body: Record<string, unknown>): Plan {
    const id = randomUUID();
    const digest = digestOf({ id, kind, body });
    this.db.prepare("INSERT INTO plans (id, digest, kind, by, body, at) VALUES (?, ?, ?, ?, ?, ?)").run(id, digest, kind, json(by), json(body), this.clock());
    return this.planned(id)!;
  }
  planned(idOrDigest: string): Plan | null {
    const r = this.db.prepare("SELECT * FROM plans WHERE id = ? OR digest = ?").get(idOrDigest, idOrDigest) as Row | undefined;
    if (!r) return null;
    const plan = {
      id: String(r.id),
      digest: String(r.digest),
      kind: r.kind as Plan["kind"],
      by: JSON.parse(String(r.by)),
      body: JSON.parse(String(r.body)),
      at: Number(r.at),
    };
    return digestOf({ id: plan.id, kind: plan.kind, body: plan.body }) === plan.digest ? plan : null;
  }

  // ---- checkpoints ----

  checkpoint(c: Omit<Checkpoint, "verifiedAt" | "problem">): void {
    this.db
      .prepare("INSERT INTO checkpoints (id, folder, version, digest, bytes, files, at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(c.id, c.folder, json(c.version), c.digest, c.bytes, c.files, c.at);
  }
  verified(id: string, problem: string | null): void {
    this.db.prepare("UPDATE checkpoints SET verified_at = ?, problem = ? WHERE id = ?").run(this.clock(), problem, id);
  }
  checkpoints(): Checkpoint[] {
    return (this.db.prepare("SELECT * FROM checkpoints ORDER BY at DESC, id").all() as Row[]).map((r) => ({
      ...{ id: String(r.id), folder: String(r.folder), version: JSON.parse(String(r.version)), digest: String(r.digest), bytes: Number(r.bytes) },
      ...{ files: Number(r.files), at: Number(r.at), verifiedAt: r.verified_at as number | null, problem: r.problem as string | null },
    }));
  }

  // ---- what a command does ----

  /** Begins one, for one approval. An approval begins at most one, whatever became of the ledger it was given in. */
  begin(
    plan: Plan,
    authorization: Extract<Authorization, { kind: "approved" }>,
    about: Pick<Deployment, "folder" | "from" | "to" | "pulls" | "restores">,
  ): Deployment {
    return this.write(() => {
      if (this.running()) throw new Error("Another deployment isn't finished. Settle that one first.");
      const begun = this.insert({
        ...{ ...about, kind: plan.kind, state: "running", by: plan.by, authorization, plan: plan.id, startedAt: this.clock(), endedAt: null },
      });
      this.use(begun.id, plan, authorization);
      return begun;
    });
  }
  /** The owner was asked a second time, because more had changed: from here on it is that plan that is carried out. */
  approved(deployment: string, plan: Plan, authorization: Extract<Authorization, { kind: "approved" }>): void {
    this.write(() => {
      this.use(deployment, plan, authorization);
      this.db
        .prepare("UPDATE deployments SET plan = ?, request = ?, authorization = ? WHERE id = ? AND state = 'running'")
        .run(plan.id, authorization.request, json(authorization), deployment);
    });
  }
  private use(deployment: string, plan: Plan, { request, digest }: Extract<Authorization, { kind: "approved" }>): void {
    if (digest !== plan.digest) throw new Error("The approval is of another plan.");
    if (this.db.prepare("SELECT 1 FROM approvals WHERE request = ?").get(request)) throw new Error("This approval was used already.");
    this.db.prepare("INSERT INTO approvals (request, deployment, plan, at) VALUES (?, ?, ?, ?)").run(request, deployment, plan.id, this.clock());
  }
  step(deployment: string, step: string, state: "begun" | "done" | "failed", detail: string | null = null): void {
    this.write(() => {
      const n = Number(this.db.prepare("SELECT coalesce(max(n), 0) + 1 AS n FROM steps WHERE deployment = ?").get(deployment)!.n);
      this.db
        .prepare("INSERT INTO steps (deployment, n, step, state, at, detail) VALUES (?, ?, ?, ?, ?, ?)")
        .run(deployment, n, step, state, this.clock(), detail);
    });
  }
  note(deployment: string, to: Partial<Pick<Deployment, "checkpoint" | "checksBefore" | "checksAfter" | "downFrom" | "downTo" | "detail">>): void {
    const names = {
      checkpoint: "checkpoint",
      checksBefore: "checks_before",
      checksAfter: "checks_after",
      downFrom: "down_from",
      downTo: "down_to",
      detail: "detail",
    };
    const keys = Object.keys(to) as Array<keyof typeof names>;
    this.db
      .prepare(`UPDATE deployments SET ${keys.map((k) => `${names[k]} = ?`).join(", ")} WHERE id = ?`)
      .run(...keys.map((k) => (Array.isArray(to[k]) ? json(to[k]) : ((to[k] as string | number | null) ?? null))), deployment);
  }
  end(deployment: string, state: "done" | "failed" | "undone", detail: string | null = null): Deployment {
    this.db.prepare("UPDATE deployments SET state = ?, ended_at = ?, detail = coalesce(?, detail) WHERE id = ?").run(state, this.clock(), detail, deployment);
    return this.of(deployment)!;
  }

  /** What the owner says of one nobody recorded. It is shown as their statement. What was seen stays as it was seen. */
  state(deployment: string, by: By, words: string): void {
    const row = this.of(deployment);
    if (!row || (row.kind !== "outside" && row.kind !== "first"))
      throw new Error("Only of a deployment nobody recorded can it be said afterwards whose it was.");
    this.db.prepare("INSERT INTO statements (deployment, at, by, words) VALUES (?, ?, ?, ?)").run(deployment, this.clock(), json(by), words);
  }

  // ---- reading ----

  running(): Deployment | null {
    const r = this.db.prepare("SELECT * FROM deployments WHERE state = 'running'").get() as Row | undefined;
    return r ? this.shape(r) : null;
  }
  of(id: string): Deployment | null {
    const r = this.db.prepare("SELECT * FROM deployments WHERE id = ?").get(id) as Row | undefined;
    return r ? this.shape(r) : null;
  }
  /** The last one that left the installation at another version than before. */
  last(): Deployment | null {
    const r = this.db.prepare("SELECT * FROM deployments WHERE state NOT IN ('running', 'undone') ORDER BY n DESC LIMIT 1").get() as Row | undefined;
    return r ? this.shape(r) : null;
  }
  list(limit = 50): Deployment[] {
    return (this.db.prepare("SELECT * FROM deployments ORDER BY n DESC LIMIT ?").all(limit) as Row[]).map((r) => this.shape(r));
  }

  private insert(
    d: Partial<Deployment> & Pick<Deployment, "kind" | "state" | "folder" | "from" | "to" | "by" | "authorization" | "startedAt" | "endedAt">,
  ): Deployment {
    const id = `dp-${randomUUID().slice(0, 12)}`;
    const request = d.authorization.kind === "approved" ? d.authorization.request : null;
    this.db
      .prepare(
        `INSERT INTO deployments (id, kind, state, folder, was, becomes, by, authorization, pulls, checkpoint, restores, plan, request, started_at, down_from, down_to, ended_at, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ...([id, d.kind, d.state, d.folder, json(d.from), json(d.to), json(d.by), json(d.authorization), json(d.pulls ?? [])] as const),
        ...([
          d.checkpoint ?? null,
          d.restores ?? null,
          d.plan ?? null,
          request,
          d.startedAt,
          d.downFrom ?? null,
          d.downTo ?? null,
          d.endedAt,
          d.detail ?? null,
        ] as const),
      );
    return this.of(id)!;
  }

  private shape(r: Row): Deployment {
    const id = String(r.id);
    const said = this.db.prepare("SELECT at, by, words FROM statements WHERE deployment = ? ORDER BY at DESC LIMIT 1").get(id) as Row | undefined;
    const steps = this.db.prepare("SELECT step, state, at, detail FROM steps WHERE deployment = ? ORDER BY n").all(id) as Row[];
    const parse = (name: string) => JSON.parse(String(r[name]));
    return {
      ...{ id, kind: r.kind as DeploymentKind, state: r.state as DeploymentState, folder: String(r.folder), from: parse("was"), to: parse("becomes") },
      by: said ? JSON.parse(String(said.by)) : parse("by"),
      authorization: said ? { kind: "stated", words: String(said.words), at: Number(said.at) } : parse("authorization"),
      ...{ pulls: parse("pulls"), checkpoint: r.checkpoint as string | null, restores: r.restores as string | null, plan: r.plan as string | null },
      ...{ checksBefore: parse("checks_before"), checksAfter: parse("checks_after"), startedAt: Number(r.started_at), downFrom: r.down_from as number | null },
      ...{ downTo: r.down_to as number | null, endedAt: r.ended_at as number | null, detail: r.detail as string | null },
      steps: steps.map((s) => ({ step: String(s.step), state: s.state as "begun", at: Number(s.at), detail: s.detail as string | null })),
    };
  }
}

export const UNKNOWN: Version = { commit: null, tree: null, branch: null, schema: null };
