// Milestone 5: is an installation whole after a deployment or a restoration was cut short anywhere, and does the owner
// see beforehand exactly what a restoration loses?
//
//   node experiments/development/rollback.ts [cuts | foreign | meanwhile | inside | held | looks | returns | again | names | linked | controls | random | offsets | plain | loss | real]
//
// `cuts` kills the command at every point it passes, tries to start the application on what is left, and settles it; and
// kills the settling too. `foreign` kills at every point of a restoration, and then somebody else writes one of the files
// it is about: results/rollback-foreign-before.json is the same with the code of 0ffcb62d. `meanwhile` kills nothing:
// somebody else writes one of the files at every point the command passes, or while it asks the owner again
// (results/rollback-meanwhile-before.json: the code of 499bbbe1). `inside` is the same for the files of the checkpoints
// and those the command prepares, and looks whether what the command itself put aside can be gone back to afterwards
// (results/rollback-inside-before.json: the code of 0b0401a4, rollback-wayback-before.json: that of 942eb72d). `held`:
// another program has a file open that the command wants to replace, and does something before it lets go of it. `looks`: it
// does that while the command looks at everything for the last time before it opens the gate. `returns`: the same on the
// way back (results/rollback-held-before.json and so on: the code of 5bad005e). In these five it is written
// down what there was after the stop, with what somebody else wrote since, what the version tried, what was put in place,
// and what was there when the gate was opened. That is judged, whatever the command says of itself at the end.
// `controls` turns that round: the experiment itself changes something just before the judge looks, and the judge has to
// find it. `again`: putting back is cut short, begun again, cut short again and settled, where the setting that was there
// has the very bytes of the one that goes back, was missing, or is made anew in between
// (results/rollback-again-before.json: the code of e934cac8). `names`: a file has two names for a moment as it gets its
// place, and another program has it open by the one in the run's folder, for 400 ms or until the command has ended: no
// engine may get a file that has a second name (results/rollback-names-before.json: the code of fdacce2f). `linked`: the
// second name is somebody else's, anywhere. It has to stay, and nothing may be started on that file, not even as it is
// (results/rollback-linked-before.json: the code of 7ff49af1).
// `random` kills at any moment,
// with a ledger large enough that copying it takes a while. Its first run killed at 42 moments and found one fault: see
// results/rollback-random-before.json, and answered() in host.ts. `offsets` does the same at fixed times after two of the
// points, where such faults were found or can be expected.
// `plain` does the same work as it was done by hand before: the baseline. `loss` compares the preview with a count of
// its own, on the real ledger's tables at their real size. `real` moves this very repository, installed in a disposable
// folder, from main to this branch and back, with its real engine. Each installation, ledger and engine is the
// experiment's own. No production folder is opened.
//
// Before any part a deployment and a restoration run that nobody disturbs. Where they don't end as done, as on a drive
// without hard links, nothing that follows would say anything: then the answer is INCONCLUSIVE, the exit code 2, and no
// result is written. Each part also says what has to have come up in it.
import { execFileSync, fork } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { freemem } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { type Carry, carryOut, recover, settleAsItIs } from "../../src/deployment/carry.ts";
import { copyLedger, LEDGER, manifestOf, tablesOf, verifyCheckpoint } from "../../src/deployment/checkpoint.ts";
import * as gate from "../../src/deployment/gate.ts";
import { DeploymentHistory } from "../../src/deployment/history.ts";
import { type PlanBody, planDeployment, planRestoration, restoredLedger } from "../../src/deployment/plan.ts";
import { kindOf, ruleOf } from "../../src/deployment/reconcile.ts";
import { installed, rehearsalHost } from "../../test/deployment-app.ts";
import { tempDir } from "../../test/temp-dir.ts";
import { type Chance, chance, lab, measured, reached, report, round, spread, type Verdict } from "./lab.ts";

const CUT = resolve(import.meta.dirname, "../../test/deployment-cut.ts");
const KINDS = ["deployment", "deployment with packages", "restoration", "restoration with packages"] as const;
type Kind = (typeof KINDS)[number];
type App = ReturnType<typeof installed>;

/** Everything that has to belong together. The exact version: any other than the two is said to be what it is. */
const generation = (a: App, target: string) => ({
  at: { [a.versions.one]: "one", [target]: "later" }[a.at()] ?? a.at(),
  files: a.repo.git(["status", "--porcelain"]),
  schema: a.schema(),
  messages: a.messages().length,
  name: a.named(),
  minutes: JSON.parse(readFileSync(join(a.dataDir, "session-limits.json"), "utf8")).minutes as number,
  packages: a.packages(),
});
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const FORMER = { at: "one", files: "", schema: 1, messages: 1, name: "First name", minutes: 30, packages: "one" };
const later = (packages: boolean) => ({ at: "later", files: "", schema: 2, messages: 2, name: "Second name", minutes: 60, packages: packages ? "two" : "one" });

