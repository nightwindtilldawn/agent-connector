// Carries an approved plan out, one recorded step after another, and settles one that was cut short (ADR 0010,
// decision 10). It runs outside the engine it stops.
//
// From the moment the engine has ended until everything in the data folder and the installation belongs together again,
// the gate is closed (src/deployment/gate.ts): no version can be started on it, by whoever, also while no command runs.
// So a run that was cut short finds things as it left them. What it does then depends on one point only:
//
//   a deployment      until the gate is opened for the new version, everything is put back as it was. After that it is finished.
//   a restoration     until the ledger is replaced, the same. After that it is finished.
//
// Each step says first that it begins, checks at its end that what it was for is so, and only then that it is done. Where
// what is found is neither what was there nor what was meant to be, nothing is done, and the owner is told what it is.
// That is looked at before anything is put back, and once more before the gate is opened: no engine is started on, and
// no file is taken back from, what somebody else made of it.
//
// The gate keeps engines out, and no other program. So what a run goes by is the checkpoint it makes after the stop: what
// the owner is asked about again, what is tried and what is prepared all come from there. The files that were there then
// are known by their digests. They are compared after every wait, before each of them is replaced, and right before the
// gate is opened. Where somebody wrote one since, that isn't what was approved: it is put back, or stopped, and theirs stays.
// The same goes for the checkpoints and for what the run prepares from them: each file it reads there has a digest on
// record from before it was tried or shown to the owner, and any other one ends the run.
//
// The checkpoint made after the stop is also the way back. It is read again in full right before anything of the owner's is
// replaced or a version is started on it, and where it can't be used the run is undone. Once that has happened it can only
// be said: the run ends as failed then, with the reason.
//
// Nothing else happens by itself. A version whose checks fail stays, and says so: going back is a plan of its own.
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { inspect, KEPT, LEDGER, manifestOf, room, schemaOf, scrap, shaOf, takeCheckpoint, verifyCheckpoint } from "./checkpoint.ts";
import * as gate from "./gate.ts";
import { type Authorization, type Check, type Deployment, type DeploymentHistory, digestOf, type Plan, type Version } from "./history.ts";
import { changedBySomebody, Installation } from "./installation.ts";
import { digestsOf, type PlanBody, type Rehearsed, rehearse, restoredLedger, upgradeScope, withTry } from "./plan.ts";

/** The engine, from outside. */
export interface Host {
  /** The installation it starts. */
  readonly folder: string;
  /** The engine that answers for this data folder now, or null. */
  running(): Promise<{ pid: number } | null>;
  /** The installation an engine was started from, or null where that can't be seen. */
  folderOf(pid: number): Promise<string | null>;
  /** Ends it, and the app that would start it again. Resolves once it is gone. */
  stop(): Promise<void>;
  /** Starts the installed version, and resolves once it answers. */
  start(how: PlanBody["start"]): Promise<void>;
}
type Approved = Extract<Authorization, { kind: "approved" }>;
export interface Carry {
  dataDir: string;
  history: DeploymentHistory;
  host: Host;
  /**
   * Asks the owner about exactly this plan. Null: they said no, or nothing. `since` is given when they are asked a
   * second time, with the engine stopped: what was recorded after they approved, and would go too.
   */
  approve(plan: Plan, since: string | null): Promise<Approved | null>;
  /** Installs a version's packages in a folder that has its files. */
  install(folder: string): Promise<void>;
  say(text: string): void;
  /** The command that settles a run that was cut short, for whoever finds the gate closed. */
  settle: string;
  /** Called at every point where a run can be cut short. Only tests and experiments give one. */
  at?(point: string): void;
}

/** An engine says that it runs at least this often (src/deployment/engine.ts), twice over. */
const SAID_MS = 2 * 60_000 + 10_000;
/** How long the ledger may still be open in the engine that was ended. */
const LEDGER_MS = 5_000;
/** How long the new version is given to write down its start, once it answers. */
const RECORDS_MS = 10_000;

export class Refused extends Error {}
const CHECKPOINTS = "checkpoints";
const STAGED = "staged.json";
const bodyOf = (plan: Plan) => plan.body as PlanBody;

/** Only one command works on a data folder at a time. The lock is the file system's: it goes with the program that has it. */
function alone(dataDir: string): DatabaseSync {
  const lock = new DatabaseSync(join(dataDir, "deployment-lock.sqlite"));
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    throw (error as { errcode?: number }).errcode === 5 ? new Refused("Another command is carrying a deployment out.") : error;
  }
}

