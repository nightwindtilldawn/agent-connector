// The installation: a Git checkout the application runs from. What it is at, what another version would be, and moving
// it from one to the other. Reading changes nothing. Only `move` and `swapPackages` write, and only the command that
// carries a plan out calls them (src/deployment/carry.ts).
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { LOCK_FILE } from "./gate.ts";
import type { Deployment, Version } from "./history.ts";

const GIT_MS = 120_000;
/** A lock that Git hasn't touched for this long is one it left. */
const GIT_REST_MS = 2_000;
const LOCK = "package-lock.json";
const MODULES = "node_modules";
/** Without what a Git that started this one may have set. */
const gitEnv = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))),
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
});

export const changedBySomebody = (files: readonly string[]) =>
  `Files of the installation were changed by somebody else: ${files.slice(0, 5).join(", ")}${files.length > 5 ? ` and ${files.length - 5} more` : ""}.`;

export class Installation {
  readonly folder: string;
  constructor(folder: string) {
    this.folder = folder;
  }

  private git(args: readonly string[], env: Record<string, string> = {}, input = ""): Promise<string> {
    return new Promise((done, fail) => {
      const child = execFile(
        "git",
        [...args],
        {
          cwd: this.folder,
          env: { ...gitEnv(), ...env },
          encoding: "utf8",
          maxBuffer: 1 << 28,
          timeout: GIT_MS,
          windowsHide: true,
        },
        (error, out, said) => (error ? fail(new Error(said.trim().split("\n")[0] || error.message)) : done(out)),
      );
      child.stdin?.on("error", () => {}); // it ended without reading it
      child.stdin?.end(input);
    });
  }
  private ask = (args: readonly string[]) =>
    this.git(args).then(
      (o) => o.trim() || null,
      () => null,
    );

