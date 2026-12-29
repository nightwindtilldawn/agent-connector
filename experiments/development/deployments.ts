// The deployment history, measured (src/deployment/history.ts, engine.ts).
//
//   node experiments/development/deployments.ts [attribution | killed | together | cost]
//
// `attribution` moves an installation about at random, with the command and behind its back, and compares what the
// history says of each move with what was done. `killed` ends engines at random moments of their first second, while they
// write their start down. `together` starts two commands at once. `cost` measures a start and a minute's sign of life.
// Every installation, ledger and engine is the experiment's own.
import { fork } from "node:child_process";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { carryOut } from "../../src/deployment/carry.ts";
import { recordRun } from "../../src/deployment/engine.ts";
import { type By, type Deployment, HISTORY_FILE } from "../../src/deployment/history.ts";
import { planDeployment, planRestoration } from "../../src/deployment/plan.ts";
import { installed } from "../../test/deployment-app.ts";
import { chance, lab, report, round, spread, type Verdict } from "./lab.ts";

const CUT = resolve(import.meta.dirname, "../../test/deployment-cut.ts");
type App = ReturnType<typeof installed>;
interface Moved {
  how: "command" | "outside" | "unseen";
  to: string;
  by: string | null;
}

/** What the application's own engine does at its start, here in this program: the test's small one has no history. */
async function engineStarts(a: App, killed: boolean) {
  const run = await recordRun(a.dataDir, a.folder);
  if (!killed) run.stopped();
  run.history?.close();
}
const switchTo = (a: App, commit: string) => a.repo.git(["switch", "-q", "--detach", commit]);

async function oneLife(seed: number, moves: number) {
  return lab(async (scope) => {
    const c = chance(seed);
    const a = installed(scope);
    await a.host.start();
    await engineStarts(a, false);
    const truth: Moved[] = [];
    const commits = [a.versions.one, a.versions.two, a.versions.packages];
    for (let i = 0; i < moves; i++) {
      const at = a.at();
      const [other, third] = commits.filter((x) => x !== at) as [string, string];
      const kind = c.next();
      if (kind < 0.35) {
        // With the command, by one of several sessions. Down again where the ledger allows it, by a restoration.
        const by: By = { kind: "session", session: `claude:deployer-${Math.floor(c.next() * 4)}` };
        const last = a.history.list(1)[0]!;
        const back = last.kind === "deployment" && last.state === "done" && c.next() < 0.5;
        const plan = back ? await planRestoration(a.history, { ...a.ask, by }, last.id) : await planDeployment(a.history, { ...a.ask, by }, other === a.versions.one ? third : other);
        if ((plan.body.blockers as string[]).length) continue;
        const d = await carryOut(a.carry, plan.id);
        if (d.state !== "done") throw new Error(d.detail ?? "It failed.");
        truth.push({ how: "command", to: d.to.commit!, by: by.session });
        await engineStarts(a, c.next() < 0.3);
      } else {
        // Behind its back. The small application's older version refuses a newer ledger, so its engine stays off here:
        // what the real one does at a start is all this is about.
        await a.host.stop();
        if (kind < 0.6) {
          switchTo(a, other);
          truth.push({ how: "outside", to: other, by: null });
        } else if (kind < 0.7) {
          // There and back between two starts: nobody can see that.
          switchTo(a, other);
          switchTo(a, at);
          truth.push({ how: "unseen", to: other, by: null }, { how: "unseen", to: at, by: null });
        } else if (kind < 0.8) {
          // On to a third: only where it ended is seen.
          switchTo(a, other);
          switchTo(a, third);
          truth.push({ how: "unseen", to: other, by: null }, { how: "outside", to: third, by: null });
        }
        for (let n = 1 + Math.floor(c.next() * 3); n > 0; n--) await engineStarts(a, c.next() < 0.3);
        await a.host.start().catch(() => {});
      }
    }
    const said = a.history.list(500).reverse().slice(1); // the first is how it was found
    const wanted = truth.filter((m) => m.how !== "unseen");
    const name = (d: Deployment) => (d.by.kind === "session" ? d.by.session : null);
    const wrong = wanted.map((m, i) => ({ m, d: said[i] })).filter(({ m, d }) => !d || d.to.commit !== m.to || name(d) !== m.by || (m.by === null) !== (d.kind === "outside"));
    // What a record that guesses would say: whoever deployed last did this too.
    let last: string | null = null;
    let guessedWrong = 0;
    for (const m of wanted) {
      if (m.by) last = m.by;
      else if (last) guessedWrong++;
    }
    const approved = said.filter((d) => d.authorization.kind === "approved").length;
    return { moves: truth.length, command: wanted.filter((m) => m.by).length, outside: wanted.filter((m) => !m.by).length, unseen: truth.length - wanted.length, said: said.length, wrong: wrong.length, guessedWrong, approved };
  });
}