/** Carries a plan out. Throws `Refused` when nothing was begun, and an error when it can't be finished or undone now. */
export async function carryOut(c: Carry, planId: string): Promise<Deployment> {
  const lock = alone(c.dataDir);
  try {
    const plan = c.history.planned(planId);
    if (!plan) throw new Refused("There is no such plan.");
    ofThis(c, plan);
    if (c.history.running()) throw new Refused("A deployment was cut short. Settle it first: recover.");
    await stillSo(c, bodyOf(plan));
    c.say("Waiting for the owner's approval.");
    const authorization = await c.approve(plan, null);
    if (!authorization) throw new Refused("The owner didn't approve it. Nothing was changed.");
    // The owner may have taken their time.
    await stillSo(c, bodyOf(plan));
    const { folder, from, to, pulls, restores, checks } = bodyOf(plan);
    // The approval is spent in the ledger already, and here it begins this one run and no other.
    const run = new Run(c, plan, c.history.begin(plan, authorization, { folder, from, to, pulls, restores }));
    c.history.note(run.id, { checksBefore: checks });
    return await run.all();
  } finally {
    lock.close();
  }
}

/** Settles a run that was cut short. Null when there is none. It asks nothing: it finishes what was approved, or puts back what was there. */
export async function recover(c: Carry): Promise<Deployment | null> {
  const lock = alone(c.dataDir);
  try {
    const run = cutShort(c);
    if (!run) return null;
    const unclear = await run.unclear();
    if (unclear) throw new Refused(`${unclear} So it can't be told what to finish or put back, and nothing was changed.`);
    return (await run.pastTheTurn()) ? await run.forward() : await run.back("It was cut short before it had any effect.");
  } finally {
    lock.close();
  }
}

/** For one that can't be settled by itself: the owner has looked, and says that everything stays as it is. Nothing is started. */
export async function settleAsItIs(c: Carry, agreed: (found: string) => Promise<boolean>): Promise<Deployment | null> {
  const lock = alone(c.dataDir);
  try {
    const run = cutShort(c);
    if (!run) return null;
    const found = (await run.unclear()) ?? "It could be settled by itself.";
    if (!(await agreed(found))) throw new Refused("The owner didn't agree. Nothing was changed.");
    gate.open(c.dataDir);
    return c.history.end(run.id, "failed", `Left as it was found, as the owner said. ${found}`);
  } finally {
    lock.close();
  }
}
function cutShort(c: Carry): Run | null {
  const cut = c.history.running();
  if (!cut) return null;
  const plan = cut.plan && c.history.planned(cut.plan);
  if (!plan) throw new Refused("Its plan isn't whole. Nothing was changed.");
  ofThis(c, plan);
  return new Run(c, plan, cut);
}

/** A folder's own name: two spellings of it, or a link to it, are the same place. */
function place(folder: string): string {
  let real = resolve(folder);
  try {
    real = realpathSync.native(real);
  } catch {
    // It isn't there: then its name is all there is.
  }
  return process.platform === "win32" ? real.toLowerCase() : real;
}
const same = (one: string, other: string) => place(one) === place(other);
/** The command works on the installation the plan is of, and starts no other: two of them may share one data folder. */
function ofThis(c: Carry, plan: Plan): void {
  const { folder } = bodyOf(plan);
  if (!same(c.host.folder, folder))
    throw new Refused(`This plan is for the installation in ${folder}, and this command works on ${c.host.folder}. Run it from there.`);
}
/** Which installation an engine is of: by how it was started, or else by what it wrote down of its start. */
const engineFolder = async (c: Carry, pid: number, since: number) => (await c.host.folderOf(pid)) ?? c.history.runOf(pid, since)?.folder ?? null;

/** Whether what the plan was made from is still so. `stopped`: the engine has ended, so what it wrote last is known now. */
async function stillSo(c: Carry, body: PlanBody, stopped = false): Promise<void> {
  if (body.blockers.length) throw new Refused(body.blockers[0]!);
  const engine = stopped ? null : await c.host.running();
  if (engine) {
    const of = await engineFolder(c, engine.pid, Date.now() - SAID_MS);
    if (!of) throw new Refused("It can't be told which installation the engine that runs is of. End it by hand, and carry the plan out then.");
    if (!same(of, body.folder)) throw new Refused(`The engine that runs is of another installation, ${of}. End it first, or plan from there.`);
  }
  // After the stop, what the engine wrote last is part of what the owner is asked about again.
  const replaces = stopped ? body.replaces : await digestsOf(c.dataDir, body.settings);
  const written = body.settings.find((name) => replaces[name] !== body.replaces[name]);
  if (written) throw new Refused(`${written} was written since this was planned. Plan it again.`);
  const now = await new Installation(body.folder).now();
  if (now.commit !== body.from.commit || now.changed) throw new Refused("The installation isn't as it was when this was planned. Plan it again.");
  if (schemaOf(join(c.dataDir, LEDGER)) !== body.schema.now) throw new Refused("The ledger has another schema than when this was planned. Plan it again.");
  const missing = room(c.dataDir);
  if (missing) throw new Refused(missing);
  if (!body.checkpoint) return;
  const taken = c.history.checkpoints().find((x) => x.id === body.checkpoint!.id);
  const problem = taken?.digest === body.checkpoint.digest ? await verifyCheckpoint(taken) : "It isn't the one that was planned with.";
  if (taken) c.history.verified(taken.id, problem);
  if (problem) throw new Refused(`The checkpoint can't be used: ${problem}`);
}