/** An installation just before what is to be cut short, and its plan. `rows`: how much the ledger holds besides. */
async function ready(scope: { after(fn: () => void): void }, kind: Kind, rows = 0) {
  const a = installed(scope);
  await a.host.start();
  a.write("before");
  a.named("First name");
  if (rows)
    a.ledger((db) =>
      db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${rows}) INSERT INTO sessions SELECT 'k' || i, hex(randomblob(500)) FROM n`),
    );
  const packages = kind.endsWith("packages");
  const target = packages ? a.versions.packages : a.versions.two;
  let plan = await planDeployment(a.history, a.ask, target);
  // What a deployment begins with, and what it ends with: the same records under the later version.
  let [before, after] = [FORMER, { ...FORMER, at: "later", schema: 2, packages: packages ? "two" : "one" }];
  if (kind.startsWith("restoration")) {
    const d = await carryOut(a.carry, plan.id);
    a.write("since");
    a.named("Second name");
    writeFileSync(join(a.dataDir, "session-limits.json"), '{ "minutes": 60 }\n');
    plan = await planRestoration(a.history, a.ask, d.id, { settings: ["session-limits.json"] });
    [before, after] = [later(packages), FORMER];
  }
  return { a, plan, before, after, target };
}

/**
 * Runs the command, or the settling, in a program that is killed: at a point, some milliseconds after one ("point +120"),
 * or that long after its first point. Says which points it passed, and how long it took from the first.
 */
function command(a: App, what: string, cut: string | number | null): Promise<{ passed: string[]; ms: number; killed: boolean }> {
  let began = performance.now();
  const passed: string[] = [];
  const later = typeof cut === "string" ? /^(.*) \+(\d+)$/.exec(cut) : null;
  const child = fork(CUT, [a.folder, a.dataDir, what, ...(typeof cut === "string" && !later ? [cut] : [])], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let said = "";
  child.stderr!.on("data", (d) => (said += d));
  let timer: NodeJS.Timeout | undefined;
  child.on("message", (point) => {
    if (!passed.length) began = performance.now();
    const ms = later ? (point === later[1] ? Number(later[2]) : null) : typeof cut === "number" && !passed.length ? cut : null;
    if (ms !== null) timer = setTimeout(() => child.kill("SIGKILL"), ms);
    passed.push(String(point));
  });
  return new Promise((done, fail) =>
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code !== 0 && cut === null) return fail(new Error(said));
      // Killed by Windows it ends with 1 and says nothing; with an error it says so.
      if (said) return fail(new Error(said));
      done({ passed, ms: performance.now() - began, killed: code !== 0 });
    }),
  );
}

interface Outcome {
  kind: Kind;
  cut: string | number;
  then: string | null;
  /**
   * What came of starting the application on what was left: the closed gate refused it, it ran already or was started, on
   * what, or it didn't start for another reason, which is named.
   */
  opened: "closed" | "running" | "whole" | "MIXED" | string;
  /** For a cut by the clock in the step that moves the version: how far the files were when the command had ended. */
  files: "not moved" | "partly" | "moved" | null;
  state: string;
  end: "before" | "after" | "MIXED";
  runs: boolean;
  recoveryMs: number;
}
async function cutShort(kind: Kind, cut: string | number, then: string | null, rows = 0): Promise<Outcome | null> {
  return lab(async (scope) => {
    const { a, plan, before, after, target } = await ready(scope, kind, rows);
    const { killed } = await command(a, plan.id, cut);
    if (!killed) return null; // it was faster
    if (!a.history.running()) return null; // killed before it began anything
    let files: Outcome["files"] = null;
    if (/^code: begun \+/.test(String(cut))) {
      const now = generation(a, target);
      files = now.files ? "partly" : now.at === before.at ? "not moved" : "moved";
    }
    const which = () => {
      const now = generation(a, target);
      return same(now, before) ? "before" : same(now, after) ? "after" : (`MIXED` as const);
    };
    let opened: Outcome["opened"];
    if (await a.host.running()) opened = which() === "MIXED" ? "MIXED" : "running";
    else
      opened = await a.host.start().then(
        () => (which() === "MIXED" ? "MIXED" : "whole"),
        (error: Error) => (gate.closed(a.dataDir) && /not a database/.test(error.message) ? "closed" : `failed: ${error.message}`),
      );
    if (then) await command(a, "recover", then);
    const began = performance.now();
    const settled = await recover(a.carry);
    const state = settled?.state ?? a.history.list(1)[0]!.state;
    return { kind, cut, then, opened, files, state, end: which(), runs: (await a.host.running()) !== null, recoveryMs: round(performance.now() - began, 0) };
  });
}

/**
 * Somebody else's row in the ledger. Windows can still have a file of a program that was just killed open for a moment.
 * Where there is no ledger at that moment, theirs is a new one.
 */
function byHand(a: App) {
  if (!existsSync(join(a.dataDir, LEDGER)))
    a.ledger((db) => db.exec("CREATE TABLE agent_messages (id INTEGER PRIMARY KEY, text TEXT); CREATE TABLE workstreams (id TEXT, name TEXT)"));
  for (let tries = 1; ; tries++)
    try {
      return void a.write("by hand");
    } catch (error) {
      if (tries === 20) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
      if (a.messages().includes("by hand")) return;
    }
}
interface Meddled {
  cut: string;
  file: string;
  /** What the next command made of it: its state, or that it refused. */
  came: "undone" | "done" | "refused" | string;
  /** Whether what they wrote is still there, and whether an engine runs. */
  kept: boolean;
  runs: boolean;
  /** Once they have moved a file that it refused for: what the command after that made of it. */
  then: "as before" | "MIXED" | null;
}
/** A restoration that is cut short, and one of its files that somebody else writes before it is settled. */
async function meddled(cut: string, file: string): Promise<Meddled | null> {
  return lab(async (scope) => {
    const { a, plan, before, target } = await ready(scope, "restoration");
    if (!(await command(a, plan.id, cut)).killed || !a.history.running()) return null;
    const at = join(a.dataDir, file);
    if (file !== LEDGER) writeFileSync(at, '{ "minutes": 10 }\n');
    else byHand(a);
    const came = await recover(a.carry).then(
      (d) => String(d?.state),
      (error: Error) => (/nothing was changed|isn't finished/.test(error.message) ? "refused" : `failed: ${error.message}`),
    );
    const kept = file === LEDGER ? a.messages().includes("by hand") : JSON.parse(readFileSync(at, "utf8")).minutes === 10;
    const runs = (await a.host.running()) !== null;
    if (came !== "refused") return { cut, file, came, kept, runs, then: null };
    renameSync(at, join(a.dataDir, "theirs"));
    const state = await recover(a.carry).then(
      (d) => d?.state,
      () => null,
    );
    return { cut, file, came, kept, runs, then: state === "undone" && same(generation(a, target), before) ? "as before" : "MIXED" };
  });
}

interface Crossed {
  kind: Kind;
  point: string;
  file: string;
  state: string;
  /** Whether the checkpoint that the command made after the stop has what they wrote. Then it was tried, and asked about. */
  aside: boolean;
  /** Whether it was in the live file when the gate was opened for the approved version. Null: it never was opened for it. */
  started: boolean | null;
  /** Whether it is there at the end, as they wrote it. */
  kept: boolean;
  /** Whether the version and the schema are those from before, the approved ones, or neither. */
  is: "before" | "approved" | "neither";
  went: Went;
}
/** What a command went by, read here at the moment it did, and not taken from what it says. Rows are named by a digest of all of them. */
interface Went {
  /** The rows that the version tried. "changed": they were others when it had tried them. Null: it never tried any. */
  tried: string | null;
  /** The rows of the ledger that got the present one's place. Null: none did. */
  placed: string | null;
  /** What there was when the gate was opened, for which version, and what of it isn't what it has to be. Null: it wasn't. */
  opened: { for: "approved" | "former"; rows: string; schema: number; version: string; edited: boolean; setting: string | null; wayBack: boolean; wrong: string[] } | null;
}
const LIMITS = "session-limits.json";
const textOf = (file: string) => (existsSync(file) ? readFileSync(file, "utf8") : null);
const shaOfFile = (file: string) => (existsSync(file) ? createHash("sha256").update(readFileSync(file)).digest("hex") : null);
/** A digest of every row of a ledger, or null where there is none. */
function rowsIn(file: string): string | null {
  if (!existsSync(file)) return null;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const all = tablesOf(db).map((table) => [table, db.prepare(`SELECT * FROM "${table}"`).all()]);
    return createHash("sha256").update(JSON.stringify([db.prepare("PRAGMA user_version").get(), all])).digest("hex").slice(0, 12);
  } finally {
    db.close();
  }
}
/** The folder of this run's own, and where it has a file that is to be put in place: the former code had it elsewhere. */
const workOf = (a: App) => join(a.dataDir, "checkpoints", `${a.history.list(1)[0]!.id}.work`);
const prepared = (a: App, name: string) => [join(workOf(a), "next", name), join(a.dataDir, `${name}.next`), join(workOf(a), name)].find((f) => existsSync(f) && readFileSync(f, "utf8") !== MINE);
/** Whether every file of the run's own checkpoint is as its list says. */
function wayBack(a: App): boolean {
  const made = a.history.checkpoints().find((x) => x.id === a.history.list(1)[0]!.checkpoint)!;
  const { ledger, files } = manifestOf(made);
  return shaOfFile(join(made.folder, LEDGER)) === ledger.sha256 && Object.entries(files).every(([name, f]) => shaOfFile(join(made.folder, "files", name)) === f.sha256);
}
/** Writes down what a run goes by. `note` is called at each point, before anybody does something there, and `after` it. */
function watched(scope: { after(fn: () => void): void }, a: App, kind: Kind, target: string) {
  const went: Went = { tried: null, placed: null, opened: null };
  const [from, to] = [a.at(), kind.startsWith("restoration") ? a.versions.one : target];
  const live = join(a.dataDir, LEDGER);
  // What there is once the engine has ended, kept by the experiment itself: the former version has to get exactly this
  // back. What somebody else writes after that is written into this too, by the same words.
  const copy = join(tempDir(scope, "ac-as-it-was-"), LEDGER);
  let was: { setting: string | null; kept: string | null } | null = null;
  const tries = () => {
    const made = a.history.checkpoints().find((x) => x.id === a.history.list(1)[0]!.checkpoint)!;
    return rowsIn(kind.startsWith("restoration") ? prepared(a, LEDGER)! : join(made.folder, LEDGER));
  };
  const opens = (what: "approved" | "former") => {
    const setting = textOf(join(a.dataDir, LIMITS));
    const now = { for: what, rows: rowsIn(live)!, schema: a.schema(), version: a.at(), edited: a.repo.git(["status", "--porcelain", "--untracked-files=no"]) !== "", setting, wayBack: wayBack(a) };
    // A deployment has nothing to do with the settings: the version starts with those there are.
    const approved = kind.startsWith("restoration") ? '{ "minutes": 30 }\n' : setting;
    const right: Record<string, boolean> =
      what === "approved"
        ? { rows: now.rows === went.tried, placed: went.placed === null || went.placed === went.tried, version: now.version === to, files: !now.edited, setting: setting === approved, "way back": now.wayBack }
        : { rows: now.rows === rowsIn(copy), version: now.version === from, files: !now.edited, setting: setting === was!.setting, "what stays": shaOfFile(join(a.dataDir, "kept-records.db")) === was!.kept };
    right["one name"] = [LEDGER, LIMITS, "kept-records.db"].map((name) => join(a.dataDir, name)).every((file) => !existsSync(file) || statSync(file).nlink === 1);
    went.opened = { ...now, wrong: Object.keys(right).filter((x) => !right[x]) };
  };
  return {
    went,
    /** Somebody else has written one of the files, by the experiment's hand. */
    theirs(file: string) {
      if (!was) return;
      if (file === LIMITS) was.setting = textOf(join(a.dataDir, LIMITS));
      else if (file !== LEDGER) was.kept = shaOfFile(join(a.dataDir, file));
      else {
        const db = new DatabaseSync(copy);
        db.exec("INSERT INTO agent_messages (text) VALUES ('by hand')");
        db.close();
      }
    },
    note(here: string) {
      if (here === "stop: the engine has ended") {
        // Windows can still have the files of the engine open for a moment. That isn't what is measured here.
        for (let tries = 1; !existsSync(copy); tries++) {
          const db = new DatabaseSync(live, { readOnly: true });
          try {
            db.prepare("VACUUM INTO ?").run(copy);
          } catch (error) {
            rmSync(copy, { force: true });
            if (tries === 50) throw new Error(`The experiment can't read the ledger: ${(error as Error).message}`);
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
          } finally {
            db.close();
          }
        }
        was = { setting: textOf(join(a.dataDir, LIMITS)), kept: shaOfFile(join(a.dataDir, "kept-records.db")) };
      }
      if (here.endsWith(": the version has tried it") && tries() !== went.tried) went.tried = "changed";
      if (here === "data: the ledger is replaced") went.placed = rowsIn(live);
      if (here === "start: the gate is open") opens("approved");
      if (here === "back: the gate is open" && was && !went.opened) opens("former");
    },
    after(here: string) {
      if (here.endsWith(": the version tries it")) went.tried = tries();
    },
  };
}
/** Where the gate was opened, it was on what that version tried, or was there before, and nothing else. */
const openedRight = (o: { went: Went }) => !o.went.opened?.wrong.length;
const ASKED = "the owner is asked again";
const THEIRS = '{ "minutes": 10 }\n';
const MINE = "mine\n";
const EDIT = "// by hand\n";
/** Whether a file, the ledger or another, has what somebody else wrote. */
function has(file: string): boolean {
  if (!existsSync(file)) return false;
  if (!file.endsWith(LEDGER)) return readFileSync(file, "utf8") === THEIRS;
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare("SELECT 1 FROM agent_messages WHERE text = 'by hand'").get() !== undefined;
  } finally {
    db.close();
  }
}
/** Which version and schema an application is at after a command: those from before it, the approved ones, or neither. */
function which(a: App, kind: Kind, target: string): Crossed["is"] {
  const now = generation(a, target);
  const [back, there] = kind === "restoration" ? ["later", "one"] : ["one", "later"];
  const at = (name: string) => now.at === name && now.schema === (name === "one" ? 1 : 2);
  return at(back!) ? "before" : at(there!) ? "approved" : "neither";
}
/**
 * A command that runs to its end, and what somebody else does at one point of it. Before the stop something was recorded
 * that the plan doesn't know, so a restoration asks the owner once more, which can take any time.
 */
async function during(a: App, plan: string, watch: ReturnType<typeof watched>, point: string, act: () => void, seen: (here: string) => void = () => {}) {
  const d = await carryOut(
    {
      ...a.carry,
      approve: async (p, since) => {
        if (since === null) a.named("Before the stop");
        else if (point === ASKED) act();
        return a.carry.approve(p, since);
      },
      at: (here) => {
        watch.note(here);
        seen(here);
        if (here === point) act();
        watch.after(here);
      },
    },
    plan,
  ).catch((error: Error) => ({ state: `stopped: ${error.message}` }));
  if ("detail" in d && d.detail?.startsWith("The experiment can't")) throw new Error(d.detail);
  return d.state;
}
async function crossed(kind: Kind, point: string, file: string): Promise<Crossed> {
  return lab(async (scope) => {
    const { a, plan, target } = await ready(scope, kind);
    const at = join(a.dataDir, file);
    let started: boolean | null = null;
    const watch = watched(scope, a, kind, target);
    const state = await during(
      a,
      plan.id,
      watch,
      point,
      () => {
        file === LEDGER ? byHand(a) : writeFileSync(at, THEIRS);
        watch.theirs(file);
      },
      (here) => {
        if (here === "start: the gate is open") started = has(at);
      },
    );
    const run = a.history.list(1)[0]!;
    const made = a.history.checkpoints().find((x) => x.id === run.checkpoint);
    const aside = made !== undefined && has(join(made.folder, ...(file === LEDGER ? [LEDGER] : ["files", file])));
    return { kind, point, file, state, aside, started, kept: has(at), is: which(a, kind, target), went: watch.went };
  });
}

/** The first two are the way back from what the command does. The others are only what it takes something from. */
const INSIDE = ["the ledger it put aside", "the setting it put aside", "the ledger it prepared", "the setting it prepared", "the ledger to go back to", "the setting to go back to"] as const;
interface Inside {
  kind: Kind;
  point: string;
  what: (typeof INSIDE)[number];
  state: string;
  /** Whether what they changed is in the live files at the end. */
  arrived: boolean;
  /** Whether what the command put aside is whole at the end, by a reading of its own. */
  whole: boolean;
  /** Whether the record says that it isn't. */
  said: boolean;
  /** Whether a plan that goes back to it, with its data, has nothing in its way. Null: nothing was carried out. */
  back: boolean | null;
  is: Crossed["is"];
  went: Went;
}
/** The same, and what they write is a file of a checkpoint, or one that the command prepared. Null: it isn't there at that point. */
async function inside(kind: Kind, point: string, what: Inside["what"]): Promise<Inside | null> {
  return lab(async (scope) => {
    const { a, plan, target } = await ready(scope, kind);
    const earlier = (plan.body as PlanBody).checkpoint?.id;
    const folder = (id: string | null | undefined) => a.history.checkpoints().find((x) => x.id === id)?.folder ?? "nowhere";
    let done = false;
    const watch = watched(scope, a, kind, target);
    const state = await during(a, plan.id, watch, point, () => {
      const run = a.history.running()!;
      const file = {
        "the ledger it put aside": join(folder(run.checkpoint), LEDGER),
        "the setting it put aside": join(folder(run.checkpoint), "files", "session-limits.json"),
        "the ledger it prepared": prepared(a, LEDGER) ?? "nowhere",
        "the setting it prepared": prepared(a, "session-limits.json") ?? "nowhere",
        "the ledger to go back to": join(folder(earlier), LEDGER),
        "the setting to go back to": join(folder(earlier), "files", "session-limits.json"),
      }[what];
      if (!existsSync(file)) return;
      done = true;
      if (!file.endsWith(LEDGER)) return writeFileSync(file, THEIRS);
      const db = new DatabaseSync(file);
      db.exec("UPDATE agent_messages SET text = 'by hand'");
      db.close();
    });
    if (!done) return null;
    const [is, arrived] = [which(a, kind, target), has(join(a.dataDir, LEDGER)) || has(join(a.dataDir, "session-limits.json"))];
    const run = a.history.list(1)[0]!;
    const made = a.history.checkpoints().find((x) => x.id === run.checkpoint)!;
    const [whole, said] = [(await verifyCheckpoint(made)) === null, made.problem !== null];
    const carried = state === "done" || state === "failed";
    const back = carried ? !((await planRestoration(a.history, a.ask, run.id, { data: true })).body as PlanBody).blockers.length : null;
    return { kind, point, what, state, arrived, whole, said, back, is, went: watch.went };
  });
}

