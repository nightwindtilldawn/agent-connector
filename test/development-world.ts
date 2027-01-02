// The parts of development coordination on a real repository and a ledger of their own, for tests. Sessions and access are
// rows and answers here. What talks to a client, and how a project is placed, has its own tests.
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../src/db.ts";
import type { CiSource } from "../src/development/ci.ts";
import type { Runner } from "../src/development/command.ts";
import { Development } from "../src/development/development.ts";
import type { DevelopmentSettings } from "../src/development/types.ts";
import type { EngineSender } from "../src/messaging/messenger.ts";
import type { AgentCaller } from "../src/working-claims.ts";
import { ending, type Files, leads, lines, Repo, reviewing } from "./development-repo.ts";
import { freshLedger } from "./ledger.ts";
import { tempDir } from "./temp-dir.ts";

export interface WorldOptions {
  files?: Files;
  settings?: Partial<DevelopmentSettings>;
  run?: Runner;
  taskNeeds?: (task: string) => readonly string[];
  reaches?: (designation: string, task: string) => boolean;
  sources?: readonly CiSource[];
  /** The messenger's sender. Without one nobody is woken. */
  send?: EngineSender;
  /** Which project a folder is in, where a session moves to another one. Without it every folder is in this project. */
  placed?: (folder: string) => string | null;
}

type Outside = Pick<WorldOptions, "run" | "taskNeeds" | "sources" | "reaches" | "send" | "placed"> & { clock?: () => number; allowed?: () => boolean };
let engines = 0;

/** The parts as an engine has them that just started on this ledger and this data folder. */
export function engineOn(
  db: Db,
  project: string,
  data: string,
  { run, taskNeeds = () => [], reaches, clock = Date.now, allowed = () => true, sources = [], send, placed = () => project }: Outside = {},
) {
  const parts = new Development(db, {
    ...{ dataDir: data, run, taskNeeds, reaches, clock, sources, send, engine: `engine-${process.pid}-${++engines}` },
    access: { check: () => (allowed() ? { ok: true } : { ok: false, reason: "revoked" }) as never },
    projectOf: (at) => (at ? placed(at) : null),
  });
  const { projects, notices, branches, integrations, ci, folder } = parts;
  /** One pass of the engine: a look, and what follows from it. */
  const look = async () => {
    await branches.observe(project);
    integrations.refresh(project);
    await ci.pass(project);
  };
  return { projects, notices, source: parts.repository(project), branches, integrations, ci, look, folder, development: parts };
}

/**
 * The messenger with its journal: each message goes out and is on record there as `becomes` says, which the messenger can't
 * say of one on its way. `ledger`: the one it is written to, once there is one.
 */
export function journaled(becomes: (who: string) => "observed" | "uncertain" | "failed") {
  const sent: string[] = [];
  /** `meanwhile`: what happens once a message is on record and before the last look at it. */
  const on: { ledger?: Db; meanwhile?: (who: string) => void } = {};
  const send: EngineSender = async (notice, now) => {
    const held = notice.before!();
    if (held) return { heldBack: held, reason: held };
    const [id, who] = [`message-${randomUUID()}`, `${notice.to.agent}:${notice.to.sessionId}`];
    notice.accepted!(id);
    on.meanwhile?.(who);
    const state = notice.lastLook!({ folderNow: () => null }) ? "failed" : becomes(who);
    if (state !== "failed" || becomes(who) === "failed") sent.push(who);
    on.ledger!.prepare(
      `INSERT INTO agent_messages (id, schema, exchange_id, idempotency_key, grant_session, from_principal, to_agent, to_session, state, created_at, updated_at)
       VALUES (?, 'm', 'x', ?, 'engine', '{}', ?, ?, ?, ?, ?)`,
    ).run(id, notice.key, notice.to.agent, notice.to.sessionId, state, now ?? 0, now ?? 0);
    return { id, state };
  };
  return { sent, on, send };
}

export function development(t: { after(fn: () => void): void }, { files, settings, run, taskNeeds, reaches, sources, send, placed }: WorldOptions = {}) {
  const scope = ending(t);
  const repo = new Repo(scope, files ?? { "src/a.txt": lines(), "src/b.txt": lines(), "docs/one.md": "one\n" });
  // Apart from the repository: its own files can be compared before and after.
  const data = tempDir(scope, "ac-dev-data-");
  const db = freshLedger(join(data, "ledger.db"));
  scope.after(() => db.close());
  let now = Date.now();
  let revoked = false;
  const clock = () => now;
  const start = () => engineOn(db, repo.path, data, { run, taskNeeds, reaches, sources, send, placed, clock, allowed: () => !revoked });
  const parts = start();
  const { projects, notices } = parts;
  mkdirSync(parts.folder, { recursive: true });
  projects.save(repo.path, { mode: "coordinate", ...settings }, 0);
  return {
    ...{ repo, data, db, clock },
    ...parts,
    restart: start,
    later: (ms: number) => (now += ms),
    revoke: () => (revoked = true),
    leads: (key: string, workstream: string | null = null) => leads(db, repo.path, key, workstream),
    told: (key: string) => notices.take(repo.path, key),
    /** The task's live claim is this session's now, or with null nobody's. `how`: what became of the one before. */
    holds: (task: string, key: string | null, how: "released" | "revoked" | "lapsed" | "completed" = "released") => {
      db.prepare("UPDATE work_claims SET state = ?, ended_at = ? WHERE task = ? AND state = 'active'").run(how, now, task);
      if (key)
        db.prepare(
          `INSERT INTO work_claims (id, task, project, session, integration, principal, trust, basis, state, progress, acquired_at, renewed_at)
           VALUES (?, ?, ?, ?, ?, '{}', 'corroborated', 'owner-approved', 'active', 'in_progress', ?, ?)`,
        ).run(`claim-${randomUUID()}`, task, repo.path, key, key.split(":")[0]!, now, now);
    },
    /** The session has a review of the task open, or with false none any more. */
    reviews: (task: string, key: string, open = true) => {
      db.prepare("UPDATE work_reviews SET state = 'ended', reason = 'released', ended_at = ? WHERE task = ? AND session = ? AND state = 'active'").run(
        now,
        task,
        key,
      );
      if (open) reviewing(db, repo.path, key, task, now);
    },
    /** A session that worked in a folder just now. */
    session: (key: string, cwd: string, parent: string | null = null) =>
      db
        .prepare("INSERT OR REPLACE INTO sessions (key, agent, session_id, cwd, updated_at, parent) VALUES (?, ?, ?, ?, ?, ?)")
        .run(key, key.split(":")[0]!, key.split(":")[1]!, cwd, now, parent),
    caller: (key: string): AgentCaller =>
      ({
        principal: { kind: "agent-session", agent: key.split(":")[0], sessionId: key.split(":")[1], workspace: repo.path },
        integration: key.split(":")[0],
        request: "r",
      }) as never,
  };
}