/** What a restoration puts in place: each file's digest, or null for one that is taken away. */
interface Staged {
  ledger: string;
  /** What stays, and that ledger has no place for (src/deployment/kept.ts). Null: there is nothing of the kind. */
  kept: string | null;
  rows: Record<string, number>;
  settings: Record<string, string | null>;
}
/** Each file a restoration puts in place, the ledger first, and what it is to be. */
const placed = ({ ledger, kept, settings }: Staged): Record<string, string | null> => ({ [LEDGER]: ledger, ...(kept && { [KEPT]: kept }), ...settings });
const byOthers = (names: readonly string[]) =>
  `${names.join(", ")} ${names.length === 1 ? "was" : "were"} written by somebody else meanwhile, and nothing replaces that. To go on, move it out of the data folder.`;

class Run {
  readonly id: string;
  private readonly c: Carry;
  private plan: Plan;
  private readonly deployment: Deployment;
  private readonly installation: Installation;
  /** What this run prepares and puts aside. */
  private readonly work: string;

  constructor(c: Carry, plan: Plan, deployment: Deployment) {
    this.c = c;
    this.plan = plan;
    this.deployment = deployment;
    this.id = deployment.id;
    this.installation = new Installation(this.body.folder);
    this.work = join(c.dataDir, CHECKPOINTS, `${deployment.id}.work`);
  }
  private get body(): PlanBody {
    return bodyOf(this.plan);
  }

  private async step<T>(name: string, run: () => Promise<T> | T, detail: (result: T) => string | null = () => null): Promise<T> {
    this.c.history.step(this.id, name, "begun");
    this.c.at?.(`${name}: begun`);
    try {
      const result = await run();
      this.c.at?.(`${name}: before it is recorded`);
      this.c.history.step(this.id, name, "done", detail(result));
      this.c.at?.(`${name}: done`);
      return result;
    } catch (error) {
      this.c.history.step(this.id, name, "failed", (error as Error).message);
      throw error;
    }
  }
  private steps(name: string, state: "begun" | "done" | "failed") {
    return this.c.history.of(this.id)!.steps.findLast((s) => s.step === name && s.state === state) ?? null;
  }

  async all(): Promise<Deployment> {
    const { c, body, installation, work } = this;
    try {
      if (body.packages)
        await this.step("prepare", async () => {
          c.say("Preparing the version's packages.");
          const version = join(work, "version");
          await installation.export(body.to.commit!, version);
          // Going back, the former packages are still where that deployment put them.
          const former = this.formerPackages();
          if (former && existsSync(former)) renameSync(former, join(version, "node_modules"));
          else await c.install(version);
        });
      await this.step("stop", async () => {
        c.say("Stopping Agent Connector.");
        c.history.note(this.id, { downFrom: Date.now() });
        await c.host.stop();
        c.at?.("stop: the engine has ended");
        await gate.close(c.dataDir, `${this.id} isn't finished. Settle it first:\n${c.settle}`);
      });
      // No engine writes any more. What was approved has to be so still.
      await stillSo(c, body, true);
      await this.step("checkpoint", () => this.checkpoint(), JSON.stringify);
      const data = body.mode === "code-and-data";
      // Always tried again: records that came since the plan may be the first ones that the version's start changes.
      if (data) await this.step("stage", () => this.stage(), digestOf);
      else await this.step("upgrade", () => this.upgrade(), JSON.stringify);
      await this.unchanged();
      if (body.packages) await this.step("packages", () => installation.swapPackages(join(work, "version"), join(work, "former")));
      await this.step("code", () => installation.move(body.to));
      if (data) {
        await this.unchanged();
        await this.step("data", () => this.data());
      }
      return await this.finish();
    } catch (error) {
      const why = (error as Error).message;
      if (await this.pastTheTurn()) throw this.unfinished(why);
      const unclear = await this.unclear();
      if (unclear) throw this.unfinished(why === unclear ? why : `${why} ${unclear}`);
      return this.back(why);
    }
  }
  private unfinished = (why: string) => new Error(`${why} It isn't finished, and nothing starts before it is. Try again with:\n${this.c.settle}`);
  private formerPackages() {
    const { restores } = this.body;
    return restores && join(this.c.dataDir, CHECKPOINTS, `${restores}.work`, "former", "node_modules");
  }

