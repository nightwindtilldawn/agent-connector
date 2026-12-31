// A small application that is installed, started and moved like the real one: a Git checkout with migrations of its own,
// a ledger, the engine's lock, server.json and an answer over HTTP. Everything is in a temporary folder with a data
// folder of its own, and its engines are real processes that are ended with the test.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { alive, readServerFile, runningEngine } from "../app/engine.mjs";
import type { Carry, Host } from "../src/deployment/carry.ts";
import { DeploymentHistory, type Plan } from "../src/deployment/history.ts";
import { answered, LocalHost } from "../src/deployment/host.ts";
import { engineEnvironment } from "./fixtures/engine-environment.ts";
import { type Files, ending, Repo } from "./development-repo.ts";
import { tempDir } from "./temp-dir.ts";

/** For a real engine in the disposable installation, including every restart. */
export function rehearsalHost(dataDir: string, folder: string, home: string) {
  // recordRun needs Git to identify the checkout. Use Git's own tools directory,
  // never the caller's search path or a GIT_EXEC_PATH override.
  const env = engineEnvironment(home);
  const git = execFileSync("git", ["--exec-path"], { env: { ...env, PATH: process.env.PATH }, encoding: "utf8", windowsHide: true }).trim();
  if (!isAbsolute(git) || basename(git) !== "git-core" || git.includes(delimiter)) throw Error("No isolated Git tools directory.");
  return new LocalHost(dataDir, folder, {
    ...env,
    PATH: env.PATH + delimiter + git,
    AGENT_CONNECTOR_DATA: dataDir,
    AGENT_CONNECTOR_PORT: String(20_000 + (process.pid % 20_000)),
  });
}

