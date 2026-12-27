// What a deployment or a restoration would do, worked out before anything is asked of the owner (ADR 0010, decisions 9
// and 11). Everything in a plan was read or tried here: which version is installed, which ledger it writes, whether the
// other version opens a copy of the ledger, and what is in the ledger now that a checkpoint doesn't have. A plan
// changes nothing. What stands in the way is a blocker, and a plan with one can't be carried out.
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { copyLedger, inspect, isKey, isSetting, LEDGER, LEFT_OUT, manifestOf, room, schemaOf, shaOf, verifyCheckpoint } from "./checkpoint.ts";
import type { By, Check, Checkpoint, Deployment, DeploymentHistory, Plan, Version } from "./history.ts";
import { Installation } from "./installation.ts";
import { fingerprint, kindOf, type Lost, lostBetween, reconcile } from "./reconcile.ts";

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
  /** Records that don't go back, by kind, and how many of the checkpoint's are made what they are now. */
  stays: Record<string, number>;
  /** A digest by kind of everything that could be lost. What is approved is losing exactly this. */
  scope: Record<string, string>;
  /** Settings files that go back too, because that was asked for. The others stay as they are. */
  settings: string[];
  checks: Check[];
  blockers: string[];
  warnings: string[];
  start: "app" | "engine";
}

/**
 * The ledger a restoration puts in place, made in `to` from the checkpoint's and the present one: the earlier records,
 * with permissions, approvals and deliveries as they are now. With it, what the present one has and this hasn't. Both
 * are files nobody writes.
 */
export async function restoredLedger(then: string, now: string, to: string): Promise<Pick<PlanBody, "lost" | "stays" | "scope">> {
  rmSync(to, { force: true });
  await copyLedger(then, to);
  const stays: Record<string, number> = {};
  for (const [table, rows] of Object.entries(reconcile(to, now))) stays[kindOf(table).what] = (stays[kindOf(table).what] ?? 0) + rows;
  return { stays, lost: lostBetween(now, to), scope: fingerprint(now) };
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
  // What keeps an engine out while a run isn't finished is the lock that each version takes.
  for (const v of [from, to])
    if (v.commit && !(await installation.locks(v.commit)))
      blockers.push(`${short(v)} doesn't take the data folder's lock, so it couldn't be kept from starting halfway.`);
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
    ...{
      packages: c.packages,
      lost: [],
      stays: {},
      scope: {},
      settings: [],
      checks: c.checks,
      blockers: c.blockers,
      warnings: c.warnings,
      start: ask.start ?? "app",
    },
  };
  return history.plan("deployment", ask.by, body);
}

/**
 * Back to the version before a deployment. The ledger goes back only where that version can't read it as it is, or on
 * request (`data`). Settings files stay as they are, but for those that are named.
 */
export async function planRestoration(
  history: DeploymentHistory,
  ask: Ask,
  deployment: string,
  { data = false, settings = [] }: { data?: boolean; settings?: string[] } = {},
): Promise<Plan> {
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
  let after = now;
  let restored: Pick<PlanBody, "lost" | "stays" | "scope"> = { lost: [], stays: {}, scope: {} };
  const rehearsed = async (file: string, which: string) => {
    const tried = await rehearse(installation, to.commit!, file);
    c.checks.push(tried.check);
    if (!tried.check.ok) c.blockers.push(`${short(to)} can't open ${which}: ${tried.check.detail}`);
    return tried.schema;
  };
  if (mode === "code") {
    if (now !== null) await rehearsed(ledger, "a copy of the ledger as it is");
  } else if (!taken)
    c.blockers.push(`${short(to)} can't read the ledger as it is now (schema ${now}), and there is no checkpoint from before this deployment.`);
  else {
    const problem = await verifyCheckpoint(taken);
    history.verified(taken.id, problem);
    if (problem) c.blockers.push(`The checkpoint can't be used: ${problem}`);
    else {
      c.checks.push(passed("The checkpoint is whole", `${taken.files + 1} files read again.`));
      const at = mkdtempSync(join(tmpdir(), "ac-restores-"));
      try {
        await copyLedger(ledger, join(at, "now.db"));
        restored = await restoredLedger(join(taken.folder, LEDGER), join(at, "now.db"), join(at, "then.db"));
        after = await rehearsed(join(at, "then.db"), "the ledger as it would be");
      } catch (error) {
        c.blockers.push(`The ledger to go back to can't be made: ${(error as Error).message}`);
      } finally {
        rmSync(at, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
      c.warnings.push(
        "What agents may do, what was approved, spent or paid, and whether a message was sent stays as it is now. Team is paused until you go on.",
      );
      c.warnings.push("What was sent, merged or written outside Agent Connector stays: messages agents have read, commits and files.");
      if (existsSync(join(ask.dataDir, "snapshots"))) c.warnings.push(`Not in the checkpoint: snapshots. ${LEFT_OUT.snapshots}`);
    }
  }
  const changed = taken ? await changedSettings(ask.dataDir, taken) : [];
  if (settings.length && mode === "code") c.blockers.push("Settings files go back together with the ledger. Ask for the data too.");
  for (const name of settings)
    if (isKey(name)) c.blockers.push(`${name} is a key. An earlier one would let in who was shut out since.`);
    else if (!changed.includes(name)) c.blockers.push(`${name} is as it was at the checkpoint, or no settings file.`);
  const staying = changed.filter((f) => !settings.includes(f) && !isKey(f));
  if (staying.length) c.warnings.push(`Settings written since then stay as they are: ${staying.join(", ")}. ${short(to)} may not know all that is in them.`);
  const body: PlanBody = {
    ...{ folder: ask.folder, from: bare(from), to, mode, checkpoint: mode === "code" || !taken ? null : { id: taken.id, digest: taken.digest, at: taken.at } },
    ...{ restores: undone.id, pulls: c.pulls, without: c.without, schema: { now, after }, packages: c.packages, ...restored, settings },
    ...{ checks: c.checks, blockers: c.blockers, warnings: c.warnings, start: ask.start ?? "app" },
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