  /** Whether what this run did can no longer be undone without losing something. */
  async pastTheTurn(): Promise<boolean> {
    if (this.steps("back", "begun")) return false;
    if (this.opened || this.steps("data", "done")) return true;
    // It was cut short while it replaced the ledger. That is one rename: before it the file is the one that was found.
    return this.steps("data", "begun") !== null && (await this.now([LEDGER]))[LEDGER] !== this.stopped()[LEDGER];
  }
  private now = (names: readonly string[]) => digestsOf(this.c.dataDir, names);
  /**
   * Whether a version may have run on it, and written: the gate was opened for it. That it is about to be is recorded
   * first, so whatever a version did to the ledger comes after it.
   */
  private get opened() {
    return this.steps("start", "begun") !== null && !this.steps("back", "begun") && !gate.closed(this.c.dataDir)?.includes(this.id);
  }

  /**
   * Makes the checkpoint, and says what each file that this run goes by was then: the ledger, what an earlier restoration
   * put aside, and the settings that go back. The checkpoint has exactly these, or the run ends here.
   */
  private async checkpoint(): Promise<Record<string, string | null>> {
    const { c, body, installation } = this;
    c.say("Making a checkpoint of everything as it is now.");
    await this.inOneFile();
    const found = await this.now([LEDGER, KEPT, ...body.settings]);
    const runtime = { ...installation.runtime(), packages: await installation.packages(body.from.commit!) };
    const { manifest, ...taken } = await takeCheckpoint({ dataDir: c.dataDir, into: join(c.dataDir, CHECKPOINTS), version: body.from, runtime });
    c.history.checkpoint(taken);
    c.history.verified(taken.id, null);
    c.history.note(this.id, { checkpoint: taken.id });
    // The ledger's copy isn't the same file, so it is the ledger that has to be the same before and after.
    const has: typeof found = { [LEDGER]: found[LEDGER]! };
    for (const name of Object.keys(found)) if (name !== LEDGER) has[name] = manifest.files[name]?.sha256 ?? null;
    const late = this.differ(has, found) ?? (await this.late(found));
    if (late) throw new Error(late);
    return found;
  }
  /** This run's own checkpoint: the files as they were after the stop. `has`: what those that are read have to be. */
  private present() {
    const { history } = this.c;
    const taken = history.checkpoints().find((x) => x.id === history.of(this.id)!.checkpoint)!;
    const { ledger, files } = manifestOf(taken);
    const at = { ledger: join(taken.folder, LEDGER), files: join(taken.folder, "files") };
    return { ...at, has: { [at.ledger]: ledger.sha256, [join(at.files, KEPT)]: files[KEPT]?.sha256 ?? null } };
  }
  /**
   * Whether what this run put aside can still be gone back to: it is the only place that has what is replaced. What is
   * wrong with it goes on record, and is the answer in a sentence. Null: all of it is as it was made.
   */
  private async wayBack(): Promise<string | null> {
    const { history } = this.c;
    const taken = history.checkpoints().find((x) => x.id === history.of(this.id)!.checkpoint)!;
    const problem = await verifyCheckpoint(taken);
    history.verified(taken.id, problem);
    return problem && `What was put aside before it can't be gone back to: ${problem}`;
  }
  /** Each of these files, by its path, is exactly what is on record of it. */
  private async exactly(files: Record<string, string | null>): Promise<void> {
    for (const [path, sha] of Object.entries(files))
      if ((existsSync(path) ? await shaOf(path) : null) !== sha) throw new Error(`${path} isn't what was put aside there. Somebody else changed it.`);
  }
  /** Works from these files. They have to be so before it and after it, or what came of it says nothing of them. */
  private async from<T>(files: Record<string, string | null>, work: () => Promise<T>): Promise<T> {
    await this.exactly(files);
    const result = await work();
    await this.exactly(files);
    return result;
  }
  /** What the files this run goes by were after the stop, by their digests. Null: there was none. */
  private stopped(): Record<string, string | null> {
    return JSON.parse(this.steps("checkpoint", "done")!.detail!) as Record<string, string | null>;
  }
  private differ(now: Record<string, string | null>, then: Record<string, string | null>): string | null {
    const names = Object.keys(then).filter((name) => now[name] !== then[name]);
    const were = names.length === 1 ? "was" : "were";
    return names.length ? `${names.join(", ")} ${were} written by somebody else after the engine had ended, so it isn't what was put aside and tried.` : null;
  }
  /** What of it somebody wrote since, in a sentence, or null. */
  private async late(then = this.stopped()): Promise<string | null> {
    this.nothingBeside();
    return this.differ(await this.now(Object.keys(then)), then);
  }
  /** Nobody took the installation somewhere else, opened the gate, or wrote what this run goes by. */
  private async unchanged(): Promise<void> {
    const wrong = (await this.unclear()) ?? (await this.late());
    if (wrong) throw new Error(wrong);
  }

