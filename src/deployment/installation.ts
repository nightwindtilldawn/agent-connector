// The installation: a Git checkout the application runs from. What it is at, what another version would be, and moving
// it from one to the other. Reading changes nothing. Only `move` and `swapPackages` write, and only the command that
// carries a plan out calls them (src/deployment/carry.ts).
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { LOCK_FILE } from "./gate.ts";
import type { Deployment, Version } from "./history.ts";

const GIT_MS = 120_000;
const LOCK = "package-lock.json";
const MODULES = "node_modules";

export class Installation {
  readonly folder: string;
  constructor(folder: string) {
    this.folder = folder;
  }

  private git(args: readonly string[], env: Record<string, string> = {}): Promise<string> {
    const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k)));
    return new Promise((done, fail) =>
      execFile(
        "git",
        [...args],
        {
          cwd: this.folder,
          env: { ...clean, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...env },
          encoding: "utf8",
          maxBuffer: 1 << 28,
          timeout: GIT_MS,
          windowsHide: true,
        },
        (error, out, said) => (error ? fail(new Error(said.trim().split("\n")[0] || error.message)) : done(out)),
      ),
    );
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
   * Moves the checkout to a version. `ours`: a move of this very run was cut short, so what is changed in tracked files
   * is that move's own half-written work, which goes to `keep` before it is undone. Otherwise a changed file stops it.
   */
  async move(to: Version, ours: number | null = null, keep: string | null = null): Promise<void> {
    const lock = await this.git(["rev-parse", "--git-path", "index.lock"]).then(
      (p) => join(this.folder, p.trim()),
      () => null,
    );
    // A Git that was ended leaves its lock. Only one that is this run's is put aside: younger than the run, and at rest.
    if (ours !== null && lock && existsSync(lock) && statSync(lock).mtimeMs >= ours && Date.now() - statSync(lock).mtimeMs > 2_000)
      renameSync(lock, `${lock}.left-${Date.now()}`);
    if (ours !== null && (await this.ask(["status", "--porcelain", "--untracked-files=no"]))) {
      // Were some of it somebody's after all, it is in this file.
      if (keep) writeFileSync(keep, await this.git(["diff", "--binary", "HEAD"]));
      await this.git(["reset", "--quiet", "--hard", "HEAD"]);
    }
    const named = to.branch && (await this.ask(["rev-parse", "--verify", "--quiet", `refs/heads/${to.branch}`]));
    if (to.branch && named === to.commit) await this.git(["switch", "--quiet", to.branch]);
    else if (to.branch && !named) await this.git(["switch", "--quiet", "--no-track", "-c", to.branch, to.commit!]);
    else await this.git(["switch", "--quiet", "--detach", to.commit!]);
    const now = await this.now();
    if (now.commit !== to.commit || now.changed) throw new Error("The checkout didn't arrive at that version.");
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