const migrations = (n: number) => `export const MIGRATIONS = [
${[
  `CREATE TABLE agent_messages (id INTEGER PRIMARY KEY, text TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued');
   CREATE TABLE sessions (key TEXT PRIMARY KEY, title TEXT) WITHOUT ROWID;
   CREATE TABLE workstreams (id TEXT PRIMARY KEY, name TEXT NOT NULL) WITHOUT ROWID;
   CREATE TABLE agent_pair_approvals (session_a TEXT, session_b TEXT, PRIMARY KEY (session_a, session_b));
   CREATE TRIGGER approvals_kept BEFORE DELETE ON agent_pair_approvals BEGIN SELECT RAISE(ABORT, 'Not like this.'); END;
   CREATE TABLE operation_steps (operation TEXT, use TEXT, step TEXT, request TEXT, UNIQUE (operation, use, step))`,
  "ALTER TABLE agent_messages ADD COLUMN receipt TEXT; CREATE TABLE work_tasks (id TEXT PRIMARY KEY, title TEXT)",
  "CREATE TABLE team_runs (id TEXT PRIMARY KEY)",
]
  .slice(0, n)
  .map((sql, i) => `  {\n    version: ${i + 1},\n    sql: ${JSON.stringify(sql)},\n  },`)
  .join("\n")}
];
`;
// Not at the start of a line: a test that reads what a file imports would take it for this one's.
const DB = `import { DatabaseSync } from "node:sqlite"; import { MIGRATIONS } from "./migrations.ts";
export function openDb(file: string) {
  const db = new DatabaseSync(file);
  const has = Number(db.prepare("PRAGMA user_version").get()!.user_version);
  if (has > MIGRATIONS.length) throw new Error("This ledger is from a newer version.");
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL");
  for (const m of MIGRATIONS.slice(has)) db.exec(\`BEGIN; \${m.sql}; PRAGMA user_version = \${m.version}; COMMIT\`);
  return db;
}
`;
/** While this file is in the data folder, an engine that has the folder stays there, with its ledger not open yet. */
export const HOLD = "hold.txt";
const HOLDS = "It has the data folder and is held there.";
const MAIN = `import { createServer } from "node:http";
import { existsSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite"; import { openDb } from "./db.ts";
const data = process.env.AGENT_CONNECTOR_DATA!;
const lock = new DatabaseSync(join(data, "engine-lock.sqlite"));
lock.exec("BEGIN EXCLUSIVE");
const hold = join(data, "${HOLD}");
if (existsSync(hold)) {
  writeSync(2, "${HOLDS}\\n"); // at once: nothing else is sent while this waits
  for (const end = Date.now() + 60_000; existsSync(hold) && Date.now() < end; ) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
const db = openDb(join(data, "ledger.db"));
const instance = String(Math.random());
const server = createServer((_, res) => res.end(JSON.stringify({ name: "mini", pid: process.pid, instance })));
server.listen(0, "127.0.0.1", () => {
  const folder = join(import.meta.dirname, "..");
  writeFileSync(join(data, "server.json"), JSON.stringify({ port: (server.address() as { port: number }).port, pid: process.pid, instance, folder }));
});
void db;
// Whoever started it may have been killed, and then nobody ends it.
setTimeout(() => process.exit(), 15 * 60_000).unref();
`;
/** The files of a version. */
export const version = (schema: number, more: Files = {}): Files => ({
  "src/migrations.ts": migrations(schema),
  "src/db.ts": DB,
  "src/main.ts": MAIN,
  "package.json": '{ "name": "mini", "type": "module" }\n',
  "package-lock.json": '{ "lockfileVersion": 3, "name": "mini", "packages": {} }\n',
  ".gitignore": "node_modules\n",
  ...more,
});

export const LOCK2 = '{ "lockfileVersion": 3, "name": "mini", "packages": { "node_modules/x": { "version": "2.0.0" } } }\n';

/** Installs what a version's list of packages says. */
export async function packagesOf(into: string) {
  mkdirSync(join(into, "node_modules"), { recursive: true });
  writeFileSync(join(into, "node_modules", "which.txt"), readFileSync(join(into, "package-lock.json"), "utf8").includes("2.0.0") ? "two" : "one");
}

/** Starts and ends engines quickly, and knows only its own. */
export class TestHost implements Host {
  readonly started: ChildProcess[] = [];
  /**
   * "holding": an engine says that it has the data folder and is held there (HOLD). "waiting": a start goes on waiting
   * though the engine it started has ended. A test waits for these. It must not ask for the lock again and again to see
   * whether an engine has it: `held` takes the lock for a moment, and an engine that asks for it just then ends.
   */
  readonly events = new EventEmitter<{ holding: []; waiting: [] }>();
  readonly folder: string;
  private readonly dataDir: string;
  constructor(dataDir: string, folder: string) {
    this.dataDir = dataDir;
    this.folder = folder;
  }
  running = () => runningEngine(this.dataDir) as Promise<{ pid: number } | null>;
  /** These say it themselves. The real way is by the process (src/deployment/host.ts), and takes a second. */
  async folderOf(pid: number) {
    const named = readServerFile(this.dataDir) as { pid: number; folder?: string } | null;
    return named?.pid === pid ? (named.folder ?? null) : null;
  }
  async stop() {
    const named = readServerFile(this.dataDir);
    if (!named || !(await this.running())) return;
    process.kill(named.pid);
    while (alive(named.pid)) await wait(20);
  }
  async start() {
    const child = spawn(process.execPath, ["--no-warnings", join(this.folder, "src", "main.ts")], {
      ...{
        // Not in a folder that is removed with the test: a program's own folder can't be.
        cwd: tmpdir(),
        env: { ...process.env, AGENT_CONNECTOR_DATA: this.dataDir },
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
        detached: true,
      },
    });
    child.unref();
    (child.stderr as unknown as { unref(): void }).unref();
    this.started.push(child);
    let said = "";
    child.stderr!.on("data", (d) => {
      const before = said.includes(HOLDS);
      said += d;
      if (!before && said.includes(HOLDS)) this.events.emit("holding");
    });
    let asked = 0;
    const ended = () => {
      if (child.exitCode === null) return null;
      if (++asked === 2) this.events.emit("waiting");
      return /Error: (.+)/.exec(said)?.[1] ?? "The version ended before it answered.";
    };
    await answered(this.dataDir, ended, 20_000, 25);
  }
}

/** The application at version one, with some records, and later versions to move it to. */
export function installed(t: { after(fn: () => void): void }) {
  const scope = ending(t);
  const repo = new Repo(scope, version(1));
  const one = repo.head("main");
  const later = (ref: string, files: Files, from = "main") => {
    repo.git(["switch", "-q", "-c", ref, from]);
    const commit = repo.commit(files, `Merge pull request #${10 + ref.length} from x/${ref}`);
    repo.git(["switch", "-q", "main"]);
    return commit;
  };
  const versions = {
    one,
    /** Upgrades the ledger to schema 2. */
    two: later("two", version(2)),
    /** Same schema as one. */
    plain: later("plain", version(1, { "notes.txt": "plain\n" })),
    /** Opens the ledger, and then ends before it answers. */
    broken: later("broken", version(2, { "src/main.ts": `${MAIN}\nthrow new Error("It can't start.");\n` })),
    /** Can't open the ledger at all. */
    unable: later("unable", version(2, { "src/db.ts": `export function openDb() { throw new Error("No such module."); }\n` })),
    /** Has other packages. */
    packages: later("packages", version(2, { "package-lock.json": LOCK2 })),
  };
  return { ...application(scope, repo, repo.path), versions };
}

/** What a repository has at this folder, a checkout of it, as an installation with a data folder and settings of its own. */
export function application(scope: { after(fn: () => void): void }, repo: Repo, folder: string) {
  const dataDir = tempDir(scope, "ac-app-data-");
  mkdirSync(join(folder, "node_modules"), { recursive: true });
  writeFileSync(join(folder, "node_modules", "which.txt"), "one");
  writeFileSync(join(dataDir, "messaging-policy.json"), '{ "enabled": false }\n');
  writeFileSync(join(dataDir, "session-limits.json"), '{ "minutes": 30 }\n');
  writeFileSync(join(dataDir, "agent-key"), "k".repeat(48));
  mkdirSync(join(dataDir, "claude-channel"));
  writeFileSync(join(dataDir, "claude-channel", "app.json"), "{}\n");
  const host = new TestHost(dataDir, folder);
  scope.after(() => {
    const named = readServerFile(dataDir);
    if (named && alive(named.pid)) process.kill(named.pid);
    const own = host.started.filter((c) => c.exitCode === null);
    for (const c of own) c.kill();
    // Their files are free only once they are gone, also those of one that never came to write server.json.
    const pids = [named?.pid, ...own.map((c) => c.pid)].filter((pid) => pid !== undefined);
    for (const end = Date.now() + 5000; pids.some(alive) && Date.now() < end; ) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  });
  const history = new DeploymentHistory(dataDir);
  scope.after(() => history.close());
  const ledger = <T>(use: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(dataDir, "ledger.db"), { timeout: 5000 });
    try {
      return use(db);
    } finally {
      db.close();
    }
  };
  const said: string[] = [];
  let request = 0;
  const carry: Carry = {
    ...{ dataDir, history, host, say: (text) => void said.push(text), settle: "node run.ts recover" },
    approve: async (plan: Plan) => ({ kind: "approved", request: `r${process.pid}-${++request}`, digest: plan.digest, at: Date.now() }),
    install: packagesOf,
  };
  return {
    ...{ scope, repo, folder, dataDir, host, history, ledger, carry, said },
    ask: { dataDir, folder, by: { kind: "session", session: "claude:deployer" }, start: "engine" } as const,
    write: (text: string) => ledger((db) => db.prepare("INSERT INTO agent_messages (text) VALUES (?)").run(text)),
    /** What is in a workstream's name: content, which a restoration brings back. */
    named: (name?: string) =>
      ledger((db) => {
        if (name) db.prepare("INSERT INTO workstreams VALUES ('w', ?) ON CONFLICT DO UPDATE SET name = excluded.name").run(name);
        return db.prepare("SELECT name FROM workstreams").get()?.name ?? null;
      }),
    messages: () => ledger((db) => (db.prepare("SELECT text FROM agent_messages ORDER BY id").all() as Array<{ text: string }>).map((r) => r.text)),
    schema: () => ledger((db) => Number(db.prepare("PRAGMA user_version").get()!.user_version)),
    packages: () => (existsSync(join(folder, "node_modules", "which.txt")) ? readFileSync(join(folder, "node_modules", "which.txt"), "utf8") : null),
    at: () => repo.git(["rev-parse", "HEAD"], folder),
  };
}
