// Milestone 2: does an integration give what merging by hand gives, does it name the right culprit, and does nothing
// outdated or half done ever pass for a result?
//
//   node experiments/development/integration.ts [merged | blame | stale | crash]
//
// `merged` compares with real `git merge` in a disposable checkout, which also decides for itself what has to wait.
// `blame` plants faults whose culprits are known, beside two baselines: trying each branch alone, and trying every pair.
// Checks are real commands in real checkouts. `crash` kills the engine at every step of one that is known.
import { fork } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { openDb } from "../../src/db.ts";
import { runCommand } from "../../src/development/command.ts";
import { sideBySide } from "../../src/development/git.ts";
import type { CheckCommand, IntegrationView } from "../../src/development/types.ts";
import { development } from "../../test/development-world.ts";
import { type Chance, chance, history, importCommits, lab, measured, merges, report, round, run, spread, type Verdict } from "./lab.ts";

/** Fails for each planted rule whose flags are all there: `[["a"], ["b", "c"]]` is one branch's own fault, and a pair's. */
const CHECK = `import { existsSync, readFileSync } from "node:fs";
const rules = JSON.parse(readFileSync("rules.json", "utf8"));
const broken = rules.filter((r) => r.every((f) => existsSync("flags/" + f)));
if (broken.length) { console.error("not ok - " + JSON.stringify(broken)); process.exit(1); }
`;
const check: CheckCommand = { id: "test", label: "Tests", command: "node check.mjs", minutes: 2 };
type World = ReturnType<typeof development>;