/** What another program does, and which file it writes with that, if it is one of the application's. */
const DEEDS = {
  "nothing more": null,
  "writes the ledger": LEDGER,
  "writes the setting": "session-limits.json",
  "changes the ledger that is prepared": null,
  "changes the setting that is prepared": null,
  "damages the ledger of the run's checkpoint": null,
  "damages a file of the run's checkpoint": null,
  "moves the checkout": null,
  "edits a file of the installation": null,
} as const;
type Deed = keyof typeof DEEDS;
interface Moment {
  kind: Kind;
  /** The point after which it happens. A run that is to go back is made to fail before it. */
  point: string;
  /** The file it has open from that point on, for 350 ms. Null: none, and it acts at that point, or so many ms after it. */
  open: string | null;
  ms: number;
  deed: Deed;
  state: string;
  /** Before the gate was opened; after that, and before the command looked at what runs; or later, when it can't know of it. */
  when: "before" | "after" | "later";
  /** Whether what it wrote is there at the end, as it wrote it. Null: it wrote neither the ledger nor a setting, nor a file of the version. */
  kept: boolean | null;
  /** Whether the files that lay beside those of the application all the time are as they were. */
  beside: boolean;
  /** Whether an engine runs at the end. */
  runs: boolean;
  /** Whether a check failed afterwards, so the record says that something is wrong. */
  said: boolean;
  is: Crossed["is"];
  went: Went;
}
/** Null: what it was to change wasn't there at that point. */
async function moment(kind: Kind, point: string, open: string | null, ms: number, deed: Deed): Promise<Moment | null> {
  return lab(async (scope) => {
    const { a, plan, target } = await ready(scope, kind);
    const watch = watched(scope, a, kind, target);
    const beside = [LEDGER, "session-limits.json", "kept-records.db"].map((name) => join(a.dataDir, `${name}.next`));
    for (const file of beside) writeFileSync(file, MINE);
    let when: Moment["when"] = "before";
    let looked = false;
    let missing = false;
    let waits: Promise<void> | undefined;
    const act = (theirs: DatabaseSync | null) => {
      when = looked ? "later" : watch.went.opened ? "after" : "before";
      const run = a.history.list(1)[0]!;
      const own = a.history.checkpoints().find((x) => x.id === run.checkpoint)!;
      const change = (file: string | undefined) => {
        if (!file) return void (missing = true);
        if (!file.includes(LEDGER)) return writeFileSync(file, THEIRS);
        const db = new DatabaseSync(file);
        db.exec("UPDATE agent_messages SET text = 'by hand'");
        db.close();
      };
      if (deed === "writes the ledger") theirs && open === LEDGER ? theirs.exec("INSERT INTO agent_messages (text) VALUES ('by hand')") : byHand(a);
      if (deed === "writes the setting") writeFileSync(join(a.dataDir, LIMITS), THEIRS);
      if (DEEDS[deed]) watch.theirs(DEEDS[deed]);
      if (deed === "changes the ledger that is prepared") change(prepared(a, LEDGER));
      if (deed === "changes the setting that is prepared") change(prepared(a, "session-limits.json"));
      if (deed === "damages the ledger of the run's checkpoint") change(join(own.folder, LEDGER));
      if (deed === "damages a file of the run's checkpoint") change(join(own.folder, "files", "session-limits.json"));
      if (deed === "moves the checkout") a.repo.git(["switch", "-q", "--detach", a.versions.broken]);
      if (deed === "edits a file of the installation") appendFileSync(join(a.folder, "src", "db.ts"), EDIT);
    };
    const begins = () => {
      if (waits) return;
      let theirs: DatabaseSync | null = null;
      if (open) {
        // A program that doesn't let anybody take the file away while it has it open, as most on Windows.
        theirs = new DatabaseSync(join(a.dataDir, open));
        try {
          theirs.prepare("SELECT count(*) FROM agent_messages").get();
        } catch {
          // The setting is no database. It is open all the same.
        }
      }
      const acts = () => {
        try {
          act(theirs);
        } finally {
          theirs?.close();
        }
      };
      waits = ms ? wait(ms).then(acts) : Promise.resolve(acts());
    };
    const goesBack = point.startsWith("back: ");
    const state = await during(a, plan.id, watch, point, begins, (here) => {
      if (here === "verify: before it is recorded" || here === "back: what runs was looked at") looked = true;
      if (goesBack && here === (kind === "restoration" ? "data: done" : "code: done")) throw new Error("Made up, so that it goes back.");
    });
    looked = true;
    if (!waits) throw new Error(`It never came to ${point}.`);
    await waits;
    if (missing) return null;
    const file = DEEDS[deed];
    const edited = deed.startsWith("edits") ? readFileSync(join(a.folder, "src", "db.ts"), "utf8").endsWith(EDIT) : null;
    const kept = file ? has(join(a.dataDir, file)) : edited;
    const [is, runs, said] = [which(a, kind, target), (await a.host.running()) !== null, a.history.list(1)[0]!.checksAfter.some((c) => !c.ok)];
    return { kind, point, open, ms, deed, state, when, kept, beside: beside.every((f) => existsSync(f) && readFileSync(f, "utf8") === MINE), runs, said, is, went: watch.went };
  });
}

/** What is planted just before the judge looks, and what it has to call wrong then. */
const PLANTED = {
  nothing: null,
  "a row is gone": "rows",
  "a row says something else": "rows",
  "the setting is gone": "setting",
  "the setting is another": "setting",
  "what stays is another": "what stays",
  "the checkout is at another commit": "version",
  "a file of the version is edited": "files",
  "the way back is damaged": "way back",
  "another ledger was put in place": "placed",
  "the ledger has a second name": "one name",
} as const;
type Planted = keyof typeof PLANTED;
interface Control {
  kind: Kind;
  goes: "forward" | "back";
  planted: Planted;
  state: string;
  /** What the judge found. Null: the gate was never opened, so it had nothing to judge. */
  wrong: string[] | null;
}
async function control(kind: Kind, goes: Control["goes"], planted: Planted): Promise<Control> {
  return lab(async (scope) => {
    const { a, plan, target } = await ready(scope, kind);
    const judge = watched(scope, a, kind, target);
    const rows = (file: string, sql: string) => {
      const db = new DatabaseSync(file);
      db.exec(sql);
      db.close();
    };
    const live = join(a.dataDir, LEDGER);
    const plant = () => {
      if (planted === "a row is gone") rows(live, "DELETE FROM agent_messages");
      if (planted === "a row says something else") rows(live, "UPDATE agent_messages SET text = 'other'");
      if (planted === "the setting is gone") rmSync(join(a.dataDir, LIMITS));
      if (planted === "the setting is another") writeFileSync(join(a.dataDir, LIMITS), THEIRS);
      if (planted === "what stays is another") writeFileSync(join(a.dataDir, "kept-records.db"), MINE);
      if (planted === "the ledger has a second name") linkSync(live, join(workOf(a), "..", "second.db"));
      if (planted === "the checkout is at another commit") a.repo.git(["switch", "-q", "--detach", a.versions.plain]);
      if (planted === "a file of the version is edited") appendFileSync(join(a.folder, "src", "db.ts"), EDIT);
      if (planted === "the way back is damaged") rows(join(a.history.checkpoints().find((x) => x.id === a.history.list(1)[0]!.checkpoint)!.folder, LEDGER), "DELETE FROM agent_messages");
    };
    const note = (here: string) => {
      if (here === (goes === "back" ? "back: the gate is open" : "start: the gate is open")) plant();
      if (here !== "data: the ledger is replaced" || planted !== "another ledger was put in place") return judge.note(here);
      // Only the judge sees it: the command finds the very bytes that it had put there.
      const bytes = readFileSync(live);
      rows(live, "DELETE FROM agent_messages");
      judge.note(here);
      writeFileSync(live, bytes);
    };
    const state = await during(a, plan.id, { ...judge, note }, "", () => {}, (here) => {
      if (goes === "back" && here === (kind === "restoration" ? "data: done" : "code: done")) throw new Error("Made up, so that it goes back.");
    });
    return { kind, goes, planted, state, wrong: judge.went.opened?.wrong ?? null };
  });
}

/** The setting there is when the engine has ended, before a restoration puts the approved one in its place. */
const THERE = { "another one": '{ "minutes": 60 }\n', "one with the approved one's bytes": '{ "minutes": 30 }\n', none: null, "none, and the approved one's bytes made anew in between": null } as const;
interface Again {
  there: keyof typeof THERE;
  first: string;
  then: string;
  /** How often putting it back was cut short at that point. */
  cut: number;
  state: string;
  went: Went;
}
/** A restoration that ends at one point and is put back, and that is cut short twice. Null: it never came to that point. */
async function again(there: Again["there"], first: string, then: string): Promise<Again | null> {
  return lab(async (scope) => {
    const { a, plan, target } = await ready(scope, "restoration");
    const watch = watched(scope, a, "restoration", target);
    const limits = join(a.dataDir, LIMITS);
    let [back, cut] = [false, 0];
    const at = (here: string) => {
      if (here === "stop: the engine has ended") THERE[there] === null ? rmSync(limits) : writeFileSync(limits, THERE[there]);
      watch.note(here);
      if (!back && here === first) {
        back = true;
        throw new Error("Made up, so that it goes back.");
      }
      if (back && here === then && cut < 2) throw new Error(`Cut short, ${++cut}.`);
      watch.after(here);
    };
    const c: Carry = { ...a.carry, at };
    const says = (error: Error) => ({ state: `stopped: ${error.message}` });
    let d: { state: string } | null = await carryOut(c, plan.id).catch(says);
    for (let i = 0; i < 3 && d?.state.startsWith("stopped: Cut short"); i++) {
      if (there.endsWith("in between") && !existsSync(limits)) {
        writeFileSync(limits, '{ "minutes": 30 }\n');
        watch.theirs(LIMITS);
      }
      d = await recover(c).catch(says);
    }
    return cut ? { there, first, then, cut, state: d!.state, went: watch.went } : null;
  });
}

interface Named {
  goes: "forward" | "back";
  file: string;
  point: string;
  /** For how long another program has it open. Null: until the command has ended. */
  hold: number | null;
  /** Whether there was such a file in the run's folder at that point, so that it could be opened. */
  held: boolean;
  state: string;
  /** What the next command made of it, where the first one stopped. */
  then: string | null;
  went: Went;
  /** How many names the ledger and the setting have at the end. */
  links: number[];
}
/** A restoration, and a program that opens the prepared file, or the one that was moved, by its name in the run's folder. */
async function names(goes: Named["goes"], file: string, point: string, hold: number | null): Promise<Named> {
  return lab(async (scope) => {
    const { a, plan, target } = await ready(scope, "restoration");
    const watch = watched(scope, a, "restoration", target);
    let reader: DatabaseSync | null = null;
    const at = (here: string) => {
      watch.note(here);
      if (here === point) {
        const there = (goes === "forward" ? ["next", "placed"] : ["aside"]).map((folder) => join(workOf(a), folder, file)).find((f) => existsSync(f));
        if (there) {
          const theirs = new DatabaseSync(there, { readOnly: true });
          reader = theirs;
          try {
            theirs.prepare("SELECT count(*) FROM agent_messages").get();
          } catch {
            // The setting is no database. It is open all the same.
          }
          if (hold !== null) setTimeout(() => theirs.close(), hold);
        }
      }
      if (goes === "back" && here === "data: done") throw new Error("Made up, so that it goes back.");
      watch.after(here);
    };
    const says = (error: Error) => ({ state: `stopped: ${error.message}` });
    const { state } = await carryOut({ ...a.carry, at }, plan.id).catch(says);
    if (hold === null) (reader as DatabaseSync | null)?.close();
    const then = state.startsWith("stopped") ? ((await recover({ ...a.carry, at: (here) => watch.note(here) }).catch(says))?.state ?? null) : null;
    const links = [LEDGER, LIMITS].map((name) => statSync(join(a.dataDir, name)).nlink);
    return { goes, file, point, hold, held: reader !== null, state, then, went: watch.went, links };
  });
}