  /**
   * What is found that this run didn't leave, or null. Everything it left is behind the closed gate, up to the point where
   * it opened it. So for each point there is one thing the installation and the ledger can be, or, while one is on its way
   * to the other, one of two. Anything else is somebody's. `ready`: a version is to be started on it next, so all of a
   * restoration has to be in place.
   */
  async unclear(ready = false): Promise<string | null> {
    const { c, body, installation } = this;
    const [from, to] = [body.from.commit!, body.to.commit!];
    if (!this.steps("stop", "begun")) return null;
    const [starts, isBack] = [this.opened, this.steps("back", "done") !== null];
    const open = !gate.closed(c.dataDir)?.includes(this.id);
    if (this.steps("stop", "done") && !starts && !isBack) {
      if (open) return "The data folder was opened to engines while this wasn't finished.";
      if (await c.host.running()) return "An engine runs on the data folder, though it is closed.";
    }
    const { commit, changed } = await installation.now();
    const moving = !starts && !isBack && (this.steps("back", "begun") !== null || (this.steps("code", "begun") !== null && !this.steps("code", "done")));
    const should = starts || (this.steps("code", "done") && !isBack) ? to : from;
    if (moving ? commit !== from && commit !== to : commit !== should)
      return `The installation is at ${commit?.slice(0, 8) ?? "an unknown version"}, and this left it at ${should.slice(0, 8)}.`;
    if (changed) {
      const { foreign } = moving ? await installation.halfway(from, to) : { foreign: await installation.changes() };
      if (foreign.length) return changedBySomebody(foreign);
    }
    const schema = schemaOf(join(c.dataDir, LEDGER));
    if (starts) {
      // The version may have run since, and written. Which ledger it is can still be told by its schema.
      const known = [body.schema.now, body.schema.after, ...(body.checkpoint ? [this.source().manifest.ledger.schema] : [])];
      return known.includes(schema) ? null : `The ledger has schema ${schema}, which neither version makes of it.`;
    }
    if (this.steps("data", "begun") && !isBack) {
      if (ready) return this.misplaced();
      // Until the ledger is replaced all of it can be left as it is, and nothing else is in the way.
      if (await this.pastTheTurn()) return this.foreign();
    } else if (ready) {
      const late = await this.late();
      if (late) return late;
    }
    return schema === body.schema.now ? null : `The ledger has schema ${schema}, and this left it at ${body.schema.now}.`;
  }

  /** The checkpoint a restoration goes back to. `has`: what those of its files that are read have to be. */
  private source() {
    const taken = this.c.history.checkpoints().find((x) => x.id === this.body.checkpoint?.id && x.digest === this.body.checkpoint.digest);
    if (!taken) throw new Error("The checkpoint of this plan isn't on record.");
    const manifest = manifestOf(taken);
    const at = { ledger: join(taken.folder, LEDGER), files: join(taken.folder, "files") };
    const settings = Object.fromEntries(this.body.settings.map((name) => [name, manifest.files[name]?.sha256 ?? null]));
    return { ...at, manifest, settings, has: { [at.ledger]: manifest.ledger.sha256 } };
  }
  /** Where a file that is put in place comes from. */
  private origin = (name: string) => (this.body.settings.includes(name) ? join(this.source().files, name) : join(this.work, name));
  private staged(): Staged {
    const staged = JSON.parse(readFileSync(join(this.work, STAGED), "utf8")) as Staged;
    if (digestOf(staged) !== this.steps("stage", "done")?.detail) throw new Error("What was prepared isn't what is on record.");
    return staged;
  }

  /** The approved version opens a copy of a ledger, as it is now that nothing writes any more. */
  private async tried(ledger: string, kept: string): Promise<Rehearsed> {
    const { to, schema } = this.body;
    const tried = await rehearse(this.installation, to.commit!, ledger, kept);
    if (!tried.check.ok) throw new Error(`The version can't open the ledger as it is now: ${tried.check.detail}`);
    if (tried.schema !== schema.after) throw new Error(`The version makes schema ${tried.schema} of the ledger, and not ${schema.after}.`);
    return tried;
  }

