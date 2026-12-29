// Milestone 1: does conflict detection say what a real `git merge` says, and what does it cost at this repository's scale?
//
//   node experiments/development/overlap.ts            everything, in about a minute
//   node experiments/development/overlap.ts truth      one part: truth, scale, moving, crash or work
//
// Truth is never this code's own opinion: every pair is merged by `git merge` in a disposable checkout. Two baselines
// are measured with it: comparing file names, and asking Git about every pair.
import { fork } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import type { Db } from "../../src/db.ts";
import { Branches } from "../../src/development/branches.ts";
import { GitRepository, sideBySide } from "../../src/development/git.ts";
import { Notices } from "../../src/development/notices.ts";
import { DevelopmentProjects } from "../../src/development/settings.ts";
import { openDb } from "../../src/db.ts";
import { Repo } from "../../test/development-repo.ts";
import { freshLedger } from "../../test/ledger.ts";
import { tempDir } from "../../test/temp-dir.ts";
import { agreement, chance, history, importCommits, lab, measured, merges, type Planned, report, round, run, spread, type Verdict } from "./lab.ts";

/** In each made-up history of `truth`: 120 pairs, each merged for real. */
const BRANCHES = 16;
const pair = (a: string, b: string) => (a < b ? `${a} ${b}` : `${b} ${a}`);

/** What the engine makes of a project, on a ledger of its own. */
function observer(db: Db, project: string, data: string) {
  const projects = new DevelopmentProjects(db);
  if (!projects.on().length) projects.save(project, { mode: "coordinate", target: "main" }, 0);
  const source = new GitRepository(project, data);
  const projectOf = () => project;
  const notices: Notices = new Notices(db, { concerns: (at, session) => branches.concerns(at, session), current: () => true, projectOf });
  const branches: Branches = new Branches(db, { projects, notices, source: () => source, access: { check: () => ({ ok: true }) as never }, projectOf });
  return { source, branches };
}

/** Changes one line of a file in a checkout, if the file is there. */
function edit(at: string, file: string, line: number, to: string) {
  const path = join(at, file);
  if (!existsSync(path)) return;
  writeFileSync(path, readFileSync(path, "utf8").split("\n").with(line, to).join("\n"));
}

/**
 * What integrating them really does, tried in disposable checkouts: the branches the target itself conflicts with, and
 * the pairs where the second no longer merges once the first is in. With one that never got in, there is no answer.
 */