interface Linked {
  kind: Kind;
  goes: "forward" | "back";
  file: string;
  point: string;
  ms: number;
  /** What settles a run that stops: going on with it, or leaving it as it is. */
  by: "recover" | "as it is";
  /** Whether the gate was open already when the name was given. */
  when: "before" | "after";
  state: string;
  /** Where it stopped: what the next command said while the name was there, whether an engine ran then, and what came of it once the name was gone. */
  still: string | null;
  runs: boolean;
  then: string | null;
  /** Whether nobody but the experiment took that name away. */
  kept: boolean;
  went: Went;
}
/** A command, and somebody else who gives one of the files in their places another name. */
async function linked(kind: Kind, goes: Linked["goes"], file: string, point: string, ms: number, by: Linked["by"]): Promise<Linked> {
  return lab(async (scope) => {
    const { a, plan, target } = await ready(scope, kind);
    const watch = watched(scope, a, kind, target);
    const theirs = join(a.dataDir, "fixture-copy.db");
    let when: Linked["when"] = "before";
    let waits: Promise<void> | undefined;
    const links = () => {
      when = watch.went.opened ? "after" : "before";
      linkSync(join(a.dataDir, file), theirs);
    };
    const state = await during(a, plan.id, watch, point, () => void (waits ??= ms ? wait(ms).then(links) : Promise.resolve(links())), (here) => {
      if (goes === "back" && here === (kind === "restoration" ? "data: done" : "code: done")) throw new Error("Made up, so that it goes back.");
    });
    if (!waits) throw new Error(`It never came to ${point}.`);
    await waits;
    const settles = () =>
      (by === "recover" ? recover({ ...a.carry, at: (here) => watch.note(here) }) : settleAsItIs(a.carry, async () => true)).then(
        (d) => String(d?.state),
        (error: Error) => `stopped: ${error.message}`,
      );
    const stopped = state.startsWith("stopped");
    const still = stopped ? await settles() : null;
    const runs = (await a.host.running()) !== null;
    const kept = existsSync(theirs);
    rmSync(theirs, { force: true });
    const then = stopped ? await settles() : null;
    return { kind, goes, file, point, ms, by, when, state, still, runs, then, kept, went: watch.went };
  });
}

/** Whether a command that nobody disturbs does its work here at all. */
interface Fit {
  kind: Kind;
  state: string;
  detail: string | null;
  went: Went;
}
async function undisturbed(kind: Kind): Promise<Fit> {
  return lab(async (scope) => {
    const { a, plan, target } = await ready(scope, kind);
    const watch = watched(scope, a, kind, target);
    const state = await during(a, plan.id, watch, "", () => {});
    return { kind, state, detail: a.history.list(1)[0]?.detail ?? null, went: watch.went };
  });
}
async function unfit(): Promise<string | null> {
  try {
    const all = await pool<Fit>((["deployment", "restoration"] as const).map((kind) => ({ do: "undisturbed", kind })));
    const wrong = all.find((o) => o.state !== "done" || o.went.opened?.for !== "approved" || !openedRight(o));
    return wrong ? `a ${wrong.kind} that nobody disturbed ended as ${wrong.state}: ${wrong.detail ?? wrong.went.opened?.wrong.join(" and ")}` : null;
  } catch (error) {
    return (error as Error).message;
  }
}
/** A drive that gives no file a second name, for every program that is started with this. */
const NO_LINKS = `data:text/javascript,${encodeURIComponent(
  'import fs from "node:fs"; import { syncBuiltinESMExports } from "node:module"; fs.linkSync = () => { throw Object.assign(new Error("Made up: no hard links"), { code: "ENOTSUP" }); }; syncBuiltinESMExports();',
)}`;
/** What this experiment says of itself on such a drive: its exit code and its words. */
function onSuchADrive(part: string): Promise<{ code: number | null; said: string }> {
  const { KEEP: _, ...env } = process.env;
  const child = fork(import.meta.filename, [part], { execArgv: ["--import", NO_LINKS], env, stdio: ["ignore", "pipe", "ignore", "ipc"] });
  let said = "";
  child.stdout!.on("data", (d) => (said += d));
  return new Promise((done) => child.once("close", (code) => done({ code, said })));
}

const ends = (all: ReadonlyArray<{ state: string }>) => ({
  ...Object.fromEntries(["done", "undone", "failed"].map((s) => [s, all.filter((o) => o.state === s).length])),
  stopped: all.filter((o) => o.state.startsWith("stopped")).length,
});
const settledRight = (o: { state: string; is: Crossed["is"] }) =>
  o.state === "done" ? o.is === "approved" : o.state === "undone" ? o.is === "before" : o.state.startsWith("stopped");
/** A job for each of these files at each point of a command between these two, and while the owner is asked again. */
async function between(from: string, until: string, of: (kind: Kind) => { do: string; files: readonly string[] }) {
  const kinds = ["deployment", "restoration"] as const;
  const points = await pool<{ passed: string[] }>(kinds.map((kind) => ({ do: "points", kind })));
  return kinds.flatMap((kind, i) => {
    const { passed } = points[i]!;
    const { files, ...job } = of(kind);
    // A deployment asks again only where its upgrade changes records, and the one here doesn't.
    const at = [...passed.slice(passed.indexOf(from), passed.indexOf(until)), ...(kind === "restoration" ? [ASKED] : [])];
    return at.flatMap((point) => files.map((file) => ({ ...job, kind, point, file })));
  });
}

/**
 * Does jobs in programs of their own, some at a time: each has an engine, a Git repository and a ledger. With KEEP, the
 * name of a file, what each came to is written there, and a run that was cut off goes on from it. For the same code only.
 */