  /**
   * Prepares the ledger and the settings to be put in place, beside the present ones, and tries them. The engine has
   * ended, so what would be lost is final now. Where that is more than the owner approved, they are asked again about
   * exactly this.
   */
  private async stage(): Promise<Staged> {
    const { c, work } = this;
    const source = this.source();
    c.say("Preparing the ledger to go back to.");
    const present = this.present();
    const ledger = join(work, LEDGER);
    mkdirSync(work, { recursive: true });
    const kept = join(work, KEPT);
    const made = await this.from({ ...source.has, ...present.has }, () => restoredLedger(source.ledger, present.ledger, work, present.files));
    for (const file of [ledger, kept]) if (existsSync(file)) sync(file);
    const parts = { ledger: await shaOf(ledger), kept: existsSync(kept) ? await shaOf(kept) : null, settings: source.settings };
    const { check, upgrade } = await this.from({ [ledger]: parts.ledger, [kept]: parts.kept }, () => this.tried(ledger, kept));
    const staged: Staged = { ...parts, rows: inspect(ledger).rows };
    writeFileSync(join(work, STAGED), JSON.stringify(staged));
    sync(join(work, STAGED));
    const scope = { ...made.scope, ...upgradeScope(upgrade) };
    await this.askAgain({ ...made, scope, upgrade, checks: withTry(this.body.checks, check), replaces: this.replaced() });
    await this.exactly(this.origins(staged));
    return staged;
  }
  /** What is to be put in place, where it comes from. */
  private origins = (staged: Staged) =>
    Object.fromEntries(Object.entries({ ...placed(staged), [KEPT]: staged.kept }).map(([name, sha]) => [this.origin(name), sha]));

  /** The settings files that go, as they were after the stop. */
  private replaced(): Record<string, string | null> {
    const then = this.stopped();
    return Object.fromEntries(this.body.settings.map((name) => [name, then[name]!]));
  }

  /** Asks the owner again where what would go is more, or other, than what they approved, now that nothing writes any more. */
  private async askAgain(found: Partial<PlanBody> & Pick<PlanBody, "scope">): Promise<void> {
    const { c, body } = this;
    const differ = (now: Record<string, unknown>, then: Record<string, unknown>) => Object.keys({ ...now, ...then }).filter((k) => now[k] !== then[k]);
    const more = [...differ(found.scope, body.scope), ...differ(found.replaces ?? body.replaces, body.replaces)];
    if (!more.length) return;
    const next = { ...body, ...found };
    const plan = c.history.plan(this.plan.kind, this.plan.by, next);
    const since = `Changed after you approved: ${more.join(", ")}.`;
    c.say(`${since} Asking again.`);
    const authorization = await c.approve(plan, since);
    if (!authorization) throw new Error(`${since} Going on wasn't approved.`);
    c.history.approved(this.id, plan, authorization);
    c.history.note(this.id, { checksBefore: next.checks });
    this.plan = plan;
  }

  /**
   * The new version upgrades a copy of the ledger as it is now that nothing writes any more: what it takes out of it has
   * to be what the owner approved. Answers with the tables that have nothing afterwards.
   */
  private async upgrade(): Promise<string[]> {
    const { c, body } = this;
    c.say("Trying the upgrade on a copy of the ledger as it is now.");
    const present = this.present();
    const { check, upgrade, emptied } = await this.from(present.has, () => this.tried(present.ledger, join(present.files, KEPT)));
    await this.askAgain({ upgrade, scope: upgradeScope(upgrade), checks: withTry(body.checks, check) });
    return emptied;
  }

