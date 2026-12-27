// Carries an approved plan out, one recorded step after another, and settles one that was cut short (ADR 0010,
// decision 10). It runs outside the engine it stops. What may be undone and what is finished depends on one point only:
//
//   a deployment      until the new version is started, everything is put back as it was. After that it is finished.
//   a restoration     until the ledger is replaced, the same. After that it is finished.
//
// Nothing else happens by itself. A version whose checks fail stays, and says so: going back is a plan of its own.
import { copyFileSync, existsSync, fsyncSync, closeSync, mkdirSync, openSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { inspect, isSetting, LEDGER, manifestOf, room, schemaOf, shaOf, takeCheckpoint, verifyCheckpoint } from "./checkpoint.ts";
import type { Authorization, Check, Deployment, DeploymentHistory, Plan, Version } from "./history.ts";
import { Installation } from "./installation.ts";
import type { PlanBody } from "./plan.ts";

/** The engine, from outside. */
export interface Host {
  /** The engine that answers for this data folder now, and the version it says it is, or null. */
  running(): Promise<{ pid: number } | null>;
  /** Ends it, and the app that would start it again. Resolves once it is gone. */
  stop(): Promise<void>;
  /** Starts the installed version, and resolves once it answers. */
  start(how: PlanBody["start"]): Promise<void>;
}
export interface Carry {
  dataDir: string;
  history: DeploymentHistory;
  host: Host;
  /** Asks the owner about exactly this plan. Null: they said no, or nothing. */
  approve(plan: Plan): Promise<Extract<Authorization, { kind: "approved" }> | null>;
  /** Installs a version's packages in a folder that has its files. */
  install(folder: string): Promise<void>;
  say(text: string): void;
  /** Called at every point where a run can be cut short. Only tests and experiments give one. */
  at?(point: string): void;
}

export class Refused extends Error {}
const CHECKPOINTS = "checkpoints";
const bodyOf = (plan: Plan) => plan.body as PlanBody;

/** Only one command works on a data folder at a time. The lock is the file system's: it goes with the program that has it. */
function alone(dataDir: string): DatabaseSync {
  return exclusive(join(dataDir, "deployment-lock.sqlite"), "Another command is carrying a deployment out.");
}
/** The engine's own lock. While it is held, no engine starts on this data folder. */
async function engineLock(dataDir: string): Promise<DatabaseSync> {
  for (let tries = 0; ; tries++) {
    try {
      return exclusive(join(dataDir, "engine-lock.sqlite"), "An engine still has the data folder.");
    } catch (error) {
      if (tries >= 50) throw error;
      await wait(100);
    }
  }
}
function exclusive(file: string, said: string): DatabaseSync {
  const lock = new DatabaseSync(file);
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    throw (error as { errcode?: number }).errcode === 5 ? new Refused(said) : error;
  }
}

/** Carries a plan out. Throws `Refused` when nothing was begun. */
export async function carryOut(c: Carry, planId: string): Promise<Deployment> {
  const lock = alone(c.dataDir);
  try {
    const plan = c.history.planned(planId);
    if (!plan) throw new Refused("There is no such plan.");
    if (c.history.running()) throw new Refused("A deployment was cut short. Settle it first: recover.");
    await stillSo(c, plan);
    c.say("Waiting for the owner's approval.");
    const authorization = await c.approve(plan);
    if (!authorization) throw new Refused("The owner didn't approve it. Nothing was changed.");
    // The owner may have taken their time.
    await stillSo(c, plan);
    const body = bodyOf(plan);
    const { folder, from, to, pulls, restores } = body;
    const run = new Run(c, body, c.history.begin(plan, authorization, { folder, from, to, pulls, restores }));
    c.history.note(run.id, { checksBefore: body.checks });
    return await run.all();
  } finally {
    lock.close();
  }
}

/** Settles a run that was cut short. Null when there is none. It asks nothing: it finishes what was approved, or puts back what was there. */
export async function recover(c: Carry): Promise<Deployment | null> {
  const lock = alone(c.dataDir);
  try {
    const cut = c.history.running();
    if (!cut) return null;
    const plan = cut.plan && c.history.planned(cut.plan);
    if (!plan) throw new Error("Its plan isn't whole. Nothing was changed.");
    const run = new Run(c, bodyOf(plan), cut);
    return (await run.pastTheTurn()) ? await run.forward() : await run.back("It was cut short before it had any effect.");
  } finally {
    lock.close();
  }
}