async function truth(repo: Repo, refs: readonly string[], width = 10) {
  const places = Array.from({ length: width }, (_, i) => join(repo.root, `truth${i}`));
  for (const path of places) repo.git(["worktree", "add", "-q", "--detach", path, "main"]);
  const free = [...places];
  /** The merge of `ref` into `onto`, or null at a conflict. */
  const merge = async (onto: string, ref: string) => {
    const at = free.pop()!;
    try {
      const ready = await run("git", ["reset", "-q", "--hard", onto], at);
      if (ready.code !== 0) throw new Error(ready.err);
      return (await merges(at, ref)) ? (await run("git", ["rev-parse", "HEAD"], at)).out.trim() : null;
    } finally {
      free.push(at);
    }
  };
  const alone = await sideBySide(refs, width, (ref) => merge("main", ref));
  const inside = refs.flatMap((ref, i) => (alone[i] ? [{ ref, commit: alone[i] }] : []));
  const pairs = inside.flatMap((a, i) => inside.slice(i + 1).map((b) => ({ a, b })));
  const merged = await sideBySide(pairs, width, ({ a, b }) => merge(a.commit, b.ref));
  // Of a branch the target itself conflicts with there is no such answer. What the two of them did can still be told
  // from what the target did between their beginnings: the one that began later is replayed where the earlier one
  // began, and merged there. Where Git can't replay it, nobody can say.
  const stopped = refs.filter((_, i) => !alone[i]);
  const began = new Map(refs.map((ref) => [ref, repo.git(["merge-base", "main", ref])]));
  const behind = refs.flatMap((a, i) => refs.slice(i + 1).map((b) => [a, b] as const)).filter(([a, b]) => stopped.includes(a) || stopped.includes(b));
  const between = await sideBySide(behind, width, async ([a, b]) => {
    const [x, y] = [began.get(a)!, began.get(b)!];
    if (x === y) return (await merge(a, b)) === null;
    const [early, late] = (await run("git", ["merge-base", "--is-ancestor", x, y], repo.path)).code === 0 ? [a, b] : [b, a];
    const [from, to] = [began.get(late)!, began.get(early)!];
    const replayed = await run("git", ["merge-tree", "--write-tree", "--no-messages", `--merge-base=${from}`, to, late], repo.path);
    if (replayed.code !== 0) return null;
    const commit = await run("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit-tree", replayed.out.trim(), "-p", to, "-m", "Replayed"], repo.path);
    return (await merge(early, commit.out.trim())) === null;
  });
  for (const path of places) repo.git(["worktree", "remove", "--force", path]);
  return {
    pairs: pairs.length,
    conflicts: new Set(pairs.flatMap(({ a, b }, i) => (merged[i] ? [] : [pair(a.ref, b.ref)]))),
    withTarget: new Set(stopped),
    /** Pairs with a branch the target conflicts with: whether what the two themselves did conflicts. Null: it can't be told. */
    between: new Map(behind.map(([a, b], i) => [pair(a, b), between[i]!] as const)),
  };
}
type Truth = Awaited<ReturnType<typeof truth>>;

/** A detector's pairs, without those that have no true answer. */
const answerable = (said: ReadonlySet<string>, real: Truth) => new Set([...said].filter((p) => !p.split(" ").some((ref) => real.withTarget.has(ref))));

function said(branches: Branches, project: string) {
  const view = branches.view(project);
  const ref = new Map(view.branches.map((b) => [b.id, b.ref]));
  const of = (kind: string) => new Set(view.overlaps.filter((o) => o.kind === kind && o.other).map((o) => pair(ref.get(o.one)!, ref.get(o.other!)!)));
  const withTarget = new Set(view.overlaps.filter((o) => o.kind === "conflict" && !o.other).map((o) => ref.get(o.one)!));
  return { conflicts: of("conflict"), overlaps: of("overlap"), withTarget };
}

/** A history where nearly every pair conflicts, or none does, would let a careless detector pass. */
type Agreement = ReturnType<typeof agreement>;
const discriminating = ({ truth, all }: { truth: number; all: number }): Verdict => ({
  what: "the history has both answers in it (between 15% and 85% conflict)",
  held: truth >= 0.15 * all && truth <= 0.85 * all,
  measured: `${truth} of ${all}`,
});