/** Starts a command in a program of its own. Says how it ended. */
const command = (a: App, what: string) =>
  new Promise<{ code: number; said: string }>((done) => {
    const child = fork(CUT, [a.folder, a.dataDir, what], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let said = "";
    child.stderr!.on("data", (d) => (said += d));
    child.on("message", () => {});
    child.once("close", (code) => done({ code: code ?? -1, said: /^\w*(?:Error|Refused)\w*(?: \[\w+\])?: ([^\r\n]+)/m.exec(said)?.[1] ?? said.trim() }));
  });

async function pool<T>(jobs: readonly unknown[], at: number): Promise<T[]> {
  const out: T[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: at }, async () => {
      for (let i = next++; i < jobs.length; i = next++) {
        const child = fork(import.meta.filename, ["job", JSON.stringify(jobs[i])], { stdio: ["ignore", "ignore", "pipe", "ipc"] });
        let said = "";
        let result: T | undefined;
        child.stderr!.on("data", (d) => (said += d));
        child.on("message", (m) => void (result = m as T));
        await new Promise((done) => child.once("close", done));
        if (result === undefined) throw new Error(`${JSON.stringify(jobs[i])}: ${said || "no answer"}`);
        out[i] = result;
      }
    }),
  );
  return out;
}

const parts: Record<string, () => Promise<{ results: unknown; verdicts: Verdict[] }>> = {
  attribution: async () => {
    type Life = Awaited<ReturnType<typeof oneLife>>;
    const all = await pool<Life>(Array.from({ length: 10 }, (_, i) => ({ do: "life", seed: 100 + i, moves: 14 })), 10);
    const sum = (k: keyof Life) => all.reduce((n, l) => n + l[k], 0);
    const totals = { moves: sum("moves"), command: sum("command"), outside: sum("outside"), unseen: sum("unseen"), recorded: sum("said"), wrong: sum("wrong"), guessedWrong: sum("guessedWrong") };
    return {
      results: { ...totals, each: all },
      verdicts: [
        { what: "every move that an engine started on is on record, in order, once", held: totals.recorded === totals.command + totals.outside, measured: totals.recorded },
        { what: "each with the session that did it, or with nobody's name where nobody recorded it", held: totals.wrong === 0, measured: { wrong: totals.wrong, guessingTheLastOne: totals.guessedWrong } },
        { what: "only what the command did has an approval", held: sum("approved") === totals.command, measured: sum("approved") },
        { what: "what no engine ever ran on isn't seen, and the documents say so", held: totals.unseen > 0, measured: totals.unseen },
      ],
    };
  },
  killed: () =>
    lab(async (scope) => {
      const c = chance(7);
      const a = installed(scope);
      const kills = 60;
      const commits = [a.versions.one, a.versions.two];
      let wrote = 0;
      for (let i = 0; i < kills; i++) {
        if (i % 6 === 5) switchTo(a, commits[Math.floor(i / 6) % 2 ? 0 : 1]!);
        const child = fork(import.meta.filename, ["engine", a.dataDir, a.folder], { stdio: "ignore" });
        await new Promise((done) => setTimeout(done, 100 + c.next() * 700));
        child.kill("SIGKILL");
        await new Promise((done) => (child.exitCode !== null || child.signalCode ? done(null) : child.once("exit", done)));
      }
      await engineStarts(a, false);
      const db = new DatabaseSync(join(a.dataDir, HISTORY_FILE), { readOnly: true });
      const sound = db.prepare("PRAGMA integrity_check").get()!.integrity_check === "ok";
      wrote = Number(db.prepare("SELECT count(*) AS n FROM runs").get()!.n) - 1;
      db.close();
      const said = a.history.list(500).reverse();
      const broken = said.filter((d, i) => i > 0 && (d.from.commit !== said[i - 1]!.to.commit || d.from.commit === d.to.commit));
      return {
        results: { kills, startsThatGotOnRecord: wrote, entries: said.length },
        verdicts: [
          { what: "the history is sound after every kill", held: sound, measured: sound },
          { what: "each entry begins where the one before ended, and none is there twice", held: !broken.length && said.length > 1, measured: said.length },
          { what: "it ends with what is installed", held: said.at(-1)!.to.commit === a.at(), measured: said.at(-1)!.to.commit === a.at() },
          { what: "the kills fell before and after a start was written down", held: wrote > 5 && wrote < kills - 5, measured: wrote },
        ],
      };
    }),
  together: async () => {
    type Pair = { which: string; ended: Array<{ code: number; said: string }>; deployments: number; state: string; whole: boolean };
    const all = await pool<Pair>(
      ["the same plan twice", "two plans", "carry and recover"].flatMap((which) => [0, 1, 2, 3].map((i) => ({ do: "pair", which, i }))),
      6,
    );
    return {
      results: { each: all },
      verdicts: [
        { what: "of two commands exactly one acts, and the other says why it doesn't", held: all.every((p) => p.deployments === 1 && p.state === "done" && p.ended.filter((e) => e.code === 0).length >= 1), measured: all.map((p) => `${p.which}: ${p.ended.map((e) => (e.code ? e.said : "done")).join(" / ")}`) },
        { what: "and what is installed is whole", held: all.every((p) => p.whole), measured: all.filter((p) => !p.whole).map((p) => p.which) },
      ],
    };
  },
  cost: () =>
    lab(async (scope) => {
      const a = installed(scope);
      const took = async (times: number, what: () => unknown) => {
        const out: number[] = [];
        for (let i = 0; i < times; i++) {
          const began = performance.now();
          await what();
          out.push(performance.now() - began);
        }
        return spread(out);
      };
      const start = await took(20, () => engineStarts(a, false));
      const run = await recordRun(a.dataDir, a.folder);
      const seen = await took(200, () => run.seen());
      run.history!.close();
      return {
        results: { startMs: start, seenMs: seen },
        verdicts: [
          { what: "a start is on record within half a second, after the engine already answers", held: start.p95 < 500, measured: start },
          { what: "a sign of life costs the engine a few milliseconds a minute", held: seen.p95 < 50, measured: seen },
        ],
      };
    }),
};

