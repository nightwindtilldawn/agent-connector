// The parts of development coordination on a real repository and a ledger of their own, for tests. Sessions and access are
// rows and answers here. What talks to a client, and how a project is placed, has its own tests.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "../src/db.ts";
import { Branches } from "../src/development/branches.ts";
import { CiMonitor, type CiSource } from "../src/development/ci.ts";
import { type Runner, runCommand } from "../src/development/command.ts";
import { GitRepository } from "../src/development/git.ts";
import { IntegrationManager } from "../src/development/integration.ts";
import { Notices } from "../src/development/notices.ts";
import { DevelopmentProjects } from "../src/development/settings.ts";
import type { DevelopmentSettings } from "../src/development/types.ts";
import type { AgentCaller } from "../src/working-claims.ts";
import { ending, type Files, leads, lines, Repo } from "./development-repo.ts";
import { freshLedger } from "./ledger.ts";
import { tempDir } from "./temp-dir.ts";

export interface WorldOptions {
  files?: Files;
  settings?: Partial<DevelopmentSettings>;
  run?: Runner;
  taskNeeds?: (task: string) => readonly string[];
  sources?: readonly CiSource[];
}

type Outside = Pick<WorldOptions, "run" | "taskNeeds" | "sources"> & { clock?: () => number; allowed?: () => boolean };
let engines = 0;

/** The parts as an engine has them that just started on this ledger and this data folder. */
export function engineOn(
  db: Db,
  project: string,
  data: string,
  { run = runCommand, taskNeeds = () => [], clock = Date.now, allowed = () => true, sources = [] }: Outside = {},
) {
  const projects = new DevelopmentProjects(db, clock);
  const notices = new Notices(db, clock);
  const source = new GitRepository(project, data);
  const branches = new Branches(db, {
    ...{ projects, notices, clock, source: () => source },
    access: { check: () => (allowed() ? { ok: true } : { ok: false, reason: "revoked" }) as never },
    projectOf: (at) => (at ? project : null),
  });
  const folder = join(data, "development", "integrations");
  const ci = new CiMonitor(db, { projects, branches, notices, clock, sources });
  const integrations = new IntegrationManager(db, {
    ...{ projects, branches, notices, clock, folder, run, taskNeeds, source: () => source },
    checked: (at, id, results) => ci.local(at, id, results),
    engine: `engine-${process.pid}-${++engines}`,
  });
  /** One pass of the engine: a look, and what follows from it. */
  const look = async () => {
    await branches.observe(project);
    await integrations.refresh(project);
    await ci.pass(project);
  };
  return { projects, notices, source, branches, integrations, ci, look, folder };
}

export function development(t: { after(fn: () => void): void }, { files, settings, run, taskNeeds, sources }: WorldOptions = {}) {
  const scope = ending(t);
  const repo = new Repo(scope, files ?? { "src/a.txt": lines(), "src/b.txt": lines(), "docs/one.md": "one\n" });
  // Apart from the repository: its own files can be compared before and after.
  const data = tempDir(scope, "ac-dev-data-");
  const db = freshLedger(join(data, "ledger.db"));
  scope.after(() => db.close());
  let now = Date.now();
  let revoked = false;
  const clock = () => now;
  const start = () => engineOn(db, repo.path, data, { run, taskNeeds, sources, clock, allowed: () => !revoked });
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
    leads: (key: string) => leads(db, repo.path, key),
    told: (key: string) => notices.take(repo.path, key),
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