  /**
   * Puts all of it in place, each file by one rename. What was there is in the checkpoint just made. Done twice, it
   * changes nothing more. A file is replaced only where it is the one that was found: what somebody wrote since stops it,
   * also when it goes on after it was cut short. What takes long is done before that is looked at: each file is copied
   * beside the one it replaces, and what was put aside is read again.
   */
  private async data(): Promise<void> {
    const { dataDir } = this.c;
    const [staged, found] = [this.staged(), this.stopped()];
    const should = placed(staged);
    const now = await this.now(Object.keys(should));
    for (const [name, sha] of Object.entries(should)) if (now[name] !== sha && sha !== null) await beside(this.origin(name), join(dataDir, name), sha);
    const broken = (await this.pastTheTurn()) ? null : await this.wayBack();
    // All of them first, while nothing is replaced yet. Then each once more before its turn.
    const wrongBefore = broken ?? (await this.foreign());
    if (wrongBefore) throw new Error(wrongBefore);
    for (const [name, sha] of Object.entries(should)) {
      const to = join(dataDir, name);
      const there = (await this.now([name]))[name]!;
      if (there !== sha) {
        if (there !== null && there !== found[name]) throw new Error(byOthers([name]));
        const setting = name in staged.settings;
        if (name === LEDGER) this.nothingBeside();
        if (setting && there !== null) {
          const aside = join(this.work, "aside", name);
          mkdirSync(dirname(aside), { recursive: true });
          await (sha === null ? renamed(to, aside) : copyFileSync(to, aside));
        }
        if (sha !== null) await renamed(`${to}.next`, to);
      }
      this.c.at?.(`data: ${name === LEDGER ? "the ledger" : name === KEPT ? "what stays" : "a setting"} is replaced`);
    }
    // All of it, or nothing may open it.
    const wrong = await this.misplaced();
    if (wrong) throw new Error(wrong);
  }
  /** What the files this run goes by are to be: those it puts in place, and the others as they were. */
  private approved = () => ({ ...this.stopped(), ...placed(this.staged()) });
  /** Which of a restoration's files somebody else wrote, in a sentence, or null. One that isn't there is nobody's. */
  private async foreign(): Promise<string | null> {
    const [should, found] = [this.approved(), this.stopped()];
    const now = await this.now(Object.keys(should));
    const names = Object.keys(should).filter((name) => ![null, should[name], found[name]].includes(now[name]!));
    return names.length ? byOthers(names) : null;
  }
  /** What of a restoration's files isn't in place as it was prepared, in a sentence, or null. */
  private async misplaced(): Promise<string | null> {
    this.nothingBeside();
    const should = this.approved();
    const now = await this.now(Object.keys(should));
    const wrong = Object.keys(should).filter((name) => now[name] !== should[name]);
    return wrong.length ? `Not in place as prepared: ${wrong.join(", ")}.` : null;
  }
  /** Everything of the present ledger in its one file: no part of it is left beside another, and it can be told by its digest. */
  private async inOneFile(): Promise<void> {
    const ledger = join(this.c.dataDir, LEDGER);
    if (!existsSync(ledger)) throw new Error("There is no ledger in the data folder.");
    for (const end = Date.now() + LEDGER_MS; ; await wait(100))
      try {
        const db = new DatabaseSync(ledger);
        try {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE");
        } finally {
          db.close();
        }
        return this.nothingBeside();
      } catch (error) {
        // Windows can have the files of a program that has just ended open for a moment.
        if (Date.now() > end) throw new Error(`Another program still has the ledger open. (${(error as Error).message})`);
      }
  }
  private nothingBeside() {
    const ledger = join(this.c.dataDir, LEDGER);
    for (const beside of ["-wal", "-shm", "-journal"]) if (existsSync(ledger + beside)) throw new Error("Another program still has the ledger open.");
  }

  /**
   * Opens the gate, starts the version, and looks whether it is what was approved. That everything belongs together is
   * looked at right before the gate is opened. It throws where it doesn't: then nothing was started.
   */
  private async finish(): Promise<Deployment> {
    const { c, body } = this;
    const wrong: string[] = [];
    let whole = false;
    try {
      await this.step("start", async () => {
        // The last moment to say no, unless this restoration has replaced the ledger already.
        const broken = (await this.pastTheTurn()) ? null : await this.wayBack();
        const wrongBefore = broken ?? (await this.unclear(true));
        if (wrongBefore) throw new Error(wrongBefore);
        whole = true;
        c.say("Starting it again.");
        gate.open(c.dataDir);
        c.at?.("start: the gate is open");
        if (!(await c.host.running())) await c.host.start(body.start);
        c.history.note(this.id, { downTo: Date.now() });
      });
      const checks = await this.step("verify", () => this.verify());
      c.history.note(this.id, { checksAfter: checks });
      wrong.push(...checks.filter((x) => !x.ok).map((x) => `${x.name}: ${x.detail}`));
    } catch (error) {
      if (!whole) throw error;
      wrong.push((error as Error).message);
    }
    await this.clear();
    // The version, its data and the checkpoint stay as they are. Whether to go back is the owner's to say.
    return c.history.end(this.id, wrong.length ? "failed" : "done", wrong.join(" ") || null);
  }

  /** Finishes one that was cut short past the turn: what wasn't finished is done again. */
  async forward(): Promise<Deployment> {
    this.c.say("It was cut short after it had taken effect. Finishing it.");
    try {
      // Also once more, where a file is gone that was in place.
      if (this.steps("data", "begun") && !this.opened && (!this.steps("data", "done") || (await this.misplaced()))) await this.step("data", () => this.data());
      return await this.finish();
    } catch (error) {
      throw this.unfinished((error as Error).message);
    }
  }

