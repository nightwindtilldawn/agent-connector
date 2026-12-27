// Carries an approved plan out, one recorded step after another, and settles one that was cut short (ADR 0010,
// decision 10). It runs outside the engine it stops.
//
// From the moment the engine has ended until everything in the data folder and the installation belongs together again,
// the gate is closed (src/deployment/gate.ts): no version can be started on it, by whoever, also while no command runs.
// So a run that was cut short finds things as it left them. What it does then depends on one point only:
//
//   a deployment      until the new version may start, everything is put back as it was. After that it is finished.
//   a restoration     until the ledger is replaced, the same. After that it is finished.
//
// Each step says first that it begins, checks at its end that what it was for is so, and only then that it is done. Where
// what is found is neither what was there nor what was meant to be, nothing is done, and the owner is told what it is.
// Nothing else happens by itself. A version whose checks fail stays, and says so: going back is a plan of its own.
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { inspect, LEDGER, manifestOf, room, schemaOf, shaOf, takeCheckpoint, verifyCheckpoint } from "./checkpoint.ts";
import * as gate from "./gate.ts";
import { type Authorization, type Check, type Deployment, type DeploymentHistory, digestOf, type Plan, type Version } from "./history.ts";
import { Installation } from "./installation.ts";
import { type PlanBody, restoredLedger } from "./plan.ts";

/** The engine, from outside. */
export interface Host {
  /** The engine that answers for this data folder now, or null. */
  running(): Promise<{ pid: number } | null>;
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
  return new Run(c, plan, cut);
}

