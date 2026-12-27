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
import { agreement, type Chance, chance, importCommits, lab, measured, type Planned, report, round, run, spread, type Verdict } from "./lab.ts";

/** In each made-up history of `truth`: 120 pairs, each merged for real. */
const BRANCHES = 16;
const pair = (a: string, b: string) => (a < b ? `${a} ${b}` : `${b} ${a}`);
const text = (path: string, count = 40) => Array.from({ length: count }, (_, i) => `${path} line ${i + 1}\n`);

/** What the engine makes of a project, on a ledger of its own. */
function observer(db: Db, project: string, data: string) {
  const projects = new DevelopmentProjects(db);
  if (!projects.on().length) projects.save(project, { mode: "coordinate", target: "main" }, 0);
  const source = new GitRepository(project, data);
  const notices = new Notices(db);
  return {
    source,
    branches: new Branches(db, { projects, notices, source: () => source, access: { check: () => ({ ok: true }) as never }, projectOf: () => project }),
  };
}

/**
 * A project of `files` files and branches that change it as agents do: mostly edits in a few files, some additions,
 * deletions, renamed files and folders, files that take a folder's place, and branches built on other branches.
 * `still`: the target doesn't move meanwhile.
 */
function history(c: Chance, files: number, branches: number, hot: number, still = false) {
  const folders = Math.max(4, Math.round(files / 25));
  const names = Array.from({ length: files }, (_, i) => `src/area${i % folders}/file${i}.ts`);
  const base = new Map(names.map((n) => [n, text(n)]));
  const now = Math.floor(Date.now() / 1000);
  const commits: Planned[] = [{ ref: "main", from: null, files: Object.fromEntries([...base].map(([n, t]) => [n, t.join("")])), at: now - 90_000 }];
  const states = new Map([["main", base]]);
  for (let b = 0; b < branches; b++) {
    // The target moves on while branches are made, so they start from different commits of it.
    if (b % 4 === 3 && !still) {
      const main = new Map(states.get("main")!);
      const files: Record<string, string> = {};
      for (let n = 0; n < 3; n++) {
        const [name, at] = [names[c.whole(hot)]!, c.whole(40)];
        main.set(name, main.get(name)!.map((l, i) => (i === at ? `main changed line ${i + 1} before b${b}\n` : l)));
        files[name] = main.get(name)!.join("");
      }
      states.set("main", main);
      commits.push({ ref: "main", from: "refs/heads/main", files, at: now - 80_000 + b });
    }
    const ref = `b${b}`;
    const from = b > 2 && c.next() < 0.15 ? `b${c.whole(b)}` : "main";
    const state = new Map(states.get(from)!);
    const changed: Record<string, string | null> = {};
    const put = (name: string, lines: string[] | null) => {
      if (lines) state.set(name, lines);
      else state.delete(name);
      changed[name] = lines && lines.join("");
    };
    // Some files are touched by many branches, as a changelog, a schema or an index is.
    const file = () => (c.next() < 0.5 ? names[c.whole(hot)]! : c.pick(names));
    for (let n = 1 + c.whole(5); n > 0; n--) {
      const [name, how] = [file(), c.next()];
      const lines = state.get(name);
      if (how < 0.72 && lines) {
        const at = c.whole(lines.length);
        // A few make the very same change, which merges.
        put(name, lines.map((l, i) => (i === at ? (c.next() < 0.1 ? `the same change ${at}\n` : `${ref} changed line ${i + 1}\n`) : l)));
      } else if (how < 0.82) put(`${name.slice(0, name.lastIndexOf("/"))}/new-${c.whole(6)}.ts`, text(`${ref} new`, 5));
      else if (how < 0.88 && lines) put(name, null);
      else if (how < 0.93 && lines) {
        put(name, null);
        put(name.replace(".ts", "-renamed.ts"), lines);
      } else if (how < 0.97) {
        const folder = name.slice(0, name.lastIndexOf("/") + 1);
        const to = `src/moved${c.whole(3)}/`;
        for (const [n, l] of [...state])
          if (n.startsWith(folder)) {
            put(n, null);
            put(n.replace(folder, to), l);
          }
      } else if (![...state.keys()].some((n) => n.startsWith(`docs/place${c.whole(3)}`))) put(c.next() < 0.5 ? "docs/place" : "docs/place/inside.md", text(ref, 3));
    }
    states.set(ref, state);
    commits.push({ ref, from: `refs/heads/${from}`, files: changed, at: now - 80_000 + b });
  }
  return commits;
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
      await run("git", ["reset", "-q", "--hard", onto], at);
      const said = await run("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "merge", "-q", "--no-edit", ref], at);
      if (said.code === 0) return (await run("git", ["rev-parse", "HEAD"], at)).out.trim();
      if (!(await run("git", ["ls-files", "--unmerged"], at)).out) throw new Error(`git merge failed without a conflict: ${onto} ${ref}`);
      await run("git", ["merge", "--abort"], at);
      await run("git", ["clean", "-fdq"], at);
      return null;
    } finally {
      free.push(at);
    }
  };
  const alone = await sideBySide(refs, width, (ref) => merge("main", ref));
  const inside = refs.flatMap((ref, i) => (alone[i] ? [{ ref, commit: alone[i] }] : []));
  const pairs = inside.flatMap((a, i) => inside.slice(i + 1).map((b) => ({ a, b })));
  const merged = await sideBySide(pairs, width, ({ a, b }) => merge(a.commit, b.ref));
  for (const path of places) repo.git(["worktree", "remove", "--force", path]);
  return {
    pairs: pairs.length,
    conflicts: new Set(pairs.flatMap(({ a, b }, i) => (merged[i] ? [] : [pair(a.ref, b.ref)]))),
    withTarget: new Set(refs.filter((_, i) => !alone[i])),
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
  /** Every pair of four made-up histories, against real merges. */
  truth: () =>
    lab(async (scope) => {
      const seeds = [11, 22, 33, 44];
      const sets = { truth: new Set<string>(), ours: new Set<string>(), names: new Set<string>() };
      const blamed = { ours: new Set<string>(), plain: new Set<string>() };
      const target = { truth: new Set<string>(), ours: new Set<string>() };
      let [pairs, asked, branches] = [0, 0, 0];
      const each = seeds.map(async (seed) => {
        const repo = new Repo(scope);
        await importCommits(repo.path, history(chance(seed), 80, BRANCHES, 6));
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
        // Blamed: said to conflict with another branch, where no path in conflict is one that both of them changed. Only
        // of a branch the target itself conflicts with: for the others the real merges above have the answer.
        const behind = (p: string) => p.split(" ").some((ref) => real.withTarget.has(ref));
        const fooled = all.filter(([i, j], n) => {
          const merge = plain[n]!;
          return "conflicts" in merge && !merge.conflicts.some(({ path }) => changed[i]!.has(path) && changed[j]!.has(path));
        });
        add(blamed.plain, [...named(fooled)].filter(behind));
        add(blamed.ours, [...named(fooled)].filter((p) => behind(p) && found.conflicts.has(p)));
        add(target.truth, real.withTarget);
        add(target.ours, found.withTarget);
        pairs += real.pairs;
        asked += look.asked;
        branches += refs.length;
      });
      await Promise.all(each);
      const [ours, names] = [agreement(sets.truth, sets.ours, pairs), agreement(sets.truth, sets.names, pairs)];
      const blame = { plainMerge: blamed.plain.size, gitEvidence: blamed.ours.size };
      const withTarget = agreement(target.truth, target.ours, branches);
      const right = (a: Agreement) => a.missed === 0 && a.falsePositives === 0;
      return {
        results: { seeds, gitEvidence: ours, withTarget, fileNamesAlone: names, blamedForTheTarget: blame, mergesAsked: asked },
        verdicts: [
          { what: "no conflict between two branches is missed and none is made up", held: right(ours), measured: ours },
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
      const again: number[] = [];
      let quiet = first;
      for (let i = 0; i < 5; i++) {
        quiet = await measured(() => branches.observe(repo.path));
        again.push(quiet.ms);
      }
      await importCommits(repo.path, [{ ref: "b5", from: repo.head("b5"), files: { "src/area0/file0.ts": "moved on\n" }, at: Math.floor(Date.now() / 1000) }]);
      const moved = await measured(() => branches.observe(repo.path));
      // The second baseline: all pairs, one batch, as the first probe did it. A part of them, scaled up.
      const heads = Array.from({ length: 100 }, (_, i) => repo.head(`b${i}`));
      const all = heads.flatMap((a, i) => heads.slice(i + 1).map((b) => [a, b] as const));
      const sample = all.filter((_, i) => i % 10 === 0);
      const every = await measured(() => new GitRepository(repo.path, join(tempDir(scope, "ac-lab-"), "data")).merges(sample.map(([one, other]) => ({ one, other, base: null })), repo.head("main")));
      const cost = ({ value: _, ...m }: typeof first) => m;
      return {
        results: {
          firstLook: { ...cost(first), look: { ...first.value, target: undefined } },
          repeatedLook: { ...cost(quiet), ms: spread(again), asked: quiet.value.asked },
          afterOneBranchMoved: { ...cost(moved), asked: moved.value.asked },
          everyPair: { pairs: all.length, sampled: sample.length, ms: every.ms, wouldTakeMs: round((every.ms * all.length) / sample.length) },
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
      let [working, commits, refused] = [true, 0, 0];
      const agents = places.map(async (at, i) => {
        while (working) {
          // Mostly its own file, now and then a line of one of six that others change too.
          if (c.next() < 0.7) repo.write({ [`agents/${i}.txt`]: `${commits}\n` }, at);
          else edit(at, `src/area${c.whole(4)}/file${c.whole(12)}.ts`, c.whole(40), `agent ${i} at ${commits}`);
          const done = await run("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "commit", "-qam", "More"], at);
          if (done.code === 0) commits++;
          else if (/index\.lock|cannot lock/i.test(done.out)) refused++;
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
      await branches.observe(repo.path);
      const real = await truth(repo, refs);
      const ours = agreement(real.conflicts, answerable(said(branches, repo.path).conflicts, real), real.pairs);
      return {
        results: { commits, looks: spread(looks), failed, refused, after: ours },
        verdicts: [
          { what: "every look answers while branches move", held: failed === 0 && looks.length > 0, measured: { looks: looks.length, commits, failed } },
          { what: "no agent's own git command is refused because of a look", held: refused === 0, measured: refused },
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
