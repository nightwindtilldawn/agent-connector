// A real Git repository in a temporary folder, with linked worktrees as agents have them, for the tests and experiments
// of development coordination. It is made and used with settings of its own: nothing of the owner's Git is read.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import type { Db } from "../src/db.ts";
import { tempDir } from "./temp-dir.ts";

export type Files = Record<string, string | null>;
type Scope = { after(fn: () => void): void };

/** What ends with a test, last begun first ended: a ledger is closed before the folder it is in is removed. */
export function ending(t: Scope): Scope {
  const ends: Array<() => void> = [];
  t.after(() => {
    const failed: unknown[] = [];
    // One that fails doesn't keep the others from ending: a program that goes on holds everybody else's files.
    for (const end of ends.splice(0).reverse())
      try {
        end();
      } catch (error) {
        failed.push(error);
      }
    if (failed.length) throw failed[0];
  });
  return { after: (fn) => void ends.push(fn) };
}

export class Repo {
  readonly root: string;
  /** The main checkout: the project. */
  readonly path: string;
  private readonly env: NodeJS.ProcessEnv;
  private clock = Math.floor(Date.now() / 1000) - 3600;

  constructor(scope: Scope, files: Files = { "README.md": "# Example\n" }) {
    this.root = tempDir(scope, "ac-dev-");
    this.path = join(this.root, "project");
    const settings = join(this.root, "gitconfig");
    writeFileSync(
      settings,
      "[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[gc]\n\tauto = 0\n",
    );
    this.env = { ...process.env, GIT_CONFIG_GLOBAL: settings, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
    mkdirSync(this.path, { recursive: true });
    this.git(["init", "-q"]);
    this.git(["config", "core.autocrlf", "false"]);
    this.commit(files, "Begin");
  }

  git(args: string[], cwd = this.path): string {
    // Each commit is a second after the one before, so their order never depends on how fast a test runs.
    const at = `${this.clock} +0000`;
    if (args[0] === "commit" || args[0] === "merge") this.clock++;
    return execFileSync("git", args, {
      cwd,
      env: { ...this.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  }

  /** Writes files, null to delete one, without telling Git. */
  write(files: Files, cwd = this.path) {
    for (const [name, text] of Object.entries(files)) {
      const path = join(cwd, name);
      if (text === null) rmSync(path, { force: true });
      else {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, text);
      }
    }
  }

  commit(files: Files, message: string, cwd = this.path): string {
    this.write(files, cwd);
    this.git(["add", "-A"], cwd);
    this.git(["commit", "-q", "--allow-empty", "-m", message], cwd);
    return this.git(["rev-parse", "HEAD"], cwd);
  }

  /** A branch in a linked worktree of its own, with these changes committed. */
  branch(ref: string, files: Files | null = null, from = "main"): string {
    const path = join(this.root, "worktrees", ref.replaceAll("/", "-"));
    this.git(["worktree", "add", "-q", "-b", ref, path, from]);
    if (files) this.commit(files, `Work on ${ref}`, path);
    return path;
  }

  /** Another repository with the same commits, and the same local branches. */
  clone(name: string): string {
    const path = join(this.root, name);
    this.git(["clone", "-q", this.path, path]);
    for (const ref of this.git(["for-each-ref", "--format=%(refname:short)", "refs/heads"]).split(/\r?\n/))
      if (ref !== "main") this.git(["branch", "-q", "--no-track", ref, `origin/${ref}`], path);
    return path;
  }

  head(ref: string): string {
    return this.git(["rev-parse", ref]);
  }

  /**
   * Everything under the project and its worktrees, files and Git's own records included, as one digest: names, contents
   * and times. Of Git's objects only names and contents: writing one that is there already, even from a store that only
   * borrows it, renews its time, which is how Git keeps its own cleaning from taking it.
   */
  fingerprint(): string {
    const hash = createHash("sha256");
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) walk(path);
        else hash.update(`${path}\0${/[\\/]\.git[\\/]objects[\\/]/.test(path) ? "" : statSync(path).mtimeMs}\0`).update(readFileSync(path));
      }
    };
    walk(this.root);
    return hash.digest("hex");
  }
}