/** Branches b0..bN, each with a file of its own, registered and complete. */
async function finished(w: World, n: number, needs: (i: number) => number[] = () => []) {
  const at = Math.floor(Date.now() / 1000) - 3000;
  await importCommits(w.repo.path, Array.from({ length: n }, (_, i) => ({ ref: `b${i}`, from: "refs/heads/main^0", files: { [`flags/b${i}`]: "x\n" }, at: at + i })));
  await complete(w, Array.from({ length: n }, (_, i) => `b${i}`), needs);
}
async function complete(w: World, refs: readonly string[], needs: (i: number) => number[] = () => []) {
  for (const [i, ref] of refs.entries()) {
    await w.branches.register(w.caller(`claude:${ref}`), { branch: ref, needs: needs(i).map((n) => `b${n}`) });
    await w.branches.complete(w.caller(`claude:${ref}`), ref, w.repo.head(ref));
  }
}
async function integrate(w: World): Promise<IntegrationView> {
  const { id } = await w.integrations.start(w.repo.path);
  await w.integrations.settled(w.repo.path);
  return w.integrations.view(id)!;
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (groups: readonly (readonly string[])[]) => groups.map((g) => [...g].sort().join("+")).sort();

/** One to three faults: a branch's own, a pair's or a trio's, no two of them about the same branch. */
function faults(c: Chance, n: number) {
  const free = Array.from({ length: n }, (_, i) => `b${i}`);
  const take = () => free.splice(c.whole(free.length), 1)[0]!;
  return Array.from({ length: 1 + c.whole(2) }, () => Array.from({ length: c.pick([1, 1, 2, 2, 3]) }, take));
}

const parts: Record<string, () => Promise<{ results: unknown; verdicts: Verdict[] }>> = {
  /** Made-up histories of many kinds of change: the combined tree, against the same merges done by hand. */
  merged: () =>
    lab(async (scope) => {
      const seeds = [3, 5, 8, 13];
      const each = await Promise.all(
        seeds.map(async (seed) => {
          const w = development(scope, { files: { "README.md": "x\n" } });
          await importCommits(w.repo.path, history(chance(seed), 60, 12, 8));
          w.repo.git(["reset", "-q", "--hard", "main"]);
          const made = Array.from({ length: 12 }, (_, i) => `b${i}`);
          await complete(w, made);
          const its = await measured(() => integrate(w));
          const by = join(w.repo.root, "by-hand");
          w.repo.git(["worktree", "add", "-q", "--detach", by, "main"]);
          // What each branch was made on is told by its commits. One waits for those that aren't in, whatever the
          // integration made of it. In which order they are tried is the integration's choice, so long as that holds.
          // That none was forgotten, and that the order holds, is told by the commits too, and not by what it answered.
          const refs = its.value.inputs.map((i) => i.ref);
          const everyOne = same([...refs].sort(), [...made].sort());
          const on = async (ref: string) =>
            (await Promise.all(made.map(async (r) => (r !== ref && (await run("git", ["merge-base", "--is-ancestor", r, ref], by)).code === 0 ? [r] : [])))).flat();
          const expected: string[] = [];
          const inside = new Set<string>();
          const early: string[] = [];
          const under = new Map<string, string[]>();
          for (const ref of made) under.set(ref, await on(ref));
          for (const [i, ref] of refs.entries()) {
            const below = under.get(ref)!;
            // One before what it is made on, unless each has the other's whole beginning.
            early.push(...below.filter((r) => refs.indexOf(r) > i && !under.get(r)!.includes(ref)).map((r) => `${ref} before ${r}`));
            // A branch that is another's whole beginning and one that is the same commit are in a circle: neither is made here.
            const outcome = below.some((r) => !inside.has(r)) ? "waiting" : (await merges(by, ref)) ? "merged" : "conflict";
            if (outcome === "merged") inside.add(ref);
            expected.push(`${ref} ${outcome}`);
          }
          const said = its.value.inputs.map((i) => `${i.ref} ${i.outcome}`);
          return {
            seed,
            ms: its.ms,
            merged: inside.size,
            waiting: expected.filter((e) => e.endsWith("waiting")).length,
            leftOut: refs.length - inside.size,
            ...{ everyOne, early },
            sameBranches: said.join() === expected.join(),
            sameTree: its.value.tree === w.repo.git(["rev-parse", "HEAD^{tree}"], by),
          };
        }),
      );
      return {
        results: each,
        verdicts: [
          { what: "the combined tree is the one merging by hand gives, with the same branches left out", held: each.every((e) => e.sameTree && e.sameBranches), measured: each },
          { what: "every branch that was reported complete is in it, once, and none before one it is made on", held: each.every((e) => e.everyOne && !e.early.length), measured: each.map((e) => [e.everyOne, e.early]) },
          { what: "the histories have conflicts in them, and branches that wait for one", held: each.some((e) => e.leftOut > e.waiting) && each.some((e) => e.waiting > 0), measured: each.map((e) => [e.leftOut - e.waiting, e.waiting]) },
        ],
      };
    }),

  /** Faults with known culprits among eight branches. */
  blame: () =>
    lab(async (scope) => {
      const n = 8;
      const c = chance(21);
      const planted = [...Array.from({ length: 6 }, () => faults(c, n)), [["b2", "b5"]], [["b1", "b4", "b6"]]];
      const each = await Promise.all(
        planted.map(async (rules, i) => {
          const w = development(scope, { files: { "check.mjs": CHECK, "rules.json": JSON.stringify(rules) }, settings: { checks: [check] } });
          await finished(w, n);
          const { value: v, ms } = await measured(() => integrate(w));
          const named = sorted(v.failures.map((f) => f.refs));
          return { case: i, planted: sorted(rules), named, right: named.join() === sorted(rules).join(), runs: v.results.length, ms };
        }),
      );
      // The baselines, from the same rules: which faults trying each alone, or every pair, would find, and at what cost.
      const all = planted.flat();
      const alone = { found: all.filter((r) => r.length === 1).length, runs: n };
      const pairs = { found: all.filter((r) => r.length <= 2).length, runs: n + (n * (n - 1)) / 2 };
      const runs = spread(each.map((e) => e.runs));
      return {
        results: { each, faults: all.length, eachAlone: alone, everyPair: pairs, runs },
        verdicts: [
          { what: "every planted fault is laid at the right door", held: each.every((e) => e.right), measured: each.map((e) => `${e.planted} -> ${e.named} (${e.runs} runs)`) },
          { what: "trying each branch alone would miss some (first baseline)", held: alone.found < all.length, measured: `${alone.found} of ${all.length}` },
          { what: "it takes fewer runs than trying every pair (second baseline)", held: runs.max < pairs.runs, measured: { runs, everyPair: pairs.runs } },
        ],
      };
    }),

  /** Branches move at random moments of an integration: none of its results may seem to be about the new commits. */
  stale: () =>
    lab(async (scope) => {
      const c = chance(4);
      const each = await Promise.all(
        Array.from({ length: 16 }, async (_, i) => {
          const w = development(scope, { files: { "check.mjs": CHECK, "rules.json": "[]" }, settings: { checks: [{ ...check, command: "node check.mjs && node -e \"setTimeout(() => {}, 400)\"" }] } });
          await finished(w, 3);
          const before = w.repo.head("b1");
          const { id } = await w.integrations.start(w.repo.path);
          // Half of the moves come at a random moment of it, and half once it has a result.
          if (i < 8) await wait(c.whole(2500));
          else await w.integrations.settled(w.repo.path);
          const during = w.integrations.view(id)!.state;
          const [byLook, target, restarted] = [i % 2 === 1, i % 4 > 1, i % 8 > 3];
          if (target) w.repo.commit({ "docs.md": `moved ${i}\n` }, "The target moves");
          else await importCommits(w.repo.path, [{ ref: "b1", from: before, files: { "flags/b1": `moved ${i}\n` }, at: Math.floor(Date.now() / 1000) }]);
          // Every other time only somebody's look sees it, as after another session's report: the engine's own pass, which
          // records what follows, hasn't come yet. And in half of them it never comes: the engine ends, and another starts.
          if (byLook) await w.branches.observe(w.repo.path);
          else await w.look();
          await w.integrations.settled(w.repo.path);
          const next = restarted ? w.restart() : w;
          if (restarted) await next.development.recover();
          const v = next.integrations.view(id)!;
          const wrong = next.integrations
            .list(w.repo.path)
            .filter((x) => !x.stale && (x.target.commit !== w.repo.head("main") || x.inputs.some((input) => input.commit !== w.repo.head(input.ref))));
          const moved = target ? "main" : "b1";
          return { moved, seenBy: byLook ? "a look" : "a pass", restarted, during, after: v.state, stale: v.stale, wrong: wrong.length, left: readdirSync(w.folder).length };
        }),
      );
      return {
        results: each,
        verdicts: [
          {
            what: "once anybody has looked, no result still counts for commits its branches or the target have left, in this engine or the next",
            held: each.every((e) => e.wrong === 0 && e.stale === `${e.moved} moved on`),
            measured: each.map((e) => `${e.moved}, ${e.seenBy}${e.restarted ? ", then a restart" : ""}: ${e.during} -> ${e.after}, ${e.stale}`),
          },
          { what: "a stopped one leaves no checkout", held: each.every((e) => e.left === 0), measured: each.map((e) => e.left) },
          { what: "branches moved both while it ran and after", held: new Set(each.map((e) => e.after)).size > 1, measured: [...new Set(each.map((e) => e.after))] },
        ],
      };
    }),

  /** The engine is killed while it integrates. The next one clears up, and starting again gives the undisturbed answer. */
  crash: () =>
    lab(async (scope) => {
      // One branch fails by itself, so its result is also recorded for its own commit: with the end, or not at all.
      const planted = [["b0"], ["b1", "b3"]];
      const points = ["begun", ...Array.from({ length: 8 }, (_, i) => `run ${i * 2}`), "ended"];
      const one = async (point: string, i: number) => {
          const w = development(scope, { files: { "check.mjs": CHECK, "rules.json": JSON.stringify(planted) }, settings: { checks: [check] } });
          await finished(w, 5);
          const child = fork(import.meta.filename, ["child", w.repo.path, w.data], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
          await new Promise((ready) => child.once("message", ready));
          // Killed a few milliseconds after the ledger says it is there, so also in the middle of what comes next.
          const at = w.db.prepare("SELECT ended_at, (SELECT count(*) FROM development_checks) AS runs FROM development_integrations");
          for (;;) {
            const now = at.get() as { ended_at: number | null; runs: number } | undefined;
            if (now && (point === "begun" || now.ended_at !== null || now.runs >= Number(/^run (\d+)$/.exec(point)?.[1] ?? Number.POSITIVE_INFINITY))) break;
            await wait(2);
          }
          await wait((i * 37) % 90);
          const died = new Promise((done) => child.once("exit", done));
          child.kill("SIGKILL");
          await died;
          const recorded = () => Number(w.db.prepare("SELECT count(*) AS n FROM development_runs WHERE source = 'local'").get()!.n);
          const [found, published] = [w.integrations.list(w.repo.path)[0]!.state, recorded()];
          const next = w.restart();
          await next.integrations.recover();
          const cleared = w.integrations.list(w.repo.path)[0]!.state;
          const unfinished = found === "merging" || found === "checking";
          // An unfinished one is interrupted, and what it saw isn't recorded for any commit. A finished one keeps both.
          const kept = unfinished ? cleared === "interrupted" && published === 0 : cleared === found && published > 0;
          const { id } = await next.integrations.start(w.repo.path);
          await next.integrations.settled(w.repo.path);
          const v = next.integrations.view(id)!;
          const check2 = openDb(join(w.data, "ledger.db"));
          const sound = check2.prepare("PRAGMA integrity_check").get()!.integrity_check === "ok";
          check2.close();
          return {
            point,
            found,
            cleared,
            published,
            kept,
            sound,
            named: sorted(v.failures.map((f) => f.refs)).join(),
            reused: v.results.filter((r) => r.reused).length,
            left: existsSync(w.folder) ? readdirSync(w.folder).length : 0,
          };
      };
      const each = await sideBySide(points.map((point, i) => ({ point, i })), 5, ({ point, i }) => one(point, i));
      return {
        results: each,
        verdicts: [
          { what: "an unfinished one is interrupted and says nothing of any commit, and a finished one keeps its result with what it says of each", held: each.every((e) => e.kept && e.sound), measured: each.map((e) => `${e.point}: ${e.found} -> ${e.cleared}, ${e.published} recorded`) },
          { what: "started again, it gives the undisturbed answer", held: each.every((e) => e.named === "b0,b1+b3"), measured: each.map((e) => `${e.named}, ${e.reused} reused`) },
          { what: "no checkout is left behind", held: each.every((e) => e.left === 0), measured: each.map((e) => e.left) },
          { what: "it was killed in more than one state", held: new Set(each.map((e) => e.found)).size > 1, measured: [...new Set(each.map((e) => e.found))] },
        ],
      };
    }),
};

const [which, ...args] = process.argv.slice(2);
if (which === "child") {
  const { engineOn } = await import("../../test/development-world.ts");
  const [project, data] = args as [string, string];
  const { integrations } = engineOn(openDb(join(data, "ledger.db")), project, data, { run: runCommand });
  process.send!("ready");
  await integrations.start(project);
  await integrations.settled(project);
  setInterval(() => {}, 1000);
} else {
  const names = which ? [which] : Object.keys(parts);
  const [results, verdicts]: [Record<string, unknown>, Verdict[]] = [{}, []];
  for (const name of names) {
    const began = performance.now();
    const done = await parts[name]!();
    results[name] = done.results;
    verdicts.push(...done.verdicts);
    console.log(`${name}: ${round((performance.now() - began) / 1000)} s`);
  }
  report(which ? `integration-${which}` : "integration", results, verdicts);
}
