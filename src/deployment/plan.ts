// What a deployment or a restoration would do, worked out before anything is asked of the owner (ADR 0010, decisions 9
// and 11). Everything in a plan was read or tried here: which version is installed, which ledger it writes, whether the
// other version opens a copy of the ledger, and what is in the ledger now that a checkpoint doesn't have. A plan
// changes nothing. What stands in the way is a blocker, and a plan with one can't be carried out.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { copyLedger, inspect, isSetting, LEDGER, LEFT_OUT, manifestOf, quote, room, schemaOf, shaOf, tablesOf, verifyCheckpoint } from "./checkpoint.ts";
import type { By, Check, Checkpoint, Deployment, DeploymentHistory, Plan, Version } from "./history.ts";
import { Installation } from "./installation.ts";

/** What the ledger has now that the checkpoint's doesn't, for one kind of record. */
export interface Lost {
  what: string;
  /** Rows made since, rows changed since (which would be as they were), and rows deleted since (which would be back). */
  added: number;
  changed: number;
  removed: number;
  /** Whether the engine reads it again by itself, from the agents' own files or from Git. */
  again: boolean;
}
export interface PlanBody extends Record<string, unknown> {
  folder: string;
  from: Version;
  to: Version;
  /** `code`: only the version changes. `code-and-data`: the ledger and the settings go back to the checkpoint too. */
  mode: "code" | "code-and-data";
  checkpoint: { id: string; digest: string; at: number } | null;
  restores: string | null;
  /** Pull requests that come in, and those that are only in the version that is left. */
  pulls: Deployment["pulls"];
  without: Deployment["pulls"];
  /** The ledger's schema now, and after it. */
  schema: { now: number | null; after: number | null };
  packages: boolean;
  lost: Lost[];
  /** Settings files that would be as they were at the checkpoint. */
  settings: string[];
  checks: Check[];
  blockers: string[];
  warnings: string[];
  start: "app" | "engine";
}

/** The owner's words for the ledger's tables, by how they begin. The first that fits counts. */
const KINDS: ReadonlyArray<readonly [RegExp, string, boolean]> = [
  [/^(files|sessions|events|turn_|session_tool|plan_reports|run_plans)/, "Sessions, turns and usage", true],
  [/^development_/, "Branches and checks", true],
  [/^(agent_messages|message_|exchange|messaging_|contact|reply_|relay_)/, "Messages between agents", false],
  [/^(work_|task_)/, "Tasks, claims and reviews", false],
  [/^team_/, "Team runs", false],
  [/^knowledge_/, "Shared Memory", false],
  [/^(workstream|session_workstream|session_organ|session_place)/, "Workstreams", false],
  [/^billing_/, "Billing records", false],
  [/^operation_/, "Approvals of operations", false],
  [/^audit_log/, "Audit record", false],
];
const kindOf = (table: string) => KINDS.find(([begins]) => begins.test(table)) ?? ([/./, "Settings, permissions and other records", false] as const);

/** What a ledger has that an earlier copy of it doesn't, counted by primary key. Both are only read. */
export function lostBetween(now: string, earlier: string): Lost[] {
  const db = new DatabaseSync(now, { readOnly: true });
  try {
    db.prepare("ATTACH DATABASE ? AS was").run(earlier);
    // One moment of it, though the engine may go on writing.
    db.exec("BEGIN");
    const before = new Set(tablesOf(db, "was"));
    const after = tablesOf(db);
    const count = (sql: string) => Number(db.prepare(sql).get()?.n);
    const by = new Map<string, Lost>();
    for (const table of new Set([...after, ...before])) {
      const t = quote(table);
      const [, what, again] = kindOf(table);
      const l = by.get(what) ?? { what, added: 0, changed: 0, removed: 0, again };
      by.set(what, l);
      if (!before.has(table)) l.added += count(`SELECT count(*) AS n FROM main.${t}`);
      else if (!after.includes(table)) l.removed += count(`SELECT count(*) AS n FROM was.${t}`);
      else {
        const columns = (schema: string) =>
          db.prepare(`SELECT name, pk FROM pragma_table_info(?, ?) ORDER BY pk`).all(table, schema) as Array<{ name: string; pk: number }>;
        const [mine, theirs] = [columns("main"), columns("was")];
        const keys = mine.filter((c) => Number(c.pk)).map((c) => quote(c.name));
        const key = keys.length ? keys : ["rowid"];
        const same = key.map((k) => `a.${k} = b.${k}`).join(" AND ");
        const shared = mine.filter((c) => !Number(c.pk) && theirs.some((x) => x.name === c.name)).map((c) => quote(c.name));
        const missing = (one: string, other: string) =>
          count(`SELECT count(*) AS n FROM ${one}.${t} a WHERE NOT EXISTS (SELECT 1 FROM ${other}.${t} b WHERE ${same})`);
        l.added += missing("main", "was");
        l.removed += missing("was", "main");
        if (shared.length)
          l.changed += count(
            `SELECT count(*) AS n FROM main.${t} a JOIN was.${t} b ON ${same} WHERE ${shared.map((c) => `a.${c} IS NOT b.${c}`).join(" OR ")}`,
          );
      }
    }
    return [...by.values()]
      .filter((l) => l.added || l.changed || l.removed)
      .sort((a, b) => Number(a.again) - Number(b.again) || b.added + b.changed - a.added - a.changed);
  } finally {
    db.close();
  }
}