async function pair(which: string) {
  return lab(async (scope) => {
    const a = installed(scope);
    await a.host.start();
    a.write("before");
    const plan = await planDeployment(a.history, a.ask, a.versions.two);
    const second = which === "two plans" ? await planDeployment(a.history, a.ask, a.versions.two) : plan;
    const ended = await Promise.all([command(a, plan.id), command(a, which === "carry and recover" ? "recover" : second.id)]);
    const done = a.history.list().filter((d) => d.kind === "deployment");
    const whole = a.at() === a.versions.two && a.schema() === 2 && (await a.host.running()) !== null && a.messages().join() === "before";
    return { which, ended, deployments: done.length, state: done[0]?.state ?? "none", whole };
  });
}

const [what, ...rest] = process.argv.slice(2);
if (what === "job") {
  const job = JSON.parse(rest[0]!);
  process.send!(job.do === "life" ? await oneLife(job.seed, job.moves) : await pair(job.which));
  process.disconnect?.();
} else if (what === "engine") {
  await recordRun(rest[0]!, rest[1]!);
  setInterval(() => {}, 1000);
} else {
  if (what && !parts[what]) throw new Error(`There is no part ${what}: ${Object.keys(parts).join(", ")}`);
  for (const name of what ? [what] : Object.keys(parts)) {
    const began = performance.now();
    const { results, verdicts } = await parts[name]!();
    console.log(`${name}: ${round((performance.now() - began) / 1000)} s`);
    report(`deployments-${name}`, results as Record<string, unknown>, verdicts);
  }
}