/** Whether what the plan was made from is still so. */
async function stillSo(c: Carry, plan: Plan): Promise<void> {
  const body = bodyOf(plan);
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

class Run {
  readonly id: string;
  private readonly c: Carry;
  private readonly body: PlanBody;
  private readonly deployment: Deployment;
  private readonly installation: Installation;
  /** What this run prepares and puts aside. */
  private readonly work: string;

  constructor(c: Carry, body: PlanBody, deployment: Deployment) {
    this.c = c;
    this.body = body;
    this.deployment = deployment;
    this.id = deployment.id;
    this.installation = new Installation(body.folder);
    this.work = join(c.dataDir, CHECKPOINTS, `${deployment.id}.work`);
  }

  private async step<T>(name: string, run: () => Promise<T> | T): Promise<T> {
    this.c.history.step(this.id, name, "begun");
    this.c.at?.(`${name}: begun`);
    try {
      const result = await run();
      this.c.at?.(`${name}: before it is recorded`);
      this.c.history.step(this.id, name, "done");
      this.c.at?.(`${name}: done`);
      return result;
    } catch (error) {
      this.c.history.step(this.id, name, "failed", (error as Error).message);
      throw error;
    }
  }
  private steps(name: string, state: "begun" | "done") {
    return this.c.history.of(this.id)!.steps.some((s) => s.step === name && s.state === state);
  }

  async all(): Promise<Deployment> {
    const { c, body, installation, work } = this;
    let lock: DatabaseSync | null = null;
    try {
      if (body.packages)
        await this.step("prepare", async () => {
          c.say("Preparing the version's packages.");
          const version = join(work, "version");
          await installation.export(body.to.commit!, version);
          // Going back, the former packages are still where that deployment put them.
          const former = body.restores && join(c.dataDir, CHECKPOINTS, `${body.restores}.work`, "former", "node_modules");
          if (former && existsSync(former)) renameSync(former, join(version, "node_modules"));
          else await c.install(version);
        });
      await this.step("stop", async () => {
        c.say("Stopping Agent Connector.");
        c.history.note(this.id, { downFrom: Date.now() });
        await c.host.stop();
        lock = await engineLock(c.dataDir);
      });
      await this.step("checkpoint", async () => {
        c.say("Making a checkpoint of everything as it is now.");
        const runtime = { ...installation.runtime(), packages: await installation.packages(body.from.commit!) };
        const { manifest: _, ...taken } = await takeCheckpoint({ dataDir: c.dataDir, into: join(c.dataDir, CHECKPOINTS), version: body.from, runtime });
        c.history.checkpoint(taken);
        c.history.verified(taken.id, null);
        c.history.note(this.id, { checkpoint: taken.id });
      });
      if (body.packages) await this.step("packages", () => installation.swapPackages(join(work, "version"), join(work, "former")));
      await this.step("code", () => installation.move(body.to));
      if (body.mode === "code-and-data") await this.step("data", () => this.data());
    } catch (error) {
      (lock as DatabaseSync | null)?.close();
      if (await this.pastTheTurn()) return this.finish(error as Error);
      return await this.back((error as Error).message);
    }
    (lock as DatabaseSync | null)?.close();
    return this.finish();
  }

  /** Whether what this run did can no longer be undone without losing something. */
  async pastTheTurn(): Promise<boolean> {
    if (this.steps("start", "begun") || this.steps("data", "done")) return true;
    // Somebody started the version by hand, and it has upgraded the ledger or is at work.
    if (this.steps("code", "begun") && this.body.mode === "code" && (await this.opened())) return true;
    if (!this.steps("data", "begun")) return false;
    // It was cut short while it replaced the ledger. That is one rename: the file is the checkpoint's, or it isn't.
    return (await shaOf(join(this.c.dataDir, LEDGER))) === this.source().manifest.ledger.sha256;
  }
  private async opened(): Promise<boolean> {
    if (schemaOf(join(this.c.dataDir, LEDGER)) !== this.body.schema.now) return true;
    return (await this.installation.now()).commit === this.body.to.commit && (await this.c.host.running()) !== null;
  }
  private source() {
    const taken = this.c.history.checkpoints().find((x) => x.id === this.body.checkpoint?.id && x.digest === this.body.checkpoint.digest);
    if (!taken) throw new Error("The checkpoint of this plan isn't on record.");
    return { folder: taken.folder, manifest: manifestOf(taken) };
  }

  /** The ledger and the settings of the checkpoint, each put in place by one rename. What was there is in the checkpoint just made. */
  private async data(): Promise<void> {
    const { folder, manifest } = this.source();
    const { dataDir } = this.c;
    const ledger = join(dataDir, LEDGER);
    if ((await shaOf(ledger)) !== manifest.ledger.sha256) {
      // Everything of the present one in its one file first, so no part of it is left beside another.
      const db = new DatabaseSync(ledger);
      try {
        db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode = DELETE");
      } finally {
        db.close();
      }
      for (const beside of ["-wal", "-shm"]) if (existsSync(ledger + beside)) throw new Error("Another program still has the ledger open.");
      await this.place(join(folder, LEDGER), ledger, manifest.ledger.sha256);
      this.c.at?.("data: the ledger is replaced");
    }
    for (const [name, { sha256 }] of Object.entries(manifest.files)) {
      const to = join(dataDir, name);
      if (!isSetting(name) || (existsSync(to) && (await shaOf(to)) === sha256)) continue;
      await this.place(join(folder, "files", name), to, sha256);
      this.c.at?.("data: a setting is replaced");
    }
  }
  private async place(from: string, to: string, sha: string): Promise<void> {
    const next = `${to}.next`;
    copyFileSync(from, next);
    const file = openSync(next, "r+");
    try {
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    if ((await shaOf(next)) !== sha) throw new Error("A file wasn't copied whole.");
    for (let tries = 0; ; tries++) {
      try {
        return renameSync(next, to);
      } catch (error) {
        // A scanner or an indexer may have it open for a moment.
        if (tries >= 50) throw error;
        await wait(100);
      }
    }
  }

  /**
   * Starts the version and looks whether it is what was approved. Past the turn it is started also after a mistake:
   * the owner is better off with a version that runs and says what is wrong than with none.
   */
  private async finish(mistake: Error | null = null): Promise<Deployment> {
    const { c, body } = this;
    const wrong = mistake ? [mistake.message] : [];
    try {
      await this.step("start", async () => {
        c.say("Starting it again.");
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
    if (this.steps("data", "begun") && !this.steps("start", "begun"))
      try {
        const lock = await engineLock(this.c.dataDir);
        try {
          await this.step("data", () => this.data());
        } finally {
          lock.close();
        }
      } catch (error) {
        return this.finish(error as Error);
      }
    return this.finish();
  }

  /** Puts back what this run changed, and starts the version that was there. */
  async back(why: string): Promise<Deployment> {
    const { c, body, installation, work } = this;
    c.say(`Putting back what was there: ${why}`);
    await this.step("back", async () => {
      const lock = this.steps("stop", "begun") && !(await c.host.running()) ? await engineLock(c.dataDir) : null;
      try {
        if (this.steps("code", "begun")) {
          mkdirSync(work, { recursive: true });
          await installation.move(body.from, this.deployment.startedAt, join(work, "left.patch"));
        }
        if (this.steps("packages", "begun")) installation.restorePackages(join(work, "version"), join(work, "former"));
        for (const f of [LEDGER]) rmSync(join(c.dataDir, `${f}.next`), { force: true }); // a copy that was never put in place
      } finally {
        lock?.close();
      }
    });
    if (this.steps("stop", "begun")) {
      if (!(await c.host.running())) await c.host.start(body.start);
      c.history.note(this.id, { downTo: Date.now() });
    }
    this.clear();
    return c.history.end(this.id, "undone", why);
  }
  /** What was only prepared. The former packages stay with the run: going back needs them. */
  private clear() {
    rmSync(join(this.work, "version"), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  private async verify(): Promise<Check[]> {
    const { c, body } = this;
    const out: Check[] = [];
    const add = (name: string, ok: boolean, detail: string) => out.push({ name, ok, detail });
    const running = await c.host.running();
    add("The engine answers", running !== null, running ? `Process ${running.pid}.` : "Nothing answers for this data folder.");
    const now = await this.installation.now();
    add("The approved version is installed", now.commit === body.to.commit && now.tree === body.to.tree && !now.changed, describe(now));
    const ledger = join(c.dataDir, LEDGER);
    try {
      const { schema, rows } = inspect(ledger);
      add("The ledger has the schema that was planned", schema === body.schema.after, `Schema ${schema}.`);
      const before = c.history.checkpoints().find((x) => x.id === (body.mode === "code-and-data" ? body.checkpoint!.id : c.history.of(this.id)!.checkpoint));
      const had = before ? manifestOf(before).ledger.rows : {};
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
const describe = (v: Version & { changed: boolean }) => `${v.commit?.slice(0, 8) ?? "Unknown"}${v.changed ? ", with changes of its own" : ""}.`;