async function pool<T>(jobs: readonly unknown[], most = 8): Promise<T[]> {
  const out: T[] = [];
  const keep = process.env.KEEP;
  const had = new Map((keep && existsSync(keep) ? readFileSync(keep, "utf8").trim().split("\n") : []).map((line) => JSON.parse(line) as [string, T]));
  let next = 0;
  // Each takes about 300 MB with its engines, and the computer has other work: half of what is free, and no new one while
  // little is. One of them always goes on.
  const free = () => freemem() / 2 ** 20;
  const at = Math.max(1, Math.min(most, Math.floor(free() / 800)));
  let working = 0;
  await Promise.all(
    Array.from({ length: at }, async () => {
      while (next < jobs.length) {
        if (working && free() < 1500) {
          await wait(500);
          continue;
        }
        const i = next++;
        const job = JSON.stringify(jobs[i]);
        if (had.has(job)) {
          out[i] = had.get(job)!;
          continue;
        }
        working++;
        const child = fork(import.meta.filename, ["job", job], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
        let said = "";
        child.stderr!.on("data", (d) => (said += d));
        let result: T | undefined;
        child.on("message", (m) => void (result = m as T));
        const how = await new Promise<string>((done) => child.once("close", (code, signal) => done(signal ? `ended by ${signal}` : `exit ${code}`)));
        working--;
        if (result === undefined) throw new Error(`${job}: ${said || "no answer"} (${how})`);
        out[i] = result;
        if (keep) appendFileSync(keep, `${JSON.stringify([job, result])}\n`);
      }
    }),
  );
  return out;
}

/** How much the ledger holds where a command is killed at a time and not at a point: about 45 MB. */
const ROWS = 40_000;
async function atTimes(jobs: readonly unknown[], came: Record<string, (o: Outcome) => boolean>): Promise<{ results: Record<string, unknown>; verdicts: Verdict[] }> {
  const all = (await pool<Outcome | null>(jobs, 12)).filter((o) => o !== null);
  const files = Object.fromEntries(["not moved", "partly", "moved"].map((f) => [f, all.filter((o) => o.files === f).length]));
  return {
    results: { tried: jobs.length, ...summary(all), files, each: all },
    verdicts: [...whole(all), { what: "most of them were cut short", held: all.length > jobs.length * 0.6, measured: all.length, covers: true }, reached(all, came)],
  };
}

/** One question for each of these, by its name. */
const each = <K extends string, T>(names: readonly K[], is: (name: K) => (o: T) => boolean, suffix = "") => Object.fromEntries(names.map((name) => [name + suffix, is(name)]));
const wentFor = (what: "approved" | "former") => (o: { went: Went }) => o.went.opened?.for === what;
const OPENED = { "opened for the approved version": wentFor("approved"), "opened for the former one": wentFor("former") };
const STOPPED = { "stopped, and not opened": (o: { state: string; went: Went }) => o.state.startsWith("stopped") && !o.went.opened };
const whole = (all: readonly Outcome[]): Verdict[] => [
  {
    what: "whatever was left, no version was ever started on parts that don't belong together",
    held: all.every((o) => o.opened !== "MIXED"),
    measured: all.filter((o) => o.opened === "MIXED").map((o) => `${o.kind}, ${o.cut}`),
  },
  {
    what: "and every start that failed was refused by the closed gate, for no other reason",
    held: all.every((o) => ["closed", "running", "whole", "MIXED"].includes(o.opened)),
    measured: all.filter((o) => o.opened.startsWith("failed")).map((o) => `${o.kind}, ${o.cut}: ${o.opened}`),
  },
  {
    what: "after settling it, everything is as before or as approved, never something between",
    held: all.every((o) => o.end !== "MIXED"),
    measured: all.filter((o) => o.end === "MIXED").map((o) => `${o.kind}, ${o.cut}, ${o.then}`),
  },
  {
    what: "and the record says which of the two it is, and the application runs",
    held: all.every((o) => o.runs && (o.end === "after") === (o.state === "done")),
    measured: all.filter((o) => !o.runs || (o.end === "after") !== (o.state === "done")).map((o) => `${o.kind}, ${o.cut}: ${o.state}, ${o.end}, ${o.runs}`),
  },
];
const summary = (all: readonly Outcome[]) => ({
  cut: all.length,
  putBack: all.filter((o) => o.end === "before").length,
  finished: all.filter((o) => o.end === "after").length,
  mixed: all.filter((o) => o.end === "MIXED").length,
  inBetween: {
    refusedByTheGate: all.filter((o) => o.opened === "closed").length,
    ranAlready: all.filter((o) => o.opened === "running").length,
    startedOnAWholeOne: all.filter((o) => o.opened === "whole").length,
  },
  recoveryMs: spread(all.map((o) => o.recoveryMs)),
});

type Moments = Array<{ do: "moment"; kind: Kind; point: string; open: string | null; ms: number; deed: Deed }>;
/** From that point on it looks at everything for the last time, which takes 0.2 to 0.5 s here. */
const whileItLooks = (point: string): Moments =>
  (["deployment", "restoration"] as const).flatMap((kind) =>
    (Object.keys(DEEDS) as Deed[])
      .filter((deed) => deed !== "nothing more" && !deed.includes("prepared"))
      .flatMap((deed) => [0, 60, 160].map((ms) => ({ do: "moment" as const, kind, point, open: null, ms, deed }))),
  );
async function moments(jobs: Moments, came: Record<string, (o: Moment) => boolean>): Promise<{ results: unknown; verdicts: Verdict[] }> {
  const all = (await pool<Moment | null>(jobs, 10)).filter((o) => o !== null);
  const those = (which: (o: Moment) => boolean) => all.filter(which).map((o) => `${o.kind}, ${o.point} +${o.ms}${o.open ? ` with ${o.open} open` : ""}, ${o.deed}: ${o.state.slice(0, 60)}`);
  const lost = those((o) => o.when === "before" && o.kept === false);
  const wrong = those((o) => !openedRight(o));
  const consumed = those((o) => !o.beside);
  // After the gate is open, what they did is found by the checks, and said.
  const right = (o: Moment) => o.when === "later" || (o.when === "after" && o.said) || settledRight(o);
  const count = (when: Moment["when"]) => all.filter((o) => o.when === when).length;
  return {
    results: {
      ...{ cases: all.length, when: { before: count("before"), after: count("after"), later: count("later") }, ...ends(all) },
      ...{ lost: lost.length, openedOnSomethingElse: wrong.length, consumed: consumed.length, each: all },
    },
    verdicts: [
      { what: "what another program wrote before the gate was opened is there at the end", held: !lost.length, measured: lost },
      { what: "wherever the gate was opened, it was on the rows that the version tried, the approved version and setting, and with a way back, or on what was there before", held: !wrong.length, measured: wrong },
      { what: "files that aren't the application's, beside those it replaces, are left alone", held: !consumed.length, measured: consumed },
      { what: "it ends as approved, or with the version and the schema from before, or stops and says why; and what came after the opening is said", held: all.every(right), measured: those((o) => !right(o)) },
      { what: "where it stops, nothing runs", held: all.every((o) => !o.state.startsWith("stopped") || !o.runs), measured: those((o) => o.state.startsWith("stopped") && o.runs) },
      { what: "most of it came before the gate was opened", held: count("before") > all.length / 2, measured: [count("before"), all.length], covers: true },
      reached(all, came),
    ],
  };
}

const parts: Record<string, () => Promise<{ results: unknown; verdicts: Verdict[] }>> = {
  cuts: async () => {
    // The points are the ones an uncut run passes. The settling is cut at its own.
    const points = await pool<{ passed: string[]; ms: number }>(KINDS.map((kind) => ({ do: "points", kind })));
    const jobs = KINDS.flatMap((kind, i) => points[i]!.passed.map((cut) => ({ do: "cut", kind, cut, then: null as string | null })));
    const settling = ["back: begun", "back: before it is recorded", "back: done", "back: the gate is open"];
    for (const kind of KINDS) for (const then of settling) jobs.push({ do: "cut", kind, cut: "code: done", then });
    // A restoration that has replaced everything, and is put back; and one whose version may run, and is finished.
    for (const then of [...settling, "back: a setting is moved", "back: a setting is put back", "back: the ledger is moved", "back: the ledger is put back"])
      jobs.push({ do: "cut", kind: "restoration", cut: "data: a setting is replaced", then });
    for (const then of ["start: begun", "start: the gate is open", "verify: begun"]) jobs.push({ do: "cut", kind: "restoration", cut: "start: the gate is open", then });
    const all = (await pool<Outcome | null>(jobs, 10)).filter((o) => o !== null);
    return {
      results: { points: Object.fromEntries(KINDS.map((k, i) => [k, points[i]!.passed.length])), ...summary(all), each: all },
      verdicts: [
        ...whole(all),
        { what: "the command was cut short at every one of its points", held: all.length >= jobs.length - KINDS.length, measured: [all.length, jobs.length], covers: true },
        reached(all, {
          ...each<Kind, Outcome>(KINDS, (kind) => (o) => o.kind === kind && o.end === "before", ", put back"),
          ...each<Kind, Outcome>(KINDS, (kind) => (o) => o.kind === kind && o.end === "after", ", finished"),
          ...each<string, Outcome>(["closed", "running", "whole"], (how) => (o) => o.opened === how, " in between"),
        }),
      ],
    };
  },
  foreign: async () => {
    const [{ passed }] = (await pool<{ passed: string[] }>([{ do: "points", kind: "restoration" }])) as [{ passed: string[] }];
    const jobs = passed.flatMap((cut) => ["session-limits.json", LEDGER].map((file) => ({ do: "foreign", cut, file })));
    const all = (await pool<Meddled | null>(jobs, 10)).filter((o) => o !== null);
    const those = (which: (o: Meddled) => boolean) => all.filter(which).map((o) => `${o.cut}, ${o.file}: ${o.came}`);
    const lost = those((o) => !o.kept);
    // Until the gate is opened no version has run on it: then theirs is neither the former file nor the approved one.
    const opened = passed.indexOf("start: the gate is open");
    const startedOn = those((o) => o.came === "done" && passed.indexOf(o.cut) < opened);
    return {
      results: { points: passed.length, cut: all.length, ...Object.fromEntries(["undone", "refused", "done"].map((c) => [c, those((o) => o.came === c).length])), lost: lost.length, each: all },
      verdicts: [
        { what: "what somebody else wrote is never replaced or taken back, wherever the restoration was cut short", held: !lost.length, measured: lost },
        { what: "and nothing is finished with it in place of what was approved, unless a version may have written it", held: opened > 0 && !startedOn.length, measured: startedOn },
        { what: "where it is refused, no engine is started on it", held: all.every((o) => o.came !== "refused" || !o.runs), measured: those((o) => o.came === "refused" && o.runs) },
        { what: "it is put back, refused or finished, and nothing else", held: all.every((o) => ["undone", "refused", "done"].includes(o.came)), measured: those((o) => o.came.startsWith("failed")) },
        { what: "once they have moved their file away, the next command ends with exactly what was there before", held: all.every((o) => o.then !== "MIXED"), measured: those((o) => o.then === "MIXED") },
        reached(all, Object.assign({}, ...[LIMITS, LEDGER].map((file) => each<string, Meddled>(["undone", "refused", "done"], (came) => (o) => o.file === file && o.came === came, `, ${file}`)))),
      ],
    };
  },
  meanwhile: async () => {
    const all = await pool<Crossed>(
      await between("stop: the engine has ended", "start: the gate is open", (kind) => ({ do: "crossed", files: kind === "restoration" ? [LEDGER, "session-limits.json", "kept-records.db"] : [LEDGER, "kept-records.db"] })),
      10,
    );
    const those = (which: (o: Crossed) => boolean) => all.filter(which).map((o) => `${o.kind}, ${o.point}, ${o.file}: ${o.state.slice(0, 60)}`);
    const lost = those((o) => !o.aside && !o.kept);
    const untried = those((o) => !o.aside && o.started === true);
    const [early, late] = [all.filter((o) => o.aside), all.filter((o) => !o.aside)];
    return {
      results: { cases: all.length, inTheCheckpoint: { of: early.length, ...ends(early) }, later: { of: late.length, ...ends(late) }, lost: lost.length, startedOnUntried: untried.length, each: all },
      verdicts: [
        { what: "what somebody else wrote, and the checkpoint doesn't have, is there at the end", held: !lost.length, measured: lost },
        { what: "and it is in no file that the gate is opened on for the approved version", held: !untried.length, measured: untried },
        { what: "where the checkpoint has it, the command is done, or it is still there", held: all.every((o) => !o.aside || o.state === "done" || o.kept), measured: those((o) => o.aside && o.state !== "done" && !o.kept) },
        { what: "it ends as approved, or with the version and the schema from before, or stops and says why", held: all.every(settledRight), measured: those((o) => !settledRight(o)) },
        { what: "wherever the gate was opened, it was on the rows that the version tried, the approved version and setting, and with a way back, or on what was there before", held: all.every(openedRight), measured: those((o) => !openedRight(o)) },
        reached(all, { "in the checkpoint": (o) => o.aside, "later than that": (o) => !o.aside, ...OPENED, ...STOPPED }),
      ],
    };
  },
  inside: async () => {
    // Also after the version was started: until the command looks at its checkpoint for the last time.
    const jobs = await between("checkpoint: done", "verify: before it is recorded", (kind) => ({ do: "inside", files: kind === "restoration" ? INSIDE : INSIDE.slice(0, 2) }));
    const all = (await pool<Inside | null>(jobs, 10)).filter((o) => o !== null);
    const those = (which: (o: Inside) => boolean) => all.filter(which).map((o) => `${o.kind}, ${o.point}, ${o.what}: ${o.state.slice(0, 60)}`);
    const arrived = those((o) => o.arrived);
    const opened = all.filter((o) => o.went.opened?.for === "approved");
    const passed = those((o) => !openedRight(o));
    const own = all.filter((o) => o.what.endsWith("it put aside"));
    const stranded = those((o) => o.state === "done" && !o.back);
    const unsaid = those((o) => o.whole === o.said);
    const right = (o: Inside) => settledRight(o) || (o.state === "failed" && o.is === "approved" && !o.whole && o.said);
    return {
      results: {
        cases: all.length,
        whatItPutAside: { of: own.length, ...ends(own) },
        theOthers: { of: all.length - own.length, ...ends(all.filter((o) => !own.includes(o))) },
        ...{ arrived: arrived.length, openedForTheApprovedVersion: opened.length, onSomethingElse: passed.length, doneWithNoWayBack: stranded.length, unsaid: unsaid.length, each: all },
      },
      verdicts: [
        { what: "nothing that somebody changed in a checkpoint or among what was prepared is put in place", held: !arrived.length, measured: arrived },
        { what: "wherever the gate was opened, it was on the rows that the version tried, the approved version and setting, and with a way back, or on what was there before", held: !passed.length && opened.length > 0, measured: passed },
        { what: "none is said to be done whose own checkpoint can't be gone back to", held: !stranded.length, measured: stranded },
        { what: "the record says of its own checkpoint whether it can be used, as a reading afterwards finds it", held: !unsaid.length, measured: unsaid },
        { what: "it ends as approved, or with the version and the schema from before, or says why not", held: all.every(right), measured: those((o) => !right(o)) },
        reached(all, { ...each<string, Inside>(INSIDE, (what) => (o) => o.what === what), ...OPENED }),
      ],
    };
  },
  held: () => {
    const jobs: Moments = [];
    // It wants to replace a file, or to put the former one back, and can't until the other program lets go of it.
    for (const [point, open] of [["data: begun", LEDGER], ["data: the ledger is replaced", "session-limits.json"], ["back: begun", "session-limits.json"], ["back: a setting is put back", LEDGER]] as const)
      for (const deed of Object.keys(DEEDS) as Deed[]) jobs.push({ do: "moment", kind: "restoration", point, open, ms: 350, deed });
    return moments(jobs, Object.assign({}, ...[LEDGER, LIMITS].map((file) => Object.fromEntries(Object.entries({ ...OPENED, ...STOPPED }).map(([name, is]) => [`${file}, ${name}`, (o: Moment) => o.open === file && is(o)])))));
  },
  looks: () => moments(whileItLooks("start: begun"), { ...OPENED, ...STOPPED }),
  returns: () => moments(whileItLooks("back: done"), { "opened for the former one": wentFor("former"), ...STOPPED }),
  again: async () => {
    const points = ["begun", "a setting is moved", "a setting is put back", "the ledger is moved", "the ledger is put back", "done"].map((x) => `back: ${x}`);
    const jobs = ["data: a setting is moved", "data: a setting is replaced", "start: begun"].flatMap((first) =>
      points.flatMap((then) => Object.keys(THERE).map((there) => ({ do: "again", there, first, then }))),
    );
    const all = (await pool<Again | null>(jobs, 10)).filter((o) => o !== null);
    const those = (which: (o: Again) => boolean) => all.filter(which).map((o) => `${o.first}, ${o.then}, ${o.there}: ${o.state.slice(0, 60)}, ${o.went.opened?.wrong.join(" and ")}`);
    const wrong = those((o) => !openedRight(o));
    return {
      results: { cases: all.length, cutTwice: all.filter((o) => o.cut === 2).length, ...ends(all), openedOnSomethingElse: wrong.length, each: all },
      verdicts: [
        { what: "each of them is undone in the end", held: all.every((o) => o.state === "undone"), measured: those((o) => o.state !== "undone") },
        { what: "and the gate is opened on exactly the rows, the version, the setting and the other files that were there, and on what somebody made since", held: !wrong.length && all.every((o) => o.went.opened?.for === "former"), measured: wrong },
        reached(all, { ...each<string, Again>(Object.keys(THERE), (there) => (o) => o.there === there), "cut short twice": (o) => o.cut === 2 }),
      ],
    };
  },
  names: async () => {
    const jobs = ([[LEDGER, "the ledger"], [LIMITS, "a setting"]] as const).flatMap(([file, what]) =>
      ([["forward", `data: ${what} is moved`], ["forward", `data: ${what} is replaced`], ["forward", "data: done"], ["forward", "start: begun"], ["back", `back: ${what} is moved`], ["back", `back: ${what} is put back`], ["back", "back: done"]] as const).flatMap(([goes, point]) =>
        [400, null].map((hold) => ({ do: "names", goes, file, point, hold })),
      ),
    );
    const all = await pool<Named>(jobs, 10);
    const those = (which: (o: Named) => boolean) => all.filter(which).map((o) => `${o.goes}, ${o.point}, ${o.file}, ${o.hold}: ${o.state.slice(0, 60)}, ${o.went.opened?.wrong.join(" and ")}, ${o.links}`);
    const wrong = those((o) => !openedRight(o));
    const left = those((o) => o.links.some((n) => n !== 1));
    // Kept for good, the version isn't started on it, and nor is the former one until the next command. Otherwise it is waited for.
    const forGood = (o: Named) => o.held && o.hold === null;
    const right = (o: Named) =>
      o.goes === "forward" ? o.state === (forGood(o) ? "undone" : "done") : forGood(o) ? o.state.startsWith("stopped") && o.then === "undone" : o.state === "undone";
    const kept = jobs.flatMap(({ goes, file, hold }) => ({ goes, file, hold }));
    return {
      results: { cases: all.length, held: all.filter((o) => o.held).length, ...ends(all), openedOnSomethingElse: wrong.length, secondNameLeft: left.length, each: all },
      verdicts: [
        { what: "wherever the gate was opened, each file had one name, and all of it was what it has to be", held: !wrong.length && all.every((o) => o.went.opened), measured: wrong },
        { what: "and at the end each has one name too", held: !left.length, measured: left },
        { what: "it is done where the name is let go of, and put back where it isn't; and on the way back it goes on then, or stops until the next command", held: all.every(right), measured: those((o) => !right(o)) },
        reached(all, Object.fromEntries(kept.map((k) => [`${k.goes}, ${k.file} open ${k.hold === null ? "to the end" : `for ${k.hold} ms`}`, (o: Named) => o.held && o.goes === k.goes && o.file === k.file && o.hold === k.hold]))),
      ],
    };
  },
  linked: async () => {
    const jobs: Array<{ do: "linked"; kind: Kind; goes: Linked["goes"]; file: string; point: string; ms: number; by: Linked["by"] }> = [];
    const add = (kind: Kind, goes: Linked["goes"], file: string, bys: ReadonlyArray<Linked["by"]>, points: Record<string, readonly number[]>) => {
      for (const [point, offsets] of Object.entries(points)) for (const ms of offsets) for (const by of bys) jobs.push({ do: "linked", kind, goes, file, point, ms, by });
    };
    // The offsets are within the last look, which takes 0.2 to 0.5 s here.
    for (const [file, what] of [[LEDGER, "the ledger"], [LIMITS, "a setting"]] as const) {
      add("restoration", "forward", file, ["recover"], { [`data: ${what} is replaced`]: [0], "data: done": [0], "start: begun": [0, 60, 160] });
      add("restoration", "back", file, ["recover", "as it is"], { [`back: ${what} is put back`]: [0], "back: done": [0, 60] });
    }
    add("deployment", "forward", LEDGER, ["recover", "as it is"], { "checkpoint: done": [0], "code: done": [0], "start: begun": [0, 60, 160] });
    add("deployment", "back", LEDGER, ["recover", "as it is"], { "back: done": [0, 60] });
    const all = await pool<Linked>(jobs, 10);
    const those = (which: (o: Linked) => boolean) => all.filter(which).map((o) => `${o.kind}, ${o.goes}, ${o.point} +${o.ms}, ${o.file}, ${o.by}: ${o.state.slice(0, 60)}, ${o.still?.slice(0, 60)}, ${o.then}, ${o.went.opened?.wrong.join(" and ")}`);
    const wrong = those((o) => !openedRight(o));
    const gone = those((o) => !o.kept);
    // A restoration that goes on has put another file in place, so the former one goes back under its one name. Any other
    // run has nothing else to start on.
    const right = (o: Linked) => {
      if (o.when === "after") return ["done", "undone"].includes(o.state);
      if (o.kind === "restoration" && o.goes === "forward") return o.state === "undone";
      return o.state.startsWith("stopped") && o.still!.startsWith("stopped") && !o.runs && o.then === (o.by === "recover" ? "undone" : "failed");
    };
    const early = all.filter((o) => o.when === "before");
    return {
      results: { cases: all.length, beforeTheGateWasOpened: early.length, ...ends(all), openedOnSomethingElse: wrong.length, takenAway: gone.length, each: all },
      verdicts: [
        { what: "wherever the gate was opened, each file had one name, and all of it was what it has to be", held: !wrong.length, measured: wrong },
        { what: "a name that somebody else gave stays", held: !gone.length, measured: gone },
        { what: "a restoration is put back; any other run stops, nothing runs, and the next command stops too until that name is gone", held: all.every(right), measured: those((o) => !right(o)) },
        reached(early, Object.fromEntries(jobs.map(({ kind, goes, file, by }) => [`${kind}, ${goes}, ${file}, ${by}`, (o: Linked) => o.kind === kind && o.goes === goes && o.file === file && o.by === by]))),
      ],
    };
  },
  controls: async () => {
    const kinds = ["deployment", "restoration"] as const;
    const jobs = kinds.flatMap((kind) =>
      (["forward", "back"] as const).flatMap((goes) =>
        (Object.keys(PLANTED) as Planted[])
          .filter((x) => (goes === "back" ? !["the way back is damaged", "another ledger was put in place"].includes(x) : x !== "what stays is another"))
          // A deployment puts no ledger in place, and starts with whatever settings there are.
          .filter((x) => kind === "restoration" || goes === "back" || !(x.startsWith("the setting") || x.startsWith("another ledger")))
          .map((planted) => ({ do: "control", kind, goes, planted })),
      ),
    );
    const all = await pool<Control>(jobs, 10);
    const should = (o: Control) => (PLANTED[o.planted] ? [PLANTED[o.planted]] : []);
    const those = (which: (o: Control) => boolean) => all.filter(which).map((o) => `${o.kind}, ${o.goes}, ${o.planted}: ${o.wrong?.join(" and ")}, ${o.state.slice(0, 60)}`);
    const missed = those((o) => !same(o.wrong, should(o)));
    // And the experiment itself, where nothing that it does can work.
    const { code, said } = await onSuchADrive("names");
    return {
      results: { cases: all.length, planted: all.filter((o) => should(o).length).length, missed: missed.length, withoutHardLinks: { code, said }, each: all },
      verdicts: [
        { what: "the judge names exactly what was planted, and nothing where nothing was", held: !missed.length, measured: missed },
        { what: "on a drive without hard links it says that it can't tell, and not that all is well", held: code === 2 && said.startsWith("INCONCLUSIVE") && !said.includes("held"), measured: [code, said.trim()] },
      ],
    };
  },
  random: async () => {
    const c = chance(41);
    const lasts = await pool<{ ms: number }>(KINDS.slice(0, 3).map((kind) => ({ do: "points", kind, rows: ROWS })), 3);
    const jobs = Array.from({ length: 30 }, (_, i) => ({ do: "cut", kind: KINDS[i % 3]!, cut: round(c.next() * lasts[i % 3]!.ms, 0), then: null, rows: ROWS }));
    const { results, verdicts } = await atTimes(jobs, each<Kind, Outcome>(KINDS.slice(0, 3), (kind) => (o) => o.kind === kind && o.end === "before", ", put back"));
    return { results: { lastsMs: lasts.map((l) => round(l.ms, 0)), ...results }, verdicts };
  },
  offsets: async () => {
    const jobs: Array<{ do: "cut"; kind: Kind; cut: string; then: null; rows: number }> = [];
    const rows = ROWS;
    // Where the first run of this found a fault: the engine it started is still opening the ledger.
    for (let i = 0; i < 12; i++) jobs.push({ do: "cut", kind: KINDS[(i % 2) * 2]!, cut: `start: the gate is open +${40 + 45 * i}`, then: null, rows });
    // And after the step that moves the files has begun, which takes about as long as this. How far they were is recorded.
    for (let i = 0; i < 12; i++) jobs.push({ do: "cut", kind: KINDS[(i % 2) * 2]!, cut: `code: begun +${5 + 12 * i}`, then: null, rows });
    const both = ["deployment", "restoration"] as const;
    return atTimes(jobs, {
      ...each<Kind, Outcome>(both, (kind) => (o) => o.kind === kind && o.end === "before", ", put back"),
      ...each<Kind, Outcome>(both, (kind) => (o) => o.kind === kind && o.end === "after", ", finished"),
    });
  },
  /** By hand, as deployments were done here: copy ledger.db, switch, start. Going back: copy it back, switch, start. */
  plain: async () => {
    const all = await pool<Record<string, unknown>>(
      ["nothing", "the engine", "the ledger", "the setting", "the version"].flatMap((after) => [0, 1].map((i) => ({ do: "plain", after, i }))),
      5,
    );
    const mixed = all.filter((o) => o.opened === "MIXED");
    return {
      results: { each: all, startedOnParts: mixed.length, of: all.length, copiesThatMissRecords: all.filter((o) => Number(o.missing) > 0).length },
      verdicts: [
        { what: "by hand, an interrupted restoration does start on parts that don't belong together", held: mixed.length > 0, measured: mixed.length },
        { what: "and a copy of ledger.db alone misses what was written last", held: all.some((o) => Number(o.missing) > 0), measured: all.map((o) => o.missing) },
      ],
    };
  },
  loss: () => lab(loss),
  real: () => lab(real),
};

/** The same by hand, stopped after one of its steps. Then somebody starts the application. */
async function plain(after: string): Promise<Record<string, unknown>> {
  return lab(async (scope) => {
    const { a, before, after: approved, target } = await ready(scope, "restoration");
    const copy = join(a.dataDir, "copy.db");
    // The copy from before the deployment is the checkpoint's here, so only the way back is by hand.
    const taken = a.history.checkpoints().at(-1)!;
    // What a copy of ledger.db alone has of a hundred records written just before.
    a.ledger((db) => db.exec("PRAGMA wal_autocheckpoint = 0"));
    const engine = new DatabaseSync(join(a.dataDir, LEDGER));
    engine.exec("PRAGMA wal_autocheckpoint = 0; CREATE TABLE IF NOT EXISTS copied (n INTEGER)");
    for (let i = 0; i < 100; i++) engine.exec(`INSERT INTO copied VALUES (${i})`);
    copyFileSync(join(a.dataDir, LEDGER), copy);
    const db = new DatabaseSync(copy);
    let missing = 100;
    try {
      missing = 100 - Number(db.prepare("SELECT count(*) AS n FROM copied").get()!.n);
    } catch {
      // the table itself isn't in it
    }
    db.close();
    engine.close();
    const steps: Array<[string, () => unknown]> = [
      ["the engine", () => a.host.stop()],
      ["the ledger", () => copyFileSync(join(taken.folder, LEDGER), join(a.dataDir, LEDGER))],
      ["the setting", () => copyFileSync(join(taken.folder, "files", "session-limits.json"), join(a.dataDir, "session-limits.json"))],
      ["the version", () => a.repo.git(["checkout", "-q", "--detach", a.versions.one])],
    ];
    if (after !== "nothing")
      for (const [name, step] of steps) {
        await step();
        if (name === after) break;
      }
    let opened = "closed";
    let said: string | null = null;
    await (async () => {
      if (!(await a.host.running())) await a.host.start();
      const now = generation(a, target);
      opened = same(now, before) || same(now, approved) ? "whole" : "MIXED";
      said = JSON.stringify(now);
    })().catch((error) => (said = (error as Error).message));
    return { after, missing, opened, said };
  });
}

type Column = { name: string; type: string; pk: number };
/** Values for a table's columns: by their type, the words its rule allows, or the key of a row it refers to. A table whose rules these don't meet stays empty. */
function fill(db: DatabaseSync, c: Chance, table: string, rows: number, bytes: number, tag: string) {
  const columns = db.prepare("SELECT name, type, pk FROM pragma_table_info(?)").all(table) as unknown as Column[];
  const sql = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(table)!.sql);
  const refers = db.prepare('SELECT "from" AS f, "table" AS parent, "to" AS k FROM pragma_foreign_key_list(?)').all(table) as Array<{ f: string; parent: string; k: string | null }>;
  if (new Set(refers.map((r) => r.parent)).size < refers.length) return 0; // one of two columns: not made here
  const keyOf = (parent: string) => String(db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk = 1").get(parent)?.name);
  const parents = new Map(refers.map((r) => [r.f, db.prepare(`SELECT "${r.k ?? keyOf(r.parent)}" AS k FROM "${r.parent}" LIMIT 5000`).all().map((x) => x.k as string)]));
  if ([...parents.values()].some((keys) => !keys.length)) return 0;
  const allowed = new Map(
    columns.flatMap((x) => {
      const words = new RegExp(`\\b${x.name}\\s+(?:IS NULL OR ${x.name} )?IN\\s*\\(([^)]*)\\)`, "i").exec(sql)?.[1];
      return words ? [[x.name, words.split(",").map((w) => (w.trim().startsWith("'") ? w.trim().slice(1, -1) : Number(w)))] as const] : [];
    }),
  );
  const put = db.prepare(`INSERT OR IGNORE INTO "${table}" (${columns.map((x) => `"${x.name}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`);
  let n = 0;
  for (let i = 0; i < rows; i++) {
    const values = columns.map((x) => {
      const key = Number(x.pk) > 0;
      if (parents.has(x.name)) return c.pick(parents.get(x.name)!);
      if (allowed.has(x.name)) return c.pick(allowed.get(x.name)!);
      if (/INT|REAL/i.test(x.type)) return key ? 1_000_000 + i + (tag === "since" ? 500_000 : 0) : 1 + c.whole(3);
      if (new RegExp(`json_type\\(${x.name}\\)`).test(sql)) return "[]";
      return `${tag}-${i}-${x.name}${key ? "" : "x".repeat(c.whole(bytes))}`;
    });
    try {
      n += Number(put.run(...values).changes);
    } catch {
      return n;
    }
    if (i === 30 && !n) return 0; // a rule these values never meet
  }
  return n;
}
/** Every row of a ledger, by table and key, read and compared here and not by SQLite. */
function rowsOf(file: string): Map<string, Map<string, string>> {
  const db = new DatabaseSync(file, { readOnly: true });
  const out = new Map<string, Map<string, string>>();
  for (const table of tablesOf(db)) {
    const keys = (db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0 ORDER BY pk").all(table) as Array<{ name: string }>).map((k) => k.name);
    const rows = new Map<string, string>();
    for (const r of db.prepare(`SELECT ${keys.length ? "" : "rowid AS _r, "}* FROM "${table}"`).iterate() as Iterable<Record<string, unknown>>)
      rows.set(JSON.stringify(keys.length ? keys.map((k) => r[k]) : [r._r]), JSON.stringify(r));
    out.set(table, rows);
  }
  db.close();
  return out;
}

async function loss(scope: { after(fn: () => void): void }) {
  const { openDb } = await import("../../src/db.ts");
  const at = tempDir(scope, "ac-loss-");
  const file = (name: string) => join(at, name);
  openDb(file(LEDGER)).close();
  const c = chance(7);
  const db = new DatabaseSync(file(LEDGER), { enableForeignKeyConstraints: false });
  scope.after(() => db.isOpen && db.close());
  const triggers = db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'").all() as Array<{ name: string; sql: string }>;
  const quiet = <T>(work: () => T): T => {
    db.exec("BEGIN");
    for (const t of triggers) db.exec(`DROP TRIGGER "${t.name}"`);
    const result = work();
    for (const t of triggers) db.exec(t.sql);
    db.exec("COMMIT");
    return result;
  };
  // As the real one is: 130 MB, most of it usage and messages.
  const large: Record<string, [number, number]> = { events: [300_000, 10], agent_messages: [15_000, 120], audit_log: [60_000, 20], turn_records: [20_000, 60] };
  const tables = tablesOf(db);
  const filled = quiet(() => {
    const out: Record<string, number> = Object.fromEntries(tables.map((t) => [t, 0]));
    // A task's text has a form, so these are written by hand, under the names that `fill` gives the tasks of the scopes.
    const text = (project: string) =>
      JSON.stringify({ title: "T", objective: "O", acceptance: ["It works"], assignee: null, dependencies: [], status: "open", blocker: null, evidence: [], project });
    const task = db.prepare("INSERT INTO work_tasks (id, schema, body, revision, created_at, updated_at) VALUES (?, 'task/2', ?, ?, 1, 1)");
    for (let i = 0; i < 200; i++) {
      out.work_tasks = (out.work_tasks ?? 0) + Number(task.run(`then-${i}-task`, text(`then-${i}-project`), 1 + c.whole(3)).changes);
    }
    // Three rounds, so what refers to others finds them.
    for (let round = 0; round < 3; round++)
      for (const table of tables) if (!out[table]) out[table] = fill(db, c, table, ...(large[table] ?? ([200, 60] as const)), "then");
    return out;
  });
  const made = await measured(() => copyLedger(file(LEDGER), file("then.db")));
  // What happens afterwards: rows added, changed and deleted, in every table that took some.
  const did = { added: 0, changed: 0, deleted: 0 };
  quiet(() => {
    for (const [table, n] of Object.entries(filled)) {
      if (!n) continue;
      const share = Math.max(1, Math.round(n * 0.02));
      did.added += fill(db, c, table, share, 60, "since");
      const keys = (db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk > 0").all(table) as Array<{ name: string }>).map((k) => k.name);
      const refers = db.prepare('SELECT "from" AS f FROM pragma_foreign_key_list(?)').all(table).map((r) => r.f);
      const text = db.prepare("SELECT name FROM pragma_table_info(?) WHERE pk = 0 AND type LIKE '%TEXT%'").all(table).map((r) => String(r.name));
      const free = text.find((name) => !refers.includes(name));
      const some = keys.length ? `("${keys.join('", "')}") IN (SELECT "${keys.join('", "')}" FROM "${table}" ORDER BY random() LIMIT ${share})` : `rowid IN (SELECT rowid FROM "${table}" LIMIT ${share})`;
      try {
        if (free) did.changed += Number(db.prepare(`UPDATE OR IGNORE "${table}" SET "${free}" = "${free}" || '!' WHERE ${some}`).run().changes);
        // Not what others refer to: the real ledger never has a reference that leads nowhere.
        if (!tables.some((t) => db.prepare('SELECT 1 FROM pragma_foreign_key_list(?) WHERE "table" = ?').get(t, table)))
          did.deleted += Number(db.prepare(`DELETE FROM "${table}" WHERE ${some}`).run().changes);
      } catch {
        // a form that doesn't allow it
      }
    }
    db.prepare("UPDATE work_tasks SET body = json_object('title', 'T', 'status', 'open', 'project', 'since') WHERE NOT json_valid(body)").run();
    // Chance alone leaves few of these.
    did.changed += Number(
      db
        .prepare("UPDATE work_task_scopes SET version = version + 1, scope = scope || '!' WHERE task IN (SELECT s.task FROM work_task_scopes s JOIN work_tasks t ON t.id = s.task WHERE s.suspended = 0 LIMIT 20)")
        .run().changes,
    );
  });
  await copyLedger(file(LEDGER), file("now.db"));
  mkdirSync(file("restored"));
  const preview = await measured(() => restoredLedger(file("then.db"), file("now.db"), file("restored"), at));
  const said = preview.value.lost;
  // The truth: the three ledgers, read whole and compared here.
  const [then, now, to] = [rowsOf(file("then.db")), rowsOf(file("now.db")), rowsOf(join(file("restored"), LEDGER))];
  const truth = new Map<string, [number, number, number]>();
  const revived: string[] = [];
  let carriedOver = 0;
  let barred = 0;
  // A record that stays can say something of a role or a claim that goes. Then it is put right, and in two forms only: a
  // session is in no run any more, and which one it was in is still told, and a project with runs beside each other has one
  // more generation. No other change of what stays is accepted. Of the rest two are neither then's nor now's. A project whose
  // trust is another than now has the next number, by which the owner's forms go.
  const right = new Set<string>();
  const restored = new DatabaseSync(join(file("restored"), LEDGER), { readOnly: true });
  const projects = new Set<unknown>(
    restored
      .prepare("SELECT project FROM team_parallel")
      .all()
      .map((r) => r.project),
  );
  const part = restored.prepare("SELECT 1 FROM team_participants WHERE session = ? AND run = ?");
  const generations = new Set<unknown>();
  // A task that was given to another part of its project since is given to none: the part from then, where it had one,
  // suspended. With that it has its next revision, once in its history, once among what it was given to and once on record.
  const given = new Set<unknown>();
  for (const [key, row] of to.get("work_task_scopes")!) {
    const [a, b] = [then, now].map((x) => JSON.parse(x.get("work_task_scopes")!.get(key) ?? "null"));
    if (!a || !b || b.suspended || (!a.suspended && ["generation", "scope", "identity"].every((f) => a[f] === b[f]))) continue;
    const { scope, identity } = a.scope ? a : b;
    if (row === JSON.stringify({ ...b, scope, identity, version: b.version + 1, suspended: 1 })) given.add(b.task);
    else revived.push(`work_task_scopes ${key}: it can still be led from where it is given to now`);
  }
  // None of the three may be missing, or say something else than the task does now.
  for (const task of given) {
    const key = JSON.stringify([task]);
    const [t, at] = ["work_tasks", "work_task_scopes"].map((table) => JSON.parse(to.get(table)!.get(key) ?? "{}"));
    const added = (table: string, says: (row: Record<string, unknown>) => boolean) =>
      [...to.get(table)!].filter(([k, row]) => !now.get(table)!.has(k) && says(JSON.parse(row))).length;
    const records = [
      added("work_task_history", (h) => h.task === task && h.revision === t.revision && h.body === t.body && h.schema === t.schema),
      added("work_delegations", (d) => d.task === task && d.revision === t.revision && d.reason === "restoration" && ["generation", "version", "scope"].every((f) => d[f] === at[f])),
      added("audit_log", (a) => a.subject === task && a.outcome === `revision ${t.revision}` && JSON.parse(String(a.actor)).component === "deployment"),
    ];
    // Rows are deleted here without the ledger's rules, so a scope can be left of a task that is gone. That one has no records.
    const was = now.get("work_tasks")!.get(key);
    if (was ? t.revision !== JSON.parse(was).revision + 1 || records.some((n) => n !== 1) : records.some((n) => n !== 0)) revived.push(`${task}: its revision is ${records} times in its three records`);
  }
  const differs = (enrollment: unknown) => {
    const [a, b] = [now, to].map((rows) =>
      ["knowledge_trust_rules", "knowledge_trust_exclusions"].flatMap((t) => [...rows.get(t)!.values()].filter((r) => JSON.parse(r).enrollment === enrollment)).sort(),
    );
    return !same(a, b);
  };
  for (const [key, row] of to.get("knowledge_trust")!) {
    const { enrollment, revision } = JSON.parse(row);
    if (differs(enrollment) && revision !== JSON.parse(now.get("knowledge_trust")!.get(key) ?? "{}").revision + 1) revived.push(`knowledge_trust ${key}: a form from before still fits it`);
  }
  const once = new Set<string>();
  const rightly = (table: string, before: string | undefined, after: string) => {
    const x = JSON.parse(after) as Record<string, unknown>;
    if (table === "work_task_scopes") return given.has(x.task);
    if (table === "work_tasks" && before !== undefined) {
      const b = JSON.parse(before);
      return given.has(x.id) && after === JSON.stringify({ ...b, revision: b.revision + 1, updated_at: x.updated_at });
    }
    if (before === undefined && ["work_task_history", "work_delegations", "audit_log"].includes(table)) {
      const task = table === "audit_log" ? x.subject : x.task;
      const latest = JSON.parse(to.get("work_tasks")!.get(JSON.stringify([task])) ?? "{}").revision;
      const says = table === "audit_log" ? x.action === "task-update" && x.outcome === `revision ${latest}` : x.revision === latest;
      return given.has(task) && says && !once.has(`${table} ${task}`) && !!once.add(`${table} ${task}`);
    }
    if (table === "team_target_events" && before === undefined) {
      const { project, scope, cause } = JSON.parse(after) as Record<string, unknown>;
      return scope === null && cause === "restoration" && projects.has(project) && !generations.has(project) && !!generations.add(project);
    }
    if (table === "knowledge_trust" && before !== undefined) {
      const trust = JSON.parse(before) as { enrollment: string; revision: number };
      return differs(trust.enrollment) && after === JSON.stringify({ ...trust, revision: trust.revision + 1 });
    }
    if (table !== "team_membership" || before === undefined) return false;
    const m = JSON.parse(before) as { session: string; run: string | null; epoch: number };
    return m.run !== null && !part.get(m.session, m.run) && after === JSON.stringify({ ...m, previous: m.run, run: null, epoch: m.epoch + 1 });
  };
  for (const [table, rows] of now) {
    const l = truth.get(kindOf(table).what) ?? [0, 0, 0];
    truth.set(kindOf(table).what, l);
    const [was, is] = [then.get(table)!, to.get(table)!];
    for (const [key, row] of is) if (row !== rows.get(key) && rightly(table, rows.get(key), row)) right.add(`${table} ${key}`);
    if (table !== "team_pause") {
      for (const [key, row] of rows)
        if (!is.has(key)) l[0]++;
        else if (is.get(key) !== row && !(ruleOf(table) === "stays" && right.has(`${table} ${key}`))) l[1]++;
      for (const key of is.keys()) if (!rows.has(key) && !right.has(`${table} ${key}`)) l[2]++;
    }
    const rule = ruleOf(table);
    if (rule === "as then") {
      if ([...was].some(([k, r]) => is.get(k) !== r) || was.size !== is.size) revived.push(`${table}: content isn't the checkpoint's`);
      continue;
    }
    if (table === "team_pause") continue;
    // Written here again, and not taken from the code that is judged: a bar that was there then is there, as it was or is.
    const bar = ["agent_access_revocations", "agent_pair_manual", "agent_projects_unregistered"].includes(table);
    if (bar) for (const key of was.keys()) if (!is.has(key)) revived.push(`${table} ${key}: the bar is gone`);
    for (const [key, row] of is) {
      if (rows.get(key) === row) {
        if (was.get(key) !== row) carriedOver++;
        continue;
      }
      if (right.has(`${table} ${key}`)) continue;
      if ((bar || table === "knowledge_trust_exclusions") && !rows.has(key) && was.get(key) === row) {
        barred++;
        continue;
      }
      revived.push(`${table} ${key}`);
    }
    if (rule === "stays") for (const key of rows.keys()) if (!is.has(key)) revived.push(`${table} ${key} is missing`);
  }
  restored.close();
  const named = said.length === [...truth.values()].filter((l) => l.some(Boolean)).length && said.every((l) => same(truth.get(l.what), [l.added, l.changed, l.removed]));
  const size = (name: string) => round(readFileSync(file(name)).length / 1e6);
  return {
    results: {
      ...{ tables: now.size, tablesWithRows: Object.values(filled).filter(Boolean).length, rows: [...now.values()].reduce((n, t) => n + t.size, 0), megabytes: size("now.db") },
      ...{ did, said, carriedOver, givenToNobody: given.size, putRight: right.size, barred, checkpointMs: round(made.ms, 0), previewMs: round(preview.ms, 0), longestPauseMs: preview.longestPauseMs },
    },
    verdicts: [
      { what: "the preview names every row that would be lost, by kind and no other, as a comparison of its own counts them", held: named, measured: Object.fromEntries(truth) },
      { what: "no permission, approval or delivery comes back in a state that is over, and content is the checkpoint's", held: !revived.length, measured: revived.slice(0, 5) },
      { what: "tasks that were given to another part of their project since came up, and are given to nobody", held: given.size >= 10, measured: given.size },
      { what: "bars that were lifted since came up, and are there again", held: barred > 0, measured: barred },
      { what: "it was tried on a ledger like the real one", held: size("now.db") > 100 && Object.values(filled).filter(Boolean).length > 100, measured: [size("now.db"), Object.values(filled).filter(Boolean).length] },
    ],
  };
}

/** This repository as it is installed: main, this branch, and the way back, with the real engine. */
async function real(scope: { after(fn: () => void): void }) {
  const root = resolve(import.meta.dirname, "../..");
  // Inside this checkout, in a folder Git ignores, so the programs find its packages.
  const lab = join(root, "dist", `rollback-${process.pid}`);
  const [folder, dataDir] = [join(lab, "app"), join(lab, "data")];
  mkdirSync(dataDir, { recursive: true });
  scope.after(() => rmSync(lab, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: existsSync(folder) ? folder : root, encoding: "utf8", windowsHide: true }).trim();
  const [former, next] = [git("rev-parse", "origin/main"), git("rev-parse", "HEAD")];
  git("clone", "--quiet", "--no-checkout", root, folder);
  git("switch", "--quiet", "--detach", former);
  // Keep the command's own Git and scratch out of the user's home as well.
  // The engines get a separate allowlist on every restart through rehearsalHost.
  const parentHome = join(lab, "command");
  mkdirSync(parentHome);
  for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "TMP", "TEMP", "TMPDIR"]) {
    const saved = process.env[name];
    process.env[name] = parentHome;
    scope.after(() => {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    });
  }
  const history = new DeploymentHistory(dataDir);
  const host = rehearsalHost(dataDir, folder, join(lab, "home"));
  scope.after(() => history.close());
  let approvals = 0;
  const carry: Carry = {
    ...{ dataDir, history, host, say: () => {}, settle: "recover" },
    approve: async (plan) => ({ kind: "approved", request: `lab-${++approvals}`, digest: plan.digest, at: Date.now() }),
    install: async () => {
      throw new Error("The packages are the same in both.");
    },
  };
  const ask = { dataDir, folder, by: { kind: "session", session: "claude:lab" }, start: "engine" } as const;
  try {
    await host.start("engine");
    const ledger = <T>(use: (db: DatabaseSync) => T): T => {
      const db = new DatabaseSync(join(dataDir, LEDGER), { timeout: 5000 });
      try {
        return use(db);
      } finally {
        db.close();
      }
    };
    const schema = () => ledger((db) => Number(db.prepare("PRAGMA user_version").get()!.user_version));
    const name = (to?: string) =>
      ledger((db) => {
        if (to) db.prepare("INSERT INTO workstreams (id, project, name, position, state, revision, created_at, updated_at) VALUES (?, 'p', ?, (SELECT count(*) FROM workstreams), 'active', 1, 1, 1)").run(to, to);
        return db.prepare("SELECT name FROM workstreams ORDER BY name").all().map((r) => String(r.name));
      });
    name("before");
    const first = schema();
    const plan = await measured(() => planDeployment(history, ask, next));
    const d = await carryOut(carry, plan.value.id);
    if (d.state !== "done") throw new Error(`The deployment is ${d.state}: ${d.detail} ${JSON.stringify(d.checksAfter.filter((c) => !c.ok))}`);
    const upgraded = schema();
    await wait(500);
    name("since");
    // A retry that was made and a failure's count, in tables that main has no place for.
    const retries = () => ledger((db) => db.prepare("SELECT run, attempt, state FROM development_reruns").all().map((x) => Object.values(x).join(" ")));
    ledger((db) => db.prepare("INSERT INTO development_reruns VALUES ('p', 'github', '7', 1, 'asked', ?)").run(Date.now()));
    const back = await measured(() => planRestoration(history, ask, d.id));
    const r = await carryOut(carry, back.value.id);
    const schemaBack = schema();
    const again = await carryOut(carry, (await planDeployment(history, ask, next)).id);
    const used = retries();
    const down = (x: typeof d) => round((x.downTo ?? 0) - (x.downFrom ?? 0), 0);
    return {
      results: {
        ...{ from: former.slice(0, 8), to: next.slice(0, 8), schemas: [first, upgraded, schemaBack, schema()] },
        deployment: { state: d.state, detail: d.detail, planMs: round(plan.ms, 0), downMs: down(d), checks: d.checksAfter, blockers: (plan.value.body as PlanBody).blockers },
        restoration: { state: r.state, detail: r.detail, planMs: round(back.ms, 0), downMs: down(r), checks: r.checksAfter, lost: (back.value.body as PlanBody).lost, aside: (back.value.body as PlanBody).aside, blockers: (back.value.body as PlanBody).blockers },
      },
      verdicts: [
        { what: "the real engine of this branch takes main's ledger over, and main's engine runs again on the restored one", held: d.state === "done" && r.state === "done", measured: [d.detail, r.detail] },
        { what: "the schema went up and came back", held: upgraded > first && schemaBack === first, measured: [first, upgraded, schemaBack] },
        { what: "what was used under the later schema is still used when that version is deployed again", held: again.state === "done" && same(used, ["7 1 asked"]), measured: [again.detail, used] },
        { what: "what was there before is there, and what came after is only in the checkpoint", held: same(name(), ["before"]), measured: name() },
      ],
    };
  } finally {
    await host.stop();
  }
}

if (process.argv[2] === "job") {
  const job = JSON.parse(process.argv[3]!) as { hold: number | null; goes: Control["goes"]; planted: Planted; there: Again["there"]; first: string; do: string; kind: Kind; cut: string | number; then: string | null; rows?: number; after: string; file: string; point: string; open: string | null; ms: number; deed: Deed; by: Linked["by"] };
  const done =
    job.do === "plain"
      ? await plain(job.after)
      : job.do === "cut"
        ? await cutShort(job.kind, job.cut, job.then, job.rows)
        : job.do === "foreign"
          ? await meddled(String(job.cut), job.file)
          : job.do === "crossed"
            ? await crossed(job.kind, job.point, job.file)
            : job.do === "control"
              ? await control(job.kind, job.goes, job.planted)
            : job.do === "names"
              ? await names(job.goes, job.file, job.point, job.hold)
            : job.do === "linked"
              ? await linked(job.kind, job.goes, job.file, job.point, job.ms, job.by)
            : job.do === "undisturbed"
              ? await undisturbed(job.kind)
            : job.do === "again"
              ? await again(job.there, job.first, job.then!)
            : job.do === "inside"
              ? await inside(job.kind, job.point, job.file as Inside["what"])
              : job.do === "moment"
              ? await moment(job.kind, job.point, job.open, job.ms, job.deed)
              : await lab(async (scope) => {
                  const { a, plan } = await ready(scope, job.kind, job.rows);
                  return command(a, plan.id, null);
                });
  process.send?.(done, undefined, undefined, () => process.disconnect?.());
} else {
  const asked = process.argv.slice(2);
  const why = await unfit();
  if (why) {
    console.log(`INCONCLUSIVE Nothing can be said here: ${why}`);
    process.exitCode = 2;
  }
  for (const [name, part] of why ? [] : Object.entries(parts)) {
    if (asked.length && !asked.includes(name)) continue;
    const began = performance.now();
    const { results, verdicts } = await part();
    console.log(`${name}: ${round((performance.now() - began) / 1000)} s`);
    report(`rollback-${name}`, results as Record<string, unknown>, verdicts);
  }
}