  /** What it is at. Nulls where it isn't a Git checkout: then nothing is known, and nothing is guessed. */
  async now(): Promise<Version & { changed: boolean; movedAt: number | null }> {
    const [commit, tree, branch, status, moved] = await Promise.all([
      this.ask(["rev-parse", "HEAD"]),
      this.ask(["rev-parse", "HEAD^{tree}"]),
      this.ask(["branch", "--show-current"]),
      this.ask(["status", "--porcelain", "--untracked-files=no"]),
      this.ask(["log", "-g", "-1", "--format=%gd", "--date=unix", "HEAD"]),
    ]);
    const at = /@\{(\d+)\}/.exec(moved ?? "")?.[1];
    return { commit, tree, branch, schema: commit ? await this.schema(commit) : null, changed: status !== null, movedAt: at ? Number(at) * 1000 : null };
  }
  /** The files that are touched when somebody moves the checkout to another commit, or edits it: Git's own, and each of the version's. */
  async files(): Promise<string[]> {
    const [its, version] = await Promise.all([
      this.git(["rev-parse", "--git-path", "HEAD", "--git-path", "index", "--git-path", "logs/HEAD"]),
      this.git(["ls-files", "-z"]),
    ]);
    return [...version.split("\0").filter(Boolean), ...its.trim().split(/\r?\n/)].map((path) => resolve(this.folder, path));
  }
  /** Another version by its commit, branch or tag. */
  async version(name: string): Promise<Version> {
    if (!/^[\w./-]{1,200}$/.test(name) || name.startsWith("-")) throw new Error("Name a commit or a branch.");
    const commit = await this.ask(["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`]);
    if (!commit) throw new Error("There is no such commit here.");
    return { commit, tree: await this.ask(["rev-parse", `${commit}^{tree}`]), branch: null, schema: await this.schema(commit) };
  }
  /** The ledger schema a version's code writes, as its list of migrations says. The version itself is asked too (rehearse). */
  async schema(commit: string): Promise<number | null> {
    const text = await this.ask(["show", `${commit}:src/migrations.ts`]);
    const all = [...(text ?? "").matchAll(/^\s+version: (\d+),/gm)].map((m) => Number(m[1]));
    return all.length ? Math.max(...all) : null;
  }
  /** Whether a version takes the lock of its data folder before it opens the ledger (src/deployment/gate.ts). */
  locks = async (commit: string) => ((await this.ask(["show", `${commit}:src/main.ts`])) ?? "").includes(LOCK_FILE);
  /** Whether a version writes down its own starts, with the version it is (src/deployment/engine.ts). */
  records = async (commit: string) => (await this.ask(["rev-parse", "--verify", "--quiet", `${commit}:src/deployment/engine.ts`])) !== null;
  contains = (commit: string, other: string) =>
    this.git(["merge-base", "--is-ancestor", other, commit]).then(
      () => true,
      () => false,
    );
  /** The digest of a version's list of packages, or null when it has none. */
  packages = (commit: string) => this.ask(["rev-parse", "--verify", "--quiet", `${commit}:${LOCK}`]);

  /** The pull requests merged between two versions, as the merges say. Those only in the first are the ones taken back. */
  async pulls(from: string, to: string): Promise<Deployment["pulls"]> {
    const said = (await this.ask(["log", "--first-parent", "--format=%H%x09%s%x09%b%x00", `${from}..${to}`])) ?? "";
    return said.split("\0").flatMap((entry) => {
      const [commit, subject = "", body = ""] = entry.trim().split("\t");
      if (!commit) return [];
      const merged = /^Merge pull request #(\d+)/.exec(subject)?.[1];
      const squashed = /\(#(\d+)\)$/.exec(subject)?.[1];
      const title = merged ? body.trim().split("\n")[0] || subject : subject;
      return [{ number: Number(merged ?? squashed) || null, title: title.slice(0, 200), commit }];
    });
  }

  /** A version's files in a folder of their own. Nothing of the installation or its repository changes. */
  async export(commit: string, into: string): Promise<void> {
    mkdirSync(into, { recursive: true });
    const index = `${into}.index`;
    try {
      await this.git(["read-tree", commit], { GIT_INDEX_FILE: index });
      await this.git(["checkout-index", "--all", "--force", `--prefix=${into.replaceAll("\\", "/")}/`], { GIT_INDEX_FILE: index });
    } finally {
      rmSync(index, { force: true });
    }
  }

  /**
   * What a move between two versions that was cut short left of itself, and what of the changes in tracked files it
   * doesn't explain: those are somebody's. Its own are the files that differ between the two, each as one of them has it,
   * gone, or the beginning of it, as a file is that was being written. `own`: those that are there.
   */
  async halfway(one: string, other: string): Promise<{ foreign: string[]; own: string[] }> {
    const names = async (args: string[]) => (await this.git(args)).split("\0").filter(Boolean);
    const files = async (commit: string) =>
      new Map((await names(["ls-tree", "-r", "-z", commit])).map((l) => [l.slice(l.indexOf("\t") + 1), l.split(/[ \t]/)[2]!] as const));
    const [changed, moves, first, second, head] = [
      await this.changes(),
      new Set(await names(["diff", "--name-only", "--no-renames", "-z", one, other])),
      await files(one),
      await files(other),
      await files("HEAD"),
    ];
    const its = async (path: string) => {
      const file = join(this.folder, path);
      if (!existsSync(file)) return true;
      if (!statSync(file).isFile()) return false;
      const sha = (await this.git(["hash-object", "--stdin-paths"], {}, `${path}\n`)).trim();
      const blobs = [first.get(path), second.get(path)].filter((b) => b !== undefined);
      if (blobs.includes(sha)) return true;
      const has = readFileSync(file);
      for (const commit of [one, other]) {
        const whole = await this.whole(commit, path);
        if (whole && has.length < whole.length && whole.subarray(0, has.length).equals(has)) return true;
      }
      return false;
    };
    const foreign: string[] = [];
    for (const path of changed) if (!moves.has(path) || !(await its(path))) foreign.push(path);
    const own = changed.filter((path) => !foreign.includes(path) && existsSync(join(this.folder, path)));
    // Files that only the other version has, and Git hadn't written down yet: they would stop the next move to it.
    for (const path of moves) if (!head.has(path) && !changed.includes(path) && existsSync(join(this.folder, path)) && (await its(path))) own.push(path);
    return { foreign, own };
  }
  /** The tracked files that aren't as the installed version has them. */
  changes = async () => (await this.git(["diff", "--name-only", "--no-renames", "-z", "HEAD"])).split("\0").filter(Boolean);
  /** A file of a version as a checkout writes it. */
  private whole(commit: string, path: string): Promise<Buffer | null> {
    const how = { cwd: this.folder, env: gitEnv(), encoding: "buffer", maxBuffer: 1 << 28, timeout: GIT_MS, windowsHide: true } as const;
    return new Promise((done) => execFile("git", ["cat-file", "--filters", `${commit}:${path}`], how, (error, out) => done(error ? null : out)));
  }

  /**
   * Moves the checkout to a version. `cut`: a move of a run that began then was cut short, on its way between `to` and
   * that other version. Whoever says so has made sure that what is changed is that move's own half-written work
   * (`halfway`). It is moved to a folder beside Git's own files, and not written over: an edit that came at the last
   * moment is in it. Otherwise a changed file stops it.
   */
  async move(to: Version, cut: { at: number; other: string } | null = null): Promise<void> {
    const lock = await this.git(["rev-parse", "--git-path", "index.lock"]).then(
      // In a checkout that is a worktree of another one, Git says a whole path.
      (p) => resolve(this.folder, p.trim()),
      () => null,
    );
    if (cut && lock) await this.released(lock, cut.at);
    if (cut) {
      const { foreign, own } = await this.halfway(to.commit!, cut.other);
      if (foreign.length) throw new Error(changedBySomebody(foreign));
      const left = resolve(this.folder, (await this.git(["rev-parse", "--git-path", `left-by-a-deployment-${Date.now()}`])).trim());
      for (const path of own) {
        const aside = join(left, path);
        mkdirSync(dirname(aside), { recursive: true });
        renameSync(join(this.folder, path), aside);
      }
      // Git's list is that of the commit again, and only the files that aren't there now are written.
      await this.git(["reset", "--quiet", "--mixed", "HEAD"]);
      const gone = await this.git(["ls-files", "--deleted", "-z"]);
      if (gone) await this.git(["checkout-index", "-z", "--stdin"], {}, gone);
    }
    const named = to.branch && (await this.ask(["rev-parse", "--verify", "--quiet", `refs/heads/${to.branch}`]));
    if (to.branch && named === to.commit) await this.git(["switch", "--quiet", to.branch]);
    else if (to.branch && !named) await this.git(["switch", "--quiet", "--no-track", "-c", to.branch, to.commit!]);
    else await this.git(["switch", "--quiet", "--detach", to.commit!]);
    const now = await this.now();
    if (now.commit !== to.commit || now.changed) throw new Error("The checkout didn't arrive at that version.");
  }

  /**
   * Waits for the lock of a Git that a run started which was cut short. That Git may still be at work, and takes its lock
   * away once it has moved all. One that was ended leaves it: then it is put aside, once it has been at rest for a while.
   * One from before the run is somebody's, and stays.
   */
  private async released(lock: string, since: number): Promise<void> {
    for (const end = Date.now() + GIT_REST_MS * 10; Date.now() < end; await wait(100)) {
      const at = statSync(lock, { throwIfNoEntry: false })?.mtimeMs;
      if (at === undefined || at < since) return;
      if (Date.now() - at <= GIT_REST_MS) continue;
      try {
        return renameSync(lock, `${lock}.left-${Date.now()}`);
      } catch {
        // Somebody has it open: it isn't at rest.
      }
    }
  }

  /** The installed packages go to `aside`, and the prepared ones take their place. Both are renames: whole, or not done. */
  swapPackages(prepared: string, aside: string): void {
    const [here, next] = [join(this.folder, MODULES), join(prepared, MODULES)];
    if (!existsSync(next)) return; // done before
    if (existsSync(here)) {
      mkdirSync(aside, { recursive: true });
      renameSync(here, join(aside, MODULES));
    }
    renameSync(next, here);
  }
  /** Undoes that, from whatever point it reached. */
  restorePackages(prepared: string, aside: string): void {
    const [here, was, next] = [join(this.folder, MODULES), join(aside, MODULES), join(prepared, MODULES)];
    if (!existsSync(was)) return;
    // Both there: somebody installed packages into the gap. Theirs are put aside, not removed.
    if (existsSync(here)) renameSync(here, existsSync(next) ? join(aside, `${MODULES}.found-${Date.now()}`) : next);
    renameSync(was, here);
  }
  runtime(): { node: string; electron: string | null; packages: string | null } {
    const read = (file: string) => (existsSync(join(this.folder, file)) ? readFileSync(join(this.folder, file), "utf8") : null);
    let electron: string | null = null;
    try {
      electron = String(JSON.parse(read(join(MODULES, "electron", "package.json")) ?? "null")?.version ?? "") || null;
    } catch {
      // unreadable: not known
    }
    return { node: process.version, electron, packages: null };
  }
}