/** Whether what the plan was made from is still so. */
async function stillSo(c: Carry, body: PlanBody): Promise<void> {
  if (body.blockers.length) throw new Refused(body.blockers[0]!);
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
  rows: Record<string, number>;
  settings: Record<string, string | null>;
}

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
  private steps(name: string, state: "begun" | "done") {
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
      // Nothing writes any more. What was approved has to be so still.
      await stillSo(c, body);
      await this.step("checkpoint", async () => {
        c.say("Making a checkpoint of everything as it is now.");
        const runtime = { ...installation.runtime(), packages: await installation.packages(body.from.commit!) };
        const { manifest: _, ...taken } = await takeCheckpoint({ dataDir: c.dataDir, into: join(c.dataDir, CHECKPOINTS), version: body.from, runtime });
        c.history.checkpoint(taken);
        c.history.verified(taken.id, null);
        c.history.note(this.id, { checkpoint: taken.id });
      });
      if (body.mode === "code-and-data") await this.step("stage", () => this.stage(), digestOf);
      if (body.packages) await this.step("packages", () => installation.swapPackages(join(work, "version"), join(work, "former")));
      await this.step("code", () => installation.move(body.to));
      if (body.mode === "code-and-data") await this.step("data", () => this.data());
    } catch (error) {
      if (await this.pastTheTurn()) throw this.unfinished(error as Error);
      return this.back((error as Error).message);
    }
    return this.finish();
  }
  private unfinished = (error: Error) => new Error(`${error.message} It isn't finished, and nothing starts before it is. Try again with:\n${this.c.settle}`);
  private formerPackages() {
    const { restores } = this.body;
    return restores && join(this.c.dataDir, CHECKPOINTS, `${restores}.work`, "former", "node_modules");
  }

  /** Whether what this run did can no longer be undone without losing something. */
  async pastTheTurn(): Promise<boolean> {
    if (this.steps("back", "begun")) return false;
    // It is recorded before the gate is opened. So whatever the new version did to the ledger comes after it.
    if (this.steps("start", "begun")) return true;
    // It was cut short while it replaced the ledger. That is one rename: the file is the prepared one, or it isn't.
    return this.steps("data", "begun") !== null && (await this.swapped());
  }
  private swapped = async () => (await shaOf(join(this.c.dataDir, LEDGER))) === this.staged().ledger;

  /** Why it can't be told how far a run came, or null. Everything it left is behind the closed gate, so anything else is somebody's. */
  async unclear(): Promise<string | null> {
    const { c, body } = this;
    if (this.steps("start", "begun") || this.steps("back", "done") || !this.steps("stop", "begun")) return null;
    if (this.steps("stop", "done")) {
      if (!gate.closed(c.dataDir)?.includes(this.id)) return "The data folder was opened to engines while this wasn't finished.";
      if (await c.host.running()) return "An engine runs on the data folder, though it is closed.";
    }
    const { commit, changed } = await this.installation.now();
    if (commit !== body.from.commit && commit !== body.to.commit)
      return `The installation is at ${commit?.slice(0, 8) ?? "an unknown version"}, which this had nothing to do with.`;
    if (changed && !this.steps("code", "begun")) return "Files of the installation were changed by somebody else.";
    if (this.steps("data", "begun") && (await this.swapped())) return null;
    const schema = schemaOf(join(c.dataDir, LEDGER));
    return schema === body.schema.now ? null : `The ledger has schema ${schema}, and this left it at ${body.schema.now}.`;
  }

  private source() {
    const taken = this.c.history.checkpoints().find((x) => x.id === this.body.checkpoint?.id && x.digest === this.body.checkpoint.digest);
    if (!taken) throw new Error("The checkpoint of this plan isn't on record.");
    return { folder: taken.folder, manifest: manifestOf(taken) };
  }
  private staged(): Staged {
    const staged = JSON.parse(readFileSync(join(this.work, STAGED), "utf8")) as Staged;
    if (digestOf(staged) !== this.steps("stage", "done")?.detail) throw new Error("What was prepared isn't what is on record.");
    return staged;
  }

  /**
   * Prepares the ledger and the settings to be put in place, beside the present ones. The engine has ended, so what
   * would be lost is final now. Where that is more than the owner approved, they are asked again about exactly this.
   */
  private async stage(): Promise<Staged> {
    const { c, work } = this;
    const { folder } = this.source();
    c.say("Preparing the ledger to go back to.");
    const present = c.history.checkpoints().find((x) => x.id === c.history.of(this.id)!.checkpoint)!;
    const ledger = join(work, LEDGER);
    mkdirSync(work, { recursive: true });
    const { scope, lost, stays } = await restoredLedger(join(folder, LEDGER), join(present.folder, LEDGER), ledger);
    const more = Object.keys({ ...scope, ...this.body.scope }).filter((what) => scope[what] !== this.body.scope[what]);
    if (more.length) {
      const plan = c.history.plan(this.plan.kind, this.plan.by, { ...this.body, scope, lost, stays });
      const since = `Changed after you approved: ${more.join(", ")}.`;
      c.say(`${since} Asking again.`);
      const authorization = await c.approve(plan, since);
      if (!authorization) throw new Error(`${since} Going on wasn't approved.`);
      c.history.approved(this.id, plan, authorization);
      this.plan = plan;
    }
    const settings: Staged["settings"] = {};
    for (const name of this.body.settings) {
      const was = join(folder, "files", name);
      settings[name] = existsSync(was) ? await shaOf(was) : null;
    }
    sync(ledger);
    const staged = { ledger: await shaOf(ledger), rows: inspect(ledger).rows, settings };
    writeFileSync(join(work, STAGED), JSON.stringify(staged));
    sync(join(work, STAGED));
    return staged;
  }

  /** Puts all of it in place, each file by one rename. What was there is in the checkpoint just made. Done twice, it changes nothing more. */
  private async data(): Promise<void> {
    const { dataDir } = this.c;
    const staged = this.staged();
    const ledger = join(dataDir, LEDGER);
    if ((await shaOf(ledger)) !== staged.ledger) {
      // Everything of the present one in its one file first, so no part of it is left beside another.
      const db = new DatabaseSync(ledger);
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE");
      } finally {
        db.close();
      }
      this.nothingBeside(ledger);
      await place(join(this.work, LEDGER), ledger, staged.ledger);
      this.c.at?.("data: the ledger is replaced");
    }
    for (const [name, sha] of Object.entries(staged.settings)) {
      const to = join(dataDir, name);
      if (sha === null) {
        const aside = join(this.work, "aside", name);
        mkdirSync(dirname(aside), { recursive: true });
        if (existsSync(to)) await renamed(to, aside);
      } else if (!existsSync(to) || (await shaOf(to)) !== sha) await place(join(this.source().folder, "files", name), to, sha);
      this.c.at?.("data: a setting is replaced");
    }
    // All of it, or nothing may open it.
    this.nothingBeside(ledger);
    const wrong = [];
    if ((await shaOf(ledger)) !== staged.ledger) wrong.push(LEDGER);
    for (const [name, sha] of Object.entries(staged.settings))
      if ((existsSync(join(dataDir, name)) ? await shaOf(join(dataDir, name)) : null) !== sha) wrong.push(name);
    if (wrong.length) throw new Error(`Not in place as prepared: ${wrong.join(", ")}.`);
  }
  private nothingBeside(ledger: string) {
    for (const beside of ["-wal", "-shm", "-journal"]) if (existsSync(ledger + beside)) throw new Error("Another program still has the ledger open.");
  }

  /** Everything belongs together: opens the gate, starts the version, and looks whether it is what was approved. */
  private async finish(): Promise<Deployment> {
    const { c, body } = this;
    const wrong: string[] = [];
    try {
      await this.step("start", async () => {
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
      wrong.push((error as Error).message);
    }
    this.clear();
    // The version, its data and the checkpoint stay as they are. Whether to go back is the owner's to say.
    return c.history.end(this.id, wrong.length ? "failed" : "done", wrong.join(" ") || null);
  }

  /** Finishes one that was cut short past the turn: what wasn't finished is done again. */
  async forward(): Promise<Deployment> {
    this.c.say("It was cut short after it had taken effect. Finishing it.");
    if (this.steps("data", "begun") && !this.steps("data", "done"))
      try {
        await this.step("data", () => this.data());
      } catch (error) {
        throw this.unfinished(error as Error);
      }
    return this.finish();
  }

  /** Puts back what this run changed, and starts the version that was there. */
  async back(why: string): Promise<Deployment> {
    const { c, body, installation, work } = this;
    c.say(`Putting back what was there: ${why}`);
    let detail = why;
    if (!this.steps("back", "done"))
      await this.step("back", async () => {
        if (this.steps("code", "begun")) {
          mkdirSync(work, { recursive: true });
          await installation.move(body.from, this.deployment.startedAt, join(work, "left.patch"));
        }
        if (this.steps("packages", "begun")) installation.restorePackages(join(work, "version"), join(work, "former"));
        rmSync(join(c.dataDir, `${LEDGER}.next`), { force: true }); // a copy that was never put in place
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
    // The packages it had taken for going back are there for the next time.
    const [taken, former] = [join(work, "version", "node_modules"), this.formerPackages()];
    if (former && existsSync(taken) && !existsSync(former)) {
      mkdirSync(dirname(former), { recursive: true });
      renameSync(taken, former);
    }
    this.clear();
    return c.history.end(this.id, "undone", detail);
  }
  /** What was only prepared. The former packages stay with the run: going back needs them. */
  private clear() {
    for (const made of ["version", LEDGER]) rmSync(join(this.work, made), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  private async verify(): Promise<Check[]> {
    const { c, body } = this;
    const out: Check[] = [];
    const add = (name: string, ok: boolean, detail: string) => out.push({ name, ok, detail });
    const running = await c.host.running();
    add("The engine answers", running !== null, running ? `Process ${running.pid}.` : "Nothing answers for this data folder.");
    const now = await this.installation.now();
    add("The approved version is installed", now.commit === body.to.commit && now.tree === body.to.tree && !now.changed, describe(now));
    try {
      const { schema, rows } = inspect(join(c.dataDir, LEDGER));
      add("The ledger has the schema that was planned", schema === body.schema.after, `Schema ${schema}.`);
      const before = c.history.checkpoints().find((x) => x.id === c.history.of(this.id)!.checkpoint);
      const had = body.mode === "code-and-data" ? this.staged().rows : before ? manifestOf(before).ledger.rows : {};
      const emptied = Object.keys(had).filter((t) => had[t] && !rows[t]);
      const planned = body.checks.some((x) => emptied.length && emptied.every((t) => x.detail.includes(t)));
      add(
        "The ledger is whole and no record is gone",
        !emptied.length || planned,
        emptied.length ? `Emptied or removed: ${emptied.join(", ")}.` : `${Object.keys(rows).length} tables.`,
      );
    } catch (error) {
      add("The ledger is whole and no record is gone", false, (error as Error).message);
    }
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
async function place(from: string, to: string, sha: string): Promise<void> {
  const next = `${to}.next`;
  copyFileSync(from, next);
  sync(next);
  if ((await shaOf(next)) !== sha) throw new Error("A file wasn't copied whole.");
  await renamed(next, to);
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
