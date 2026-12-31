// What a deployment or a restoration would do, worked out before anything is asked of the owner (ADR 0010, decisions 9
// and 11). Everything in a plan was read or tried here: which version is installed, which ledger it writes, whether the
// other version opens a copy of the ledger, and what is in the ledger now that a checkpoint doesn't have. A plan
// changes nothing. What stands in the way is a blocker, and a plan with one can't be carried out.
import { execFile } from "node:child_process";
import { copyFileSync, existsSync, statSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { scratch, warnCleanup } from "../temporary.ts";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { copyLedger, inspect, isKey, isSetting, KEPT, LEDGER, LEFT_OUT, manifestOf, room, schemaOf, shaOf, verifyCheckpoint } from "./checkpoint.ts";
import type { By, Check, Checkpoint, DeploymentHistory, Plan, Version } from "./history.ts";
import { Installation } from "./installation.ts";
import { putAside } from "./kept.ts";
import { otherNames } from "./place.ts";
import { fingerprint, kindOf, lostBetween, reconcile, rewritten } from "./reconcile.ts";
import type { PlanBody, Upgraded } from "./types.ts";

export type { PlanBody };

const byKind = (tables: Record<string, number>) => {
  const out: Record<string, number> = {};
  for (const [table, rows] of Object.entries(tables)) out[kindOf(table).what] = (out[kindOf(table).what] ?? 0) + rows;
  return out;
};
/**
 * The ledger a restoration puts in place, made in the folder `to` from the checkpoint's and the present one: the earlier
 * records, with permissions, approvals and deliveries as they are now. Beside it, what stays and has no place in it.
 * With them, what the present one has and these haven't. Both are files nobody writes. `dataDir` is where an earlier
 * restoration may have left something aside.
 */
export async function restoredLedger(then: string, now: string, to: string, dataDir: string): Promise<Pick<PlanBody, "lost" | "stays" | "aside" | "scope">> {
  const ledger = join(to, LEDGER);
  rmSync(ledger, { force: true });
  await copyLedger(then, ledger);
  const stays = byKind(reconcile(ledger, now));
  const aside = byKind(putAside(ledger, now, join(dataDir, KEPT), join(to, KEPT)));
  return { stays, aside, lost: lostBetween(now, ledger), scope: fingerprint(now) };
}

/**
 * The scope of an approval of an upgrade: exactly the records that go or are rewritten. Where agents add to them all the
 * time it is what is done to them, and the plan says that it is done to those that come until the stop too.
 */
export const upgradeScope = (upgrade: readonly Upgraded[]): Record<string, string> =>
  Object.fromEntries(
    upgrade.map((u) => [
      `${u.what} in the upgrade`,
      u.ongoing ? `${u.gone ? "some" : "none"} gone, ${u.changed ? "some" : "none"} rewritten` : `${u.gone} gone, ${u.changed} rewritten: ${u.rows}`,
    ]),
  );

const sizeOf = (file: string) => statSync(file, { throwIfNoEntry: false })?.size ?? 0;
const ledgerBytes = (file: string) => sizeOf(file) + sizeOf(file + "-wal");

const OPENS = `const { openDb } = await import(process.argv[2]);
const db = openDb(process.argv[3]);
if (process.argv[4]) (await import(process.argv[4])).bringBack(db, process.cwd());
db.close();`;
export interface Rehearsed {
  check: Check;
  schema: number | null;
  /** What its upgrade takes out or rewrites, and the tables that had something and have nothing after it. */
  upgrade: Upgraded[];
  emptied: string[];
}
/**
 * A version's own code opens a copy of a ledger, as it would at its first start, with what was put aside for it (`kept`).
 * It never gets the ledger itself.
 */
export async function rehearse(installation: Installation, commit: string, ledger: string, kept: string, dataDir: string): Promise<Rehearsed> {
  let trial: ReturnType<typeof scratch> | undefined;
  const began = Date.now();
  const name = "Tried on a copy of the ledger";
  try {
    trial = scratch(dataDir, "rehearse", 2 * ledgerBytes(ledger) + sizeOf(kept));
    const at = trial.path;
    const [copy, script] = [join(at, LEDGER), join(at, "opens.mjs")];
    await copyLedger(ledger, copy);
    await copyLedger(copy, join(at, "before.db"));
    const before = inspect(copy);
    trial.beforeChild();
    await installation.export(commit, join(at, "version"));
    writeFileSync(script, OPENS);
    const part = (...path: string[]) => join(at, "version", "src", ...path);
    const code = [pathToFileURL(part("db.ts")).href, copy];
    if (existsSync(kept) && existsSync(part("deployment", "kept.ts"))) {
      copyFileSync(kept, join(at, KEPT));
      code.push(pathToFileURL(part("deployment", "kept.ts")).href);
    }
    // This is only a database open. It needs neither provider settings nor the owner’s home.
    const { SystemRoot, WINDIR } = process.env;
    const env = { SystemRoot, WINDIR, AGENT_CONNECTOR_DATA: at, HOME: at, USERPROFILE: at, APPDATA: at, LOCALAPPDATA: at, TEMP: at, TMP: at, TMPDIR: at };
    const said = await new Promise<string | null>((done) =>
      execFile(process.execPath, ["--no-warnings", script, ...code], { cwd: at, env, timeout: 10 * 60_000, windowsHide: true }, (error, _out, err) =>
        done(error ? (/^\w*Error: (.+)$/m.exec(err)?.[1] ?? error.message.split("\n")[0]!) : null),
      ),
    );
    if (said) return { check: { name, ok: false, detail: said }, schema: null, upgrade: [], emptied: [] };
    const after = inspect(copy);
    const upgrade = rewritten(join(at, "before.db"), copy);
    const emptied = Object.keys(before.rows).filter((t) => before.rows[t] && !after.rows[t]);
    const detail = `${before.schema === after.schema ? `Schema ${after.schema}, unchanged` : `Schema ${before.schema} to ${after.schema}`}, in ${Math.round((Date.now() - began) / 100) / 10} s.`;
    const says = upgrade.length
      ? ` The upgrade removes or rewrites records: ${upgrade.map(upgraded).join("; ")}.`
      : " Its start removes and rewrites nothing in it.";
    return { check: { name, ok: true, detail: detail + says }, schema: after.schema, upgrade, emptied };
  } catch (error) {
    return { check: { name, ok: false, detail: (error as Error).message }, schema: null, upgrade: [], emptied: [] };
  } finally {
    await trial?.release().catch(warnCleanup);
  }
}

export const upgraded = (u: Upgraded) =>
  `${u.what}: ${[...(u.gone ? [`${u.gone} gone`] : []), ...(u.changed ? [`${u.changed} rewritten`] : []), ...(u.ongoing ? ["and those that come until the stop"] : [])].join(", ")}`;
/** The checks of a plan with a newer try in place of the one it had. */
export const withTry = (checks: readonly Check[], tried: Check): Check[] => checks.map((c) => (c.name === tried.name ? tried : c));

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
  blockers.push(...[LEDGER, KEPT].flatMap((name) => otherNames(join(ask.dataDir, name)) ?? []));
  for (const c of ask.checks ?? []) if (!c.ok) warnings.push(`${c.name}: ${c.detail}`);
  const known = from.commit && to.commit;
  const [pulls, without] = known ? await Promise.all([installation.pulls(from.commit!, to.commit!), installation.pulls(to.commit!, from.commit!)]) : [[], []];
  const packages = known ? (await installation.packages(from.commit!)) !== (await installation.packages(to.commit!)) : false;
  if (packages) warnings.push("The packages change, so the program files are replaced too.");
  return { blockers, warnings, checks, pulls, without, packages };
}

