// The parts of development coordination on a real repository and a ledger of their own, for tests. Sessions and access are
// rows and answers here. What talks to a client, and how a project is placed, has its own tests.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { Branches } from "../src/development/branches.ts";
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
}

export function development(t: { after(fn: () => void): void }, { files, settings, run = runCommand, taskNeeds = () => [] }: WorldOptions = {}) {
  const scope = ending(t);
  const repo = new Repo(scope, files ?? { "src/a.txt": lines(), "src/b.txt": lines(), "docs/one.md": "one\n" });
  // Apart from the repository: its own files can be compared before and after.
  const data = tempDir(scope, "ac-dev-data-");
  const db = freshLedger(join(data, "ledger.db"));
  scope.after(() => db.close());
  let now = Date.now();
  let revoked = false;
  const clock = () => now;
  const projects = new DevelopmentProjects(db, clock);
  projects.save(repo.path, { mode: "coordinate", ...settings }, 0);
  const notices = new Notices(db, clock);
  const folder = join(data, "development", "integrations");
  mkdirSync(folder, { recursive: true });
  let engines = 0;
  /** The parts as an engine has them that just started on the same data. */
  const start = () => {
    const source = new GitRepository(repo.path, data);
    const branches = new Branches(db, {
      ...{ projects, notices, clock, source: () => source },
      access: { check: () => (revoked ? { ok: false, reason: "revoked" } : { ok: true }) as never },
      projectOf: (at) => (at ? repo.path : null),
    });
    const integrations = new IntegrationManager(db, {
      ...{ projects, branches, notices, clock, folder, run, taskNeeds, source: () => source },
      engine: `engine-${++engines}`,
    });
    /** One pass of the engine: a look, and what follows from it. */
    const look = async () => {
      await branches.observe(repo.path);
      await integrations.refresh(repo.path);
    };
    return { source, branches, integrations, look };
  };
  return {
    ...{ repo, data, db, projects, notices, folder, clock },
    ...start(),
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