const parts: Record<string, () => Promise<{ results: unknown; verdicts: Verdict[] }>> = {
  /** Every pair of six made-up histories, against real merges. In two of them the target stands still, so more branches meet. */
  truth: () =>
    lab(async (scope) => {
      const seeds = [11, 22, 33, 44, 55, 66];
      const sets = { truth: new Set<string>(), ours: new Set<string>(), names: new Set<string>() };
      const blamed = { asked: 0, untold: 0, ours: 0, plain: 0, oursAsOverlap: 0 };
      const target = { truth: new Set<string>(), ours: new Set<string>() };
      let [pairs, asked, branches] = [0, 0, 0];
      const each = seeds.map(async (seed) => {
        const repo = new Repo(scope);
        await importCommits(repo.path, history(chance(seed), 80, BRANCHES, 6, seed > 50));
        repo.git(["reset", "-q", "--hard", "main"]);
        const db = freshLedger(join(tempDir(scope, "ac-lab-"), "ledger.db"));
        scope.after(() => db.close());
        const refs = Array.from({ length: BRANCHES }, (_, i) => `b${i}`);
        const { source, branches: its } = observer(db, repo.path, join(tempDir(scope, "ac-lab-"), "data"));
        const look = await its.observe(repo.path);
        const real = await truth(repo, refs, 6);
        const found = said(its, repo.path);
        const add = (to: Set<string>, from: Iterable<string>) => {
          for (const x of from) to.add(`${seed} ${x}`);
        };
        // The baselines: two branches that changed a file of the same name, and a merge of the two as they are.
        const heads = refs.map((ref) => repo.head(ref));
        const changed = (await source.changes(heads, repo.head("main"))).map((change) => new Set(change.files.map((f) => f.path)));
        const all = refs.flatMap((_, i) => refs.slice(i + 1).map((_, j) => [i, i + 1 + j] as const));
        const plain = await source.merges(all.map(([i, j]) => ({ one: heads[i]!, other: heads[j]!, base: null })), repo.head("main"));
        const names = all.filter(([i, j]) => [...changed[i]!].some((f) => changed[j]!.has(f)));
        const named = (at: ReadonlyArray<readonly [number, number]>) => new Set(at.map(([i, j]) => pair(refs[i]!, refs[j]!)));
        add(sets.truth, real.conflicts);
        add(sets.ours, answerable(found.conflicts, real));
        add(sets.names, answerable(named(names), real));
        // Blamed: said to conflict with another branch, where what the two of them did doesn't. Only of a branch the
        // target itself conflicts with: for the others the real merges above have the answer.
        const asIs = named(all.filter((_, n) => "conflicts" in plain[n]!));
        for (const [p, conflict] of real.between) {
          blamed.asked++;
          if (conflict === null) blamed.untold++;
          if (conflict === false && asIs.has(p)) blamed.plain++;
          if (conflict === false && found.conflicts.has(p)) blamed.ours++;
          if (conflict === true && !found.conflicts.has(p)) blamed.oursAsOverlap++;
        }
        add(target.truth, real.withTarget);
        add(target.ours, found.withTarget);
        pairs += real.pairs;
        asked += look.asked;
        branches += refs.length;
      });
      await Promise.all(each);
      const [ours, names] = [agreement(sets.truth, sets.ours, pairs), agreement(sets.truth, sets.names, pairs)];
      const blame = { ...{ pairs: blamed.asked, cannotBeTold: blamed.untold }, plainMerge: blamed.plain, gitEvidence: blamed.ours, saidOnlyThatBothChangedIt: blamed.oursAsOverlap };
      const withTarget = agreement(target.truth, target.ours, branches);
      const right = (a: Agreement) => a.missed === 0 && a.falsePositives === 0;
      return {
        results: { seeds, gitEvidence: ours, withTarget, fileNamesAlone: names, blamedForTheTarget: blame, mergesAsked: asked },
        verdicts: [
          { what: "no conflict between two branches is missed and none is made up", held: right(ours), measured: ours },
          { what: "there are enough conflicts among them to miss one (40 or more)", held: ours.truth >= 40, measured: ours.truth },
          { what: "nor one with the target", held: right(withTarget) && withTarget.truth > 0, measured: withTarget },
          { what: "file names alone raise false alarms (first baseline)", held: names.falsePositives > 0, measured: names },
          { what: "merging two branches as they are blames some for what the target changed (second baseline), and this doesn't", held: blame.plainMerge > 0 && blame.gitEvidence === 0, measured: blame },
        ],
      };
    }),

  /** This repository's size: 1,500 files, 100 branches at work and 350 old ones, beside asking about every pair. */
  scale: () =>
    lab(async (scope) => {
      const repo = new Repo(scope);
      const commits = history(chance(7), 1500, 100, 12);
      const old = Array.from({ length: 350 }, (_, i): Planned => ({ ref: `old${i}`, from: "refs/heads/main", files: { [`old/${i}.txt`]: `${i}\n` }, at: commits[0]!.at - 40 * 86_400 }));
      await importCommits(repo.path, [...commits, ...old]);
      const db = freshLedger(join(tempDir(scope, "ac-lab-"), "ledger.db"));
      scope.after(() => db.close());
      const { branches, source } = observer(db, repo.path, join(tempDir(scope, "ac-lab-"), "data"));
      const first = await measured(() => branches.observe(repo.path));
      const store = await source.size();
      // The second baseline: every pair as it is, in a store that is ready, as this one is by now. A fifth of them, scaled up.
      const heads = Array.from({ length: 100 }, (_, i) => repo.head(`b${i}`));
      const all = heads.flatMap((a, i) => heads.slice(i + 1).map((b) => [a, b] as const));
      const sample = all.filter((_, i) => i % 5 === 0);
      const plain = new GitRepository(repo.path, join(tempDir(scope, "ac-lab-"), "data"));
      await plain.prepare();
      const every = await measured(() => plain.merges(sample.map(([one, other]) => ({ one, other, base: null })), repo.head("main")));
      const again: number[] = [];
      let quiet = first;
      for (let i = 0; i < 5; i++) {
        quiet = await measured(() => branches.observe(repo.path));
        again.push(quiet.ms);
      }
      await importCommits(repo.path, [{ ref: "b5", from: repo.head("b5"), files: { "src/area0/file0.ts": "moved on\n" }, at: Math.floor(Date.now() / 1000) }]);
      const moved = await measured(() => branches.observe(repo.path));
      const cost = ({ value: _, ...m }: typeof first) => m;
      return {
        results: {
          firstLook: { ...cost(first), look: { ...first.value, target: undefined } },
          repeatedLook: { ...cost(quiet), ms: spread(again), asked: quiet.value.asked },
          afterOneBranchMoved: { ...cost(moved), asked: moved.value.asked },
          everyPair: { pairs: all.length, sampled: sample.length, sampleMs: every.ms, estimateForAllMs: round((every.ms * all.length) / sample.length) },
          storeKiB: round(store / 1024),
        },
        verdicts: [
          { what: "a first look at 100 branches takes under 20 s", held: first.ms < 20_000, measured: first.ms },
          { what: "a look when nothing changed takes under 2 s and asks for no merge", held: spread(again).p95 < 2000 && quiet.value.asked === 0, measured: spread(again) },
          { what: "one branch that moved costs only its own pairs", held: moved.value.asked < 100 && moved.ms < first.ms, measured: [moved.value.asked, moved.ms] },
          { what: "the engine is never held up for 100 ms", held: Math.max(first.longestPauseMs, moved.longestPauseMs, quiet.longestPauseMs) < 100, measured: first.longestPauseMs },
          { what: "most pairs are never asked about", held: first.value.candidates < all.length / 2, measured: `${first.value.candidates} of ${all.length}` },
        ],
      };
    }),

  /** Ten agents commit while looks run: every look answers, and once they stop the next one says what is true. */
  moving: () =>
    lab(async (scope) => {
      const repo = new Repo(scope);
      const c = chance(5);
      await importCommits(repo.path, history(c, 60, 10, 12, true));
      repo.git(["reset", "-q", "--hard", "main"]);
      const refs = Array.from({ length: 10 }, (_, i) => `b${i}`);
      const places = refs.map((ref) => join(repo.root, `at-${ref}`));
      for (const [i, ref] of refs.entries()) repo.git(["worktree", "add", "-q", places[i]!, ref]);
      const db = freshLedger(join(tempDir(scope, "ac-lab-"), "ledger.db"));
      scope.after(() => db.close());
      const { branches } = observer(db, repo.path, join(tempDir(scope, "ac-lab-"), "data"));
      let working = true;
      const before = Number(repo.git(["rev-list", "--count", "--all"]));
      let commits = 0;
      const refused: string[] = [];
      const agents = places.map(async (at, i) => {
        for (let n = 0; working; n++) {
          // Mostly its own file, now and then a line of one of six that others change too. One that is gone here isn't.
          const shared = `src/area${c.whole(4)}/file${c.whole(12)}.ts`;
          const file = c.next() < 0.7 || !existsSync(join(at, shared)) ? `agents/${i}.txt` : shared;
          if (file === shared) edit(at, file, c.whole(40), `agent ${i} at ${n}`);
          else repo.write({ [file]: `${n}\n` }, at);
          // Every one of its commands has to succeed: there is always something to add and to commit.
          for (const args of [["add", "--", file], ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qm", "More"]]) {
            const done = await run("git", args, at);
            if (done.code !== 0) refused.push(`${args.at(-1)}: ${done.err || done.out}`.slice(0, 300));
            else if (args.includes("commit")) commits++;
          }
          await wait(20);
        }
      });
      const looks: number[] = [];
      let failed = 0;
      const until = performance.now() + 10_000;
      while (performance.now() < until) {
        const look = await measured(() => branches.observe(repo.path)).catch(() => null);
        if (look) looks.push(look.ms);
        else failed++;
      }
      working = false;
      await Promise.all(agents);
      const made = Number(repo.git(["rev-list", "--count", "--all"])) - before;
      await branches.observe(repo.path);
      const real = await truth(repo, refs);
      const ours = agreement(real.conflicts, answerable(said(branches, repo.path).conflicts, real), real.pairs);
      return {
        results: { commits, commitsInTheRepository: made, looks: spread(looks), failed, refused, after: ours },
        verdicts: [
          { what: "every look answers while branches move", held: failed === 0 && looks.length > 0, measured: { looks: looks.length, commits, failed } },
          { what: "not one of the agents' own git commands failed, and every commit is there", held: !refused.length && made === commits && commits > 50, measured: { refused, commits, made } },
          { what: "once they stop, the next look is right", held: ours.missed === 0 && ours.falsePositives === 0, measured: ours },
          discriminating(ours),
        ],
      };
    }),

  /** The engine is killed at different moments of a look. The next one finds a sound ledger and tells nobody twice. */
  crash: () =>
    lab(async (scope) => {
      const repo = new Repo(scope);
      await importCommits(repo.path, history(chance(9), 80, 24, 5));
      const data = tempDir(scope, "ac-lab-");
      const file = join(data, "ledger.db");
      const db = freshLedger(file);
      const add = db.prepare("INSERT INTO sessions (key, agent, session_id, cwd, updated_at) VALUES (?, 'claude', ?, ?, ?)");
      for (let i = 0; i < 24; i++) {
        const at = join(repo.root, `at-b${i}`);
        repo.git(["worktree", "add", "-q", at, `b${i}`]);
        add.run(`claude:s${i}`, `s${i}`, at, Date.now());
      }
      db.close();
      const start = () => fork(import.meta.filename, ["child", repo.path, data], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
      const outcomes: string[] = [];
      // Most of them around the end of a look, where it records what it found.
      for (const after of [200, 700, 1100, 1300, 1400, 1450, 1500, 1550, 1600, 1700, 1900]) {
        const child = start();
        await new Promise((ready) => child.once("message", ready));
        await wait(after);
        const died = new Promise((done) => child.once("exit", done));
        child.kill("SIGKILL");
        await died;
        const at = openDb(file);
        const [sound, recorded, told] = [
          at.prepare("PRAGMA integrity_check").get()!.integrity_check === "ok" && at.prepare("PRAGMA foreign_key_check").all().length === 0,
          Number(at.prepare("SELECT count(*) n FROM development_overlaps").get()!.n),
          Number(at.prepare("SELECT count(*) n FROM development_notices").get()!.n),
        ];
        at.close();
        outcomes.push(`${after} ms: ${sound ? "sound" : "DAMAGED"}, ${recorded} findings, ${told} notices`);
      }
      const last = openDb(file);
      scope.after(() => last.close());
      const { branches } = observer(last, repo.path, join(data, "development-data"));
      await branches.observe(repo.path);
      const count = () => Number(last.prepare("SELECT count(*) n FROM development_notices").get()!.n);
      const once = count();
      await branches.observe(repo.path);
      const twice = last.prepare("SELECT 1 FROM development_notices GROUP BY session, about, kind HAVING count(*) > 1").all().length;
      const real = await truth(repo, Array.from({ length: 24 }, (_, i) => `b${i}`));
      const ours = agreement(real.conflicts, answerable(said(branches, repo.path).conflicts, real), real.pairs);
      return {
        results: { outcomes, after: ours, notices: once },
        verdicts: [
          { what: "the ledger is sound after every kill", held: outcomes.every((o) => !o.includes("DAMAGED")), measured: outcomes },
          { what: "the next look is right", held: ours.missed === 0 && ours.falsePositives === 0, measured: ours },
          { what: "nobody is told of a finding twice", held: twice === 0 && count() === once, measured: { twice, notices: once } },
        ],
      };
    }),

  /** Conflicts between files nobody committed yet: found before the commit, and the same ones once it is made. */
  work: () =>
    lab(async (scope) => {
      const repo = new Repo(scope);
      const c = chance(3);
      await importCommits(repo.path, history(c, 60, 12, 12, true));
      repo.git(["reset", "-q", "--hard", "main"]);
      const refs = Array.from({ length: 12 }, (_, i) => `b${i}`);
      const data = tempDir(scope, "ac-lab-");
      const db = freshLedger(join(data, "ledger.db"));
      scope.after(() => db.close());
      const add = db.prepare("INSERT INTO sessions (key, agent, session_id, cwd, updated_at) VALUES (?, 'claude', ?, ?, ?)");
      const places = refs.map((ref) => join(repo.root, `at-${ref}`));
      for (const [i, ref] of refs.entries()) {
        repo.git(["worktree", "add", "-q", places[i]!, ref]);
        add.run(`claude:${ref}`, ref, places[i]!, Date.now());
        for (let n = 0; n < 6; n++) edit(places[i]!, `src/area${c.whole(4)}/file${c.whole(12)}.ts`, c.whole(40), `${ref} is working on this`);
        if (c.next() < 0.5) repo.git(["add", "-A"], places[i]);
      }
      const { branches } = observer(db, repo.path, join(data, "development-data"));
      const before = repo.fingerprint();
      const look = await measured(() => branches.observe(repo.path));
      const untouched = repo.fingerprint() === before;
      const early = said(branches, repo.path).conflicts;
      const committed = await truth(repo, refs);
      for (const at of places) repo.commit({}, "Now committed", at);
      const real = await truth(repo, refs);
      const ours = agreement(real.conflicts, answerable(early, real), real.pairs);
      const waiting = agreement(real.conflicts, answerable(committed.conflicts, real), real.pairs);
      return {
        results: { ms: look.ms, beforeTheCommit: ours, fromCommitsAlone: waiting },
        verdicts: [
          { what: "conflicts in uncommitted work are found before it is committed", held: ours.missed === 0 && ours.falsePositives === 0, measured: ours },
          discriminating(ours),
          { what: "commits alone would have missed some (the baseline)", held: waiting.missed > 0, measured: waiting },
          { what: "not one byte of the checkouts or of Git's own files changed", held: untouched, measured: untouched },
        ],
      };
    }),
};

const [which, ...args] = process.argv.slice(2);
if (which === "child") {
  const [project, data] = args as [string, string];
  mkdirSync(join(data, "development-data"), { recursive: true });
  const { branches } = observer(openDb(join(data, "ledger.db")), project, join(data, "development-data"));
  process.send!("ready");
  for (;;) await branches.observe(project);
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
  report(which ? `overlap-${which}` : "overlap", results, verdicts);
}