const NOTHING_LOST: Pick<PlanBody, "lost" | "stays" | "aside" | "scope"> = { lost: [], stays: {}, aside: {}, scope: {} };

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
  let upgrade: Upgraded[] = [];
  if (now !== null && to.schema !== null && to.schema < now)
    c.blockers.push(`${short(to)} reads ledgers up to schema ${to.schema}, and this one has ${now}. Going back to it is a restoration.`);
  else if (now !== null && to.commit) {
    const tried = await rehearse(installation, to.commit, ledger, join(ask.dataDir, KEPT), ask.dataDir);
    c.checks.push(tried.check);
    [after, upgrade] = [tried.schema, tried.upgrade];
    if (!tried.check.ok) c.blockers.push(`${short(to)} can't open a copy of the ledger: ${tried.check.detail}`);
  }
  const body: PlanBody = {
    ...{ folder: ask.folder, from: bare(from), to, mode: "code", checkpoint: null, restores: null, pulls: c.pulls, without: c.without, schema: { now, after } },
    ...{
      packages: c.packages,
      ...NOTHING_LOST,
      upgrade,
      scope: upgradeScope(upgrade),
      settings: [],
      replaces: {},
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
  let restored = NOTHING_LOST;
  let upgrade: Upgraded[] = [];
  const rehearsed = async (file: string, which: string, kept: string) => {
    const tried = await rehearse(installation, to.commit!, file, kept, ask.dataDir);
    c.checks.push(tried.check);
    if (!tried.check.ok) c.blockers.push(`${short(to)} can't open ${which}: ${tried.check.detail}`);
    upgrade = tried.upgrade;
    return tried.schema;
  };
  if (mode === "code") {
    if (now !== null) after = await rehearsed(ledger, "a copy of the ledger as it is", join(ask.dataDir, KEPT));
  } else if (!taken)
    c.blockers.push(`${short(to)} can't read the ledger as it is now (schema ${now}), and there is no checkpoint from before this deployment.`);
  else {
    const problem = await verifyCheckpoint(taken);
    history.verified(taken.id, problem);
    if (problem) c.blockers.push(`The checkpoint can't be used: ${problem}`);
    else {
      c.checks.push(passed("The checkpoint is whole", `${taken.files + 1} files read again.`));
      let trial: ReturnType<typeof scratch> | undefined;
      try {
        trial = scratch(ask.dataDir, "restores", ledgerBytes(ledger) + ledgerBytes(join(taken.folder, LEDGER)) + sizeOf(join(ask.dataDir, KEPT)));
        const at = trial.path;
        await copyLedger(ledger, join(at, "now.db"));
        restored = await restoredLedger(join(taken.folder, LEDGER), join(at, "now.db"), at, ask.dataDir);
        after = await rehearsed(join(at, LEDGER), "the ledger as it would be", join(at, KEPT));
      } catch (error) {
        c.blockers.push(`The ledger to go back to can't be made: ${(error as Error).message}`);
      } finally {
        await trial?.release().catch(warnCleanup);
      }
      c.warnings.push(
        "What was approved, spent or paid, and whether a message was sent stays as it is now. Agents may do and spend no more than you allowed both then and now, and whoever you had barred then is barred again. Team is paused until you go on, and no run or project coordinator does anything without asking until you allow it again. A run whose leader was named since then has none until you name one, and a task that was given to somebody since then waits for you.",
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
  c.blockers.push(...settings.flatMap((name) => otherNames(join(ask.dataDir, name)) ?? []));
  const staying = changed.filter((f) => !settings.includes(f) && !isKey(f));
  if (staying.length) c.warnings.push(`Settings written since then stay as they are: ${staying.join(", ")}. ${short(to)} may not know all that is in them.`);
  restored = { ...restored, scope: { ...restored.scope, ...upgradeScope(upgrade) } };
  const body: PlanBody = {
    ...{ folder: ask.folder, from: bare(from), to, mode, checkpoint: mode === "code" || !taken ? null : { id: taken.id, digest: taken.digest, at: taken.at } },
    ...{ restores: undone.id, pulls: c.pulls, without: c.without, schema: { now, after }, packages: c.packages, ...restored, upgrade, settings },
    ...{ replaces: await digestsOf(ask.dataDir, settings), checks: c.checks, blockers: c.blockers, warnings: c.warnings, start: ask.start ?? "app" },
  };
  return history.plan("restoration", ask.by, body);
}

const bare = ({ commit, tree, branch, schema }: Version): Version => ({ commit, tree, branch, schema });

/** What each of these files is now, by its digest, or null where it isn't there. */
export async function digestsOf(folder: string, names: readonly string[]): Promise<Record<string, string | null>> {
  const out: Record<string, string | null> = {};
  for (const name of names) out[name] = existsSync(join(folder, name)) ? await shaOf(join(folder, name)) : null;
  return out;
}

/** The settings files that aren't as they were at a checkpoint. */
async function changedSettings(dataDir: string, checkpoint: Checkpoint): Promise<string[]> {
  const { files } = manifestOf(checkpoint);
  const names = new Set([...Object.keys(files).filter(isSetting), ...readdirSync(dataDir).filter(isSetting)]);
  const now = await digestsOf(dataDir, [...names]);
  return [...names].filter((f) => now[f] !== (files[f]?.sha256 ?? null)).sort();
}