/** Twenty numbered lines, some of them changed: a small file two branches can meet in, or miss each other in. */
export const lines = (changed: Record<number, string> = {}, count = 20) =>
  Array.from({ length: count }, (_, i) => `${changed[i + 1] ?? `line ${i + 1}`}\n`).join("");

/** Lets agents take work in a project, as the owner's Settings would. */
const agentsOn = (db: Db, project: string) =>
  void db
    .prepare(
      `INSERT OR IGNORE INTO work_project_settings (project, mode, acceptance, offers, review_separation, review_trust, team, limits, updated_at)
       VALUES (?, 'ask', 'owner', 'owner', 'session', 'corroborated', 'ask', '{}', 1)`,
    )
    .run(project);

/** Designates a session to review in a project, and gives it a review of the task, as its holder has just proposed it. */
export function reviewing(db: Db, project: string, session: string, task: string, now: number) {
  const [integration, designation] = [session.split(":")[0]!, `reviews-${session}`];
  agentsOn(db, project);
  db.prepare("INSERT OR IGNORE INTO work_roles (id, schema, label, actions, exclusive) VALUES ('reviews', 'role/1', 'reviews', '[\"review\"]', 0)").run();
  db.prepare(
    `INSERT OR IGNORE INTO work_designations (id, project, session, integration, role, label, schema, actions, exclusive, state, created_at, scope, scope_identity)
     VALUES (?, ?, ?, ?, 'reviews', 'reviews', 'role/1', '["review"]', 0, 'live', 1, '', NULL)`,
  ).run(designation, project, session, integration);
  const body = JSON.stringify({ id: task, title: task, project, status: "open" });
  db.prepare("INSERT OR IGNORE INTO work_tasks (id, schema, body, revision, created_at, updated_at) VALUES (?, 'task/2', ?, 1, 1, 1)").run(task, body);
  const { id: claim } = db.prepare("SELECT id FROM work_claims WHERE task = ? AND state = 'active'").get(task) as { id: string };
  db.prepare("INSERT OR IGNORE INTO work_proposals (id, claim, task, revision, evidence, state, at) VALUES (?, ?, ?, 1, '[]', 'pending', ?)").run(
    `proposal-${claim}`,
    claim,
    task,
    now,
  );
  db.prepare(
    `INSERT INTO work_reviews (id, proposal, claim, task, project, revision, session, integration, principal, designation, state, taken_at, lapses_at)
     VALUES (?, ?, ?, ?, ?, 1, ?, ?, '{}', ?, 'active', ?, ?)`,
  ).run(`review-${task}-${session}-${now}`, `proposal-${claim}`, claim, task, project, session, integration, designation, now, now + 3_600_000);
}

/** Designates a session to lead in a project, or only a workstream of it, as the owner's page would. */
export function leads(db: Db, project: string, session: string, workstream: string | null = null) {
  if (!db.prepare("SELECT 1 FROM work_roles WHERE id = 'leads'").get())
    db.prepare("INSERT INTO work_roles (id, schema, label, actions, exclusive) VALUES ('leads', 'role/1', 'leads', '[\"offer\"]', 0)").run();
  agentsOn(db, project);
  if (workstream)
    db.prepare("INSERT INTO workstreams (id, project, name, position, state, revision, created_at, updated_at) VALUES (?, ?, ?, 0, 'active', 1, 1, 1)").run(
      workstream,
      project,
      workstream,
    );
  db.prepare(
    `INSERT INTO work_designations (id, project, session, integration, role, label, schema, actions, exclusive, state, created_at, scope, scope_identity)
     VALUES (?, ?, ?, ?, 'leads', 'leads', 'role/1', '["offer"]', 0, 'live', 1, ?, ?)`,
  ).run(`leads-${session}`, project, session, session.split(":")[0]!, workstream ?? "", workstream && "the folder");
}