const OPENS = `const { openDb } = await import(process.argv[2]); openDb(process.argv[3]).close();`;
/** A version's own code opens a copy of a ledger, as it would at its first start. It never gets the ledger itself. */
export async function rehearse(
  installation: Installation,
  commit: string,
  ledger: string,
): Promise<{ check: Check; schema: number | null; rows: Record<string, number> }> {
  const at = mkdtempSync(join(tmpdir(), "ac-rehearse-"));
  const began = Date.now();
  const name = "Tried on a copy of the ledger";
  try {
    const [copy, script] = [join(at, LEDGER), join(at, "opens.mjs")];
    await copyLedger(ledger, copy);
    const before = inspect(copy);
    await installation.export(commit, join(at, "version"));
    writeFileSync(script, OPENS);
    const code = pathToFileURL(join(at, "version", "src", "db.ts")).href;
    // Without the owner's data folder in its surroundings: whatever this version does, it can't reach it.
    const env = { ...process.env, AGENT_CONNECTOR_DATA: at, LOCALAPPDATA: at };
    const said = await new Promise<string | null>((done) =>
      execFile(process.execPath, ["--no-warnings", script, code, copy], { cwd: at, env, timeout: 10 * 60_000, windowsHide: true }, (error, _out, err) =>
        done(error ? (/^\w*Error: (.+)$/m.exec(err)?.[1] ?? error.message.split("\n")[0]!) : null),
      ),
    );
    if (said) return { check: { name, ok: false, detail: said }, schema: null, rows: {} };
    const after = inspect(copy);
    const gone = Object.keys(before.rows).filter((t) => before.rows[t] && !after.rows[t]);
    const detail = `${before.schema === after.schema ? `Schema ${after.schema}, unchanged` : `Schema ${before.schema} to ${after.schema}`}, in ${Math.round((Date.now() - began) / 100) / 10} s.`;
    return {
      check: { name, ok: true, detail: gone.length ? `${detail} Emptied or removed: ${gone.join(", ")}.` : detail },
      schema: after.schema,
      rows: after.rows,
    };
  } catch (error) {
    return { check: { name, ok: false, detail: (error as Error).message }, schema: null, rows: {} };
  } finally {
    rmSync(at, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

export interface Ask {
  dataDir: string;
  folder: string;
  by: By;
  start?: "app" | "engine";
  /** What the engine knows besides: checks of the version, and work a stop would interrupt. */
  checks?: Check[];
  warnings?: string[];
}
const short = (v: Version) => v.commit?.slice(0, 8) ?? "an unknown version";
const passed = (name: string, detail: string): Check => ({ name, ok: true, detail });

/** What both kinds of plan have to settle first. */
async function common(ask: Ask, installation: Installation, from: Awaited<ReturnType<Installation["now"]>>, to: Version) {
  const [blockers, warnings, checks]: [string[], string[], Check[]] = [[], [...(ask.warnings ?? [])], [...(ask.checks ?? [])]];
  if (!from.commit || !to.commit) blockers.push("The installation isn't a Git checkout, so versions can't be told apart.");
  else if (from.commit === to.commit && from.schema === to.schema) blockers.push(`${short(to)} is installed already.`);
  if (from.changed) blockers.push("The installation has changes that aren't committed. They would be in the way, and nobody else has them.");
  else checks.push(passed("The installation has no changes of its own", short(from)));
  const missing = room(ask.dataDir);
  if (missing) blockers.push(missing);
  for (const c of ask.checks ?? []) if (!c.ok) warnings.push(`${c.name}: ${c.detail}`);
  const known = from.commit && to.commit;
  const [pulls, without] = known ? await Promise.all([installation.pulls(from.commit!, to.commit!), installation.pulls(to.commit!, from.commit!)]) : [[], []];
  const packages = known ? (await installation.packages(from.commit!)) !== (await installation.packages(to.commit!)) : false;
  if (packages) warnings.push("The packages change, so the program files are replaced too.");
  return { blockers, warnings, checks, pulls, without, packages };
}

export async function planDeployment(history: DeploymentHistory, ask: Ask, version: string): Promise<Plan> {
  const installation = new Installation(ask.folder);
  const from = await installation.now();
  const target = await installation.version(version);
  const to = { ...target, branch: `production/${target.commit!.slice(0, 8)}` };
  const c = await common(ask, installation, from, to);
  const ledger = join(ask.dataDir, LEDGER);
  const now = schemaOf(ledger);
  if (c.without.length) c.warnings.push(`${c.without.length} merged changes that are installed now aren't in ${short(to)}.`);
  let after = to.schema;
  if (now !== null && to.schema !== null && to.schema < now)
    c.blockers.push(`${short(to)} reads ledgers up to schema ${to.schema}, and this one has ${now}. Going back to it is a restoration.`);
  else if (now !== null && to.commit) {
    const tried = await rehearse(installation, to.commit, ledger);
    c.checks.push(tried.check);
    after = tried.schema;
    if (!tried.check.ok) c.blockers.push(`${short(to)} can't open a copy of the ledger: ${tried.check.detail}`);
  }
  const body: PlanBody = {
    ...{ folder: ask.folder, from: bare(from), to, mode: "code", checkpoint: null, restores: null, pulls: c.pulls, without: c.without, schema: { now, after } },
    ...{ packages: c.packages, lost: [], settings: [], checks: c.checks, blockers: c.blockers, warnings: c.warnings, start: ask.start ?? "app" },
  };
  return history.plan("deployment", ask.by, body);
}

/** Back to the version before a deployment. Its data goes back only where that version can't read the ledger as it is, or on request. */
export async function planRestoration(history: DeploymentHistory, ask: Ask, deployment: string, data = false): Promise<Plan> {
  const installation = new Installation(ask.folder);
  const undone = history.of(deployment);
  if (!undone || undone.state === "undone" || undone.state === "running") throw new Error("There is no finished deployment of that name to take back.");
  if (!undone.from.commit) throw new Error("What was installed before it isn't known.");
  const from = await installation.now();
  const to = { ...undone.from };
  const c = await common(ask, installation, from, to);
  const ledger = join(ask.dataDir, LEDGER);
  const now = schemaOf(ledger);
  const taken = history.checkpoints().find((x) => x.id === undone.checkpoint) ?? null;
  const reads = now === null || (to.schema !== null && to.schema >= now);
  const mode = reads && !data ? "code" : "code-and-data";
  let [lost, settings, after]: [Lost[], string[], number | null] = [[], [], now];
  if (mode === "code") {
    if (now !== null) {
      const tried = await rehearse(installation, to.commit!, ledger);
      c.checks.push(tried.check);
      if (!tried.check.ok) c.blockers.push(`${short(to)} can't open a copy of the ledger as it is: ${tried.check.detail}`);
    }
    if (taken) settings = await changedSettings(ask.dataDir, taken);
    if (settings.length)
      c.warnings.push(`Settings written since then stay as they are: ${settings.join(", ")}. ${short(to)} may not know all that is in them.`);
    settings = [];
  } else if (!taken)
    c.blockers.push(`${short(to)} can't read the ledger as it is now (schema ${now}), and there is no checkpoint from before this deployment.`);
  else {
    const problem = await verifyCheckpoint(taken);
    history.verified(taken.id, problem);
    if (problem) c.blockers.push(`The checkpoint can't be used: ${problem}`);
    else {
      c.checks.push(passed("The checkpoint is whole", `${taken.files + 1} files read again.`));
      const tried = await rehearse(installation, to.commit!, join(taken.folder, LEDGER));
      c.checks.push(tried.check);
      after = tried.schema;
      if (!tried.check.ok) c.blockers.push(`${short(to)} can't open the checkpoint's ledger: ${tried.check.detail}`);
      lost = lostBetween(ledger, join(taken.folder, LEDGER));
      settings = await changedSettings(ask.dataDir, taken);
      c.warnings.push("What was sent, merged or written outside Agent Connector stays: messages agents have read, commits and files.");
      const kept = Object.keys(LEFT_OUT).filter((f) => existsSync(join(ask.dataDir, f)));
      if (kept.includes("snapshots")) c.warnings.push(`Not in the checkpoint: snapshots. ${LEFT_OUT.snapshots}`);
    }
  }
  const body: PlanBody = {
    ...{
      folder: ask.folder,
      from: bare(from),
      to,
      mode,
      checkpoint: mode === "code" ? null : taken && { id: taken.id, digest: taken.digest, at: taken.at },
      restores: undone.id,
    },
    ...{
      pulls: c.pulls,
      without: c.without,
      schema: { now, after },
      packages: c.packages,
      lost,
      settings,
      checks: c.checks,
      blockers: c.blockers,
      warnings: c.warnings,
    },
    start: ask.start ?? "app",
  };
  return history.plan("restoration", ask.by, body);
}

const bare = ({ commit, tree, branch, schema }: Version): Version => ({ commit, tree, branch, schema });

/** The settings files that aren't as they were at a checkpoint. */
async function changedSettings(dataDir: string, checkpoint: Checkpoint): Promise<string[]> {
  const { files } = manifestOf(checkpoint);
  const names = new Set([...Object.keys(files).filter(isSetting), ...readdirSync(dataDir).filter(isSetting)]);
  const out: string[] = [];
  for (const f of names) {
    const now = existsSync(join(dataDir, f)) ? await shaOf(join(dataDir, f)) : null;
    if (now !== (files[f]?.sha256 ?? null)) out.push(f);
  }
  return out.sort();
}