  /** Puts back what this run changed, and starts the version that was there. */
  async back(why: string): Promise<Deployment> {
    const { c, body, installation, work } = this;
    c.say(`Putting back what was there: ${why}`);
    let detail = why;
    if (!this.steps("back", "done"))
      await this.step("back", async () => {
        if (this.steps("code", "begun")) await installation.move(body.from, { at: this.deployment.startedAt, other: body.to.commit!, keep: work });
        if (this.steps("packages", "begun")) installation.restorePackages(join(work, "version"), join(work, "former"));
        for (const name of [LEDGER, KEPT, ...body.settings]) rmSync(join(c.dataDir, `${name}.next`), { force: true }); // a copy that was never put in place
        const schema = schemaOf(join(c.dataDir, LEDGER));
        if (this.steps("code", "begun") && schema !== body.schema.now) throw new Error(`The ledger has schema ${schema}, and not ${body.schema.now}.`);
      });
    if (this.steps("stop", "begun")) {
      gate.open(c.dataDir);
      c.at?.("back: the gate is open");
      try {
        if (!(await c.host.running())) await c.host.start(body.start);
        c.history.note(this.id, { downTo: Date.now() });
      } catch (error) {
        detail += ` Starting it again failed: ${(error as Error).message}`;
      }
    }
    // Nothing was replaced, so it isn't needed. Whether it could be used is still said wherever it is shown.
    if (c.history.of(this.id)!.checkpoint) await this.wayBack();
    // The packages it had taken for going back are there for the next time.
    const [taken, former] = [join(work, "version", "node_modules"), this.formerPackages()];
    if (former && existsSync(taken) && !existsSync(former)) {
      mkdirSync(dirname(former), { recursive: true });
      renameSync(taken, former);
    }
    await this.clear();
    return c.history.end(this.id, "undone", detail);
  }
  /** What was only prepared. The former packages stay with the run: going back needs them. */
  private async clear() {
    for (const made of ["version", LEDGER, KEPT]) await scrap(join(this.work, made));
  }

  private async verify(): Promise<Check[]> {
    const { c, body } = this;
    const out: Check[] = [];
    const add = (name: string, ok: boolean, detail: string) => out.push({ name, ok, detail });
    const running = await c.host.running();
    add("The engine answers", running !== null, running ? `Process ${running.pid}.` : "Nothing answers for this data folder.");
    if (running) {
      // Its own word for the version it is, where it is one that writes that down.
      const since = this.deployment.startedAt;
      let own = c.history.runOf(running.pid, since);
      if (await this.installation.records(body.to.commit!))
        for (const end = Date.now() + RECORDS_MS; !own && Date.now() < end; own = c.history.runOf(running.pid, since)) await wait(100);
      const folder = await engineFolder(c, running.pid, since);
      const right = folder !== null && same(folder, body.folder) && (own === null || (same(own.folder, body.folder) && own.commit === body.to.commit));
      const says = own && own.commit !== body.to.commit ? `, as ${own.commit?.slice(0, 8) ?? "an unknown version"}` : "";
      add("It runs from the approved installation", right, folder ? `From ${folder}${says}.` : "It can't be told from which folder it was started.");
    }
    const now = await this.installation.now();
    add("The approved version is installed", now.commit === body.to.commit && now.tree === body.to.tree && !now.changed, describe(now));
    try {
      const { schema, rows } = inspect(join(c.dataDir, LEDGER));
      add("The ledger has the schema that was planned", schema === body.schema.after, `Schema ${schema}.`);
      const before = c.history.checkpoints().find((x) => x.id === c.history.of(this.id)!.checkpoint);
      const had = body.mode === "code-and-data" ? this.staged().rows : before ? manifestOf(before).ledger.rows : {};
      const expected = JSON.parse(this.steps("upgrade", "done")?.detail ?? "[]") as string[];
      const emptied = Object.keys(had).filter((t) => had[t] && !rows[t] && !expected.includes(t));
      add("The ledger is whole", true, `${Object.keys(rows).length} tables.`);
      add("No table was emptied unexpectedly", !emptied.length, emptied.length ? `Emptied or removed: ${emptied.join(", ")}.` : "None.");
    } catch (error) {
      add("The ledger is whole", false, (error as Error).message);
    }
    const broken = await this.wayBack();
    add("The checkpoint from before can be used", !broken, broken ?? "All of it was read again.");
    return out;
  }
}

function sync(path: string): void {
  const file = openSync(path, "r+");
  try {
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}
/** A copy beside the file it is to replace, so that what is left is one rename. One that a run cut short had made is still good. */
async function beside(from: string, to: string, sha: string): Promise<void> {
  const next = `${to}.next`;
  if (!existsSync(next) || (await shaOf(next)) !== sha) copyFileSync(from, next);
  sync(next);
  if ((await shaOf(next)) !== sha) throw new Error(`${from} isn't what was put aside there, or wasn't copied whole.`);
}
async function renamed(from: string, to: string): Promise<void> {
  for (let tries = 0; ; tries++) {
    try {
      return renameSync(from, to);
    } catch (error) {
      // A scanner or an indexer may have it open for a moment.
      if (tries >= 50) throw error;
      await wait(100);
    }
  }
}
const describe = (v: Version & { changed: boolean }) => `${v.commit?.slice(0, 8) ?? "Unknown"}${v.changed ? ", with changes of its own" : ""}.`;
