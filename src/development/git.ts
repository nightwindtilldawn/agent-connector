// What development coordination asks of a project's version control, and Git's answers (ADR 0010, decision 2).
//
// The project's repository and its checkouts are only read: no ref, index, hook or file there is written, and optional
// locks are off, so a look never gets in the way of an agent's own git command. What has to be written (trial merges,
// copies of uncommitted work, integration commits) goes to a bare store of the engine's own. The store borrows the
// project's objects, and has its own refs, index files and worktrees.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/** A branch as it is now. */
export interface Head {
  ref: string;
  commit: string;
  tree: string;
  /** When its commit was made, in milliseconds. */
  at: number;
}
/** A checkout of the project: `ref` is null when no branch is checked out in it. */
export interface CheckoutAt {
  path: string;
  commit: string;
  ref: string | null;
}
export interface FileTouched {
  path: string;
  /** Added, changed or deleted. A rename is one of each, so both of its names are there. */
  how: "A" | "M" | "D";
}
/** What a commit has that the target doesn't. */
export interface Change {
  /** Where it left the target. Null: they share no history. */
  base: string | null;
  files: FileTouched[];
  /** Its own commits, newest first, up to OWN_COMMITS. */
  commits: string[];
}
/** Uncommitted work in a checkout. */
export interface Working {
  files: FileTouched[];
  /** Those files committed on top of the checkout's commit, in the engine's store. Null: that couldn't be made. */
  commit: string | null;
}
export interface ConflictAt {
  path: string;
  /** Git's own word for it, as "contents" or "modify/delete". */
  kind: string;
}
/** What merging two commits gives. The same two always give the same. */
export type Merge = { clean: true; tree: string } | { clean: false; tree: string; conflicts: ConflictAt[] } | { failed: string };

export interface SourceControl {
  /** Every branch and checkout, as they are now. `merged`: the branches whose commits the target has. */
  look(target: string): Promise<{ branches: Head[]; checkouts: CheckoutAt[]; merged: Set<string> }>;
  /** A commit of the project by any name it has there, or null. */
  commit(name: string): Promise<Head | null>;
  change(commit: string, target: string): Promise<Change>;
  /** Null: nothing uncommitted. */
  working(checkout: CheckoutAt): Promise<Working | null>;
  /** What of the project decides how files are merged, apart from the two commits: its attributes at the target. */
  rules(target: string): Promise<string>;
  /** One answer for each pair, in order, under the target's rules. */
  merges(pairs: ReadonlyArray<readonly [string, string]>, target: string): Promise<Merge[]>;
  /** Whether `commit` has `ancestor` in its history. */
  contains(commit: string, ancestor: string): Promise<boolean>;
}

/** How many of a change's own commits are read. */
export const OWN_COMMITS = 500;
/** Merges done side by side. */
const SIDE_BY_SIDE = 4;
/** Uncommitted work with more paths than this is listed, not merged. */
const WORKING_PATHS = 2000;
const GIT_MS = 60_000;
const OID = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;

export class GitError extends Error {
  /** What git wrote about it. */
  readonly said: string;
  constructor(args: readonly string[], said: string) {
    super(`git ${args.find((a) => !a.startsWith("-") && !a.includes("=")) ?? ""} failed: ${said.trim().split("\n")[0] || "no message"}`);
    this.said = said;
  }
}

/** The environment of a git command here: none of the caller's own GIT_* (they may point it elsewhere), and English messages. */
export function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) if (!/^GIT_/i.test(name)) env[name] = value;
  return { ...env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", ...extra };
}

/** `core.fsmonitor`: a look must not start a program the repository's settings name. */
const QUIET = ["-c", "core.fsmonitor=false", "-c", "core.quotepath=off", "-c", "gc.auto=0", "-c", "maintenance.auto=false"];

export function git(
  args: readonly string[],
  { cwd, env, input, ms = GIT_MS }: { cwd?: string; env?: Record<string, string>; input?: string; ms?: number } = {},
): Promise<string> {
  return new Promise((done, fail) => {
    const child = execFile(
      "git",
      [...QUIET, ...args],
      { cwd, env: gitEnv(env), maxBuffer: 256 * 1024 * 1024, timeout: ms, windowsHide: true },
      (error, stdout, stderr) => (error ? fail(new GitError(args, stderr || error.message)) : done(stdout)),
    );
    if (input !== undefined) {
      child.stdin?.on("error", () => {}); // it may be gone before it has read everything: its own failure says so
      child.stdin?.end(input);
    }
  });
}

/** Runs `each` over the items, `width` at a time, and gives the answers in the items' order. */
export async function sideBySide<T, R>(items: readonly T[], width: number, each: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await each(items[i]!);
      }
    }),
  );
  return out;
}

const key = (path: string) => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));
export const pathDigest = (path: string) => createHash("sha256").update(key(path)).digest("hex").slice(0, 16);

/** Uncommitted files that are never copied out of a checkout: secrets, and what is too big to compare usefully. */
const PRIVATE = /(^|\/)(\.env(\..*)?|id_rsa[^/]*|[^/]*\.(pem|key|pfx|p12|sqlite(-\w+)?|db(-\w+)?|log|zip|7z|exe|dll|msi|bin))$/i;

export class GitRepository implements SourceControl {
  readonly project: string;
  /** The engine's own bare store for this project. */
  readonly store: string;
  private ready: Promise<string> | null = null;

  constructor(project: string, dataDir: string) {
    this.project = project;
    this.store = join(dataDir, "development", `${pathDigest(project)}.git`);
  }

  /** Makes the store on first use. Answers the project's common Git folder. */
  prepare(): Promise<string> {
    this.ready ??= this.make().catch((error) => {
      this.ready = null; // tried again at the next call
      throw error;
    });
    return this.ready;
  }

  private async make(): Promise<string> {
    const common = (await git(["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: this.project })).trim();
    if (!existsSync(join(this.store, "HEAD"))) {
      mkdirSync(this.store, { recursive: true });
      await git(["init", "-q", "--bare", this.store]);
      // Line endings and names are compared as the project's own checkouts have them.
      const settings = await git(["config", "--get-regexp", "^core\\.(autocrlf|eol|symlinks|filemode|ignorecase|longpaths)$"], { cwd: this.project }).catch(
        () => "",
      );
      for (const line of settings.split("\n").filter(Boolean)) {
        const at = line.indexOf(" ");
        await git([`--git-dir=${this.store}`, "config", line.slice(0, at), line.slice(at + 1)]);
      }
      // No hook, signature or editor of the owner's runs for the engine's own commits.
      for (const [name, value] of [
        ["core.hooksPath", join(this.store, "no-hooks")],
        ["commit.gpgSign", "false"],
        ["core.looseCompression", "0"],
      ])
        await git([`--git-dir=${this.store}`, "config", name!, value!]);
    }
    mkdirSync(join(this.store, "objects", "info"), { recursive: true });
    // Written each time: the project's folder may have moved, or been made again.
    writeFileSync(join(this.store, "objects", "info", "alternates"), `${join(common, "objects").replaceAll("\\", "/")}\n`);
    return common;
  }

  /** A git command on the engine's store. It sees the project's objects, and writes only here. */
  async own(args: readonly string[], options: { env?: Record<string, string>; input?: string; cwd?: string; ms?: number } = {}): Promise<string> {
    await this.prepare();
    return git([`--git-dir=${this.store}`, ...args], options);
  }

  /** A git command that only reads the project's repository. */
  private async read(args: readonly string[]): Promise<string> {
    return git([`--git-dir=${await this.prepare()}`, ...args]);
  }

  async look(target: string) {
    const [refs, worktrees, contained] = await Promise.all([
      this.read(["for-each-ref", "--format=%(refname)%00%(objectname)%00%(tree)%00%(committerdate:unix)", "refs/heads"]),
      this.read(["worktree", "list", "--porcelain", "-z"]),
      this.read(["for-each-ref", `--merged=${target}`, "--format=%(refname)", "refs/heads"]),
    ]);
    const branches = refs
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [ref, commit, tree, at] = line.split("\0") as [string, string, string, string];
        return { ref: ref.slice("refs/heads/".length), commit, tree, at: Number(at) * 1000 };
      });
    const checkouts = worktrees.split("\0\0").flatMap((record): CheckoutAt[] => {
      const lines = record.split("\0").filter(Boolean);
      const value = (name: string) => lines.find((l) => l.startsWith(`${name} `))?.slice(name.length + 1);
      const [path, commit, ref] = [value("worktree"), value("HEAD"), value("branch")];
      // A record of a folder that is gone, and one with no commit yet, hold nothing to compare.
      if (!path || !commit || /^0+$/.test(commit) || lines.some((l) => l === "prunable" || l.startsWith("prunable "))) return [];
      return [{ path: resolve(path), commit, ref: ref?.replace(/^refs\/heads\//, "") ?? null }];
    });
    const merged = new Set(
      contained
        .split("\n")
        .filter(Boolean)
        .map((ref) => ref.slice("refs/heads/".length)),
    );
    return { branches, checkouts, merged };
  }

  async commit(name: string): Promise<Head | null> {
    // Named after "--end-of-options", so a name can't be taken for one.
    const said = await this.read(["log", "-1", "--format=%H%x00%T%x00%ct", "--end-of-options", name, "--"]).catch(() => "");
    const [commit, tree, at] = said.trim().split("\0");
    return commit && OID.test(commit) ? { ref: name, commit, tree: tree!, at: Number(at) * 1000 } : null;
  }

  async change(commit: string, target: string): Promise<Change> {
    const base = (await this.own(["merge-base", target, commit]).catch(() => "")).trim() || null;
    const [files, own] = await Promise.all([
      base ? this.touched(base, commit) : this.own(["ls-tree", "-r", "-z", "--name-only", commit]).then((o) => o.split("\0").filter(Boolean).map(added)),
      this.own(["rev-list", `--max-count=${OWN_COMMITS}`, commit, `^${target}`]),
    ]);
    return { base, files, commits: own.split("\n").filter(Boolean) };
  }

  /** The files that differ between two commits. */
  async touched(from: string, to: string): Promise<FileTouched[]> {
    return statuses(await this.own(["diff-tree", "-r", "--no-renames", "--name-status", "-z", from, to]));
  }

  async working(checkout: CheckoutAt): Promise<Working | null> {
    // Its own index is read, never refreshed on disk: optional locks are off.
    const said = await git(["status", "--porcelain=v2", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=all"], { cwd: checkout.path });
    // "?" is a file git doesn't know, "1" one that changed (its two letters: in the index, and since), "u" one in the
    // middle of a merge.
    const how = (letters: string): FileTouched["how"] => (letters.includes("D") ? "D" : letters.includes("A") ? "A" : "M");
    const files = said.split("\0").flatMap((line): FileTouched[] => {
      if (line.startsWith("? ")) return [{ path: line.slice(2), how: "A" }];
      if (line.startsWith("1 ")) return [{ path: line.split(" ").slice(8).join(" "), how: how(line.slice(2, 4)) }];
      return line.startsWith("u ") ? [{ path: line.split(" ").slice(10).join(" "), how: "M" }] : [];
    });
    if (!files.length) return null;
    const shared = files.flatMap((f) => (!PRIVATE.test(f.path) && !f.path.endsWith("/") ? [f.path] : []));
    // Files in the middle of a merge hold its markers: no commit of them says anything.
    if (!shared.length || shared.length > WORKING_PATHS || said.split("\0").some((l) => l.startsWith("u "))) return { files, commit: null };
    return { files, commit: await this.copyOf(checkout, shared).catch(() => null) };
  }

  /** The named files of a checkout, committed on its commit in the engine's store. The same files give the same commit. */
  private async copyOf(checkout: CheckoutAt, paths: readonly string[]): Promise<string> {
    await this.prepare();
    const index = join(this.store, `work-${pathDigest(checkout.path)}.index`);
    const env = { GIT_INDEX_FILE: index };
    try {
      // From the commit, not from its own index: what is staged there and not named here (a secret) isn't copied.
      await this.own(["read-tree", checkout.commit], { env });
      await this.own([`--work-tree=${checkout.path}`, "update-index", "--add", "--remove", "--replace", "-z", "--stdin"], {
        env,
        cwd: checkout.path,
        input: `${paths.join("\0")}\0`,
      });
      return await this.commitTree((await this.own(["write-tree"], { env })).trim(), [checkout.commit], "Uncommitted work", 0);
    } finally {
      rmSync(index, { force: true });
      rmSync(`${index}.lock`, { force: true });
    }
  }

  /** A commit in the engine's store. The same tree, parents, message and time give the same commit. */
  async commitTree(tree: string, parents: readonly string[], message: string, at: number): Promise<string> {
    // "@": without it Git takes a small number for a day or an hour, and refuses it.
    const [name, email, date] = ["Agent Connector", "agent-connector@localhost", `@${Math.floor(at / 1000)} +0000`];
    const env = {
      ...{ GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date },
      ...{ GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_COMMITTER_DATE: date },
    };
    return (await this.own(["commit-tree", tree, ...parents.flatMap((p) => ["-p", p]), "-F", "-"], { env, input: message })).trim();
  }

  async rules(target: string): Promise<string> {
    return (await this.own(["rev-parse", "--verify", "-q", `${target}:.gitattributes`]).catch(() => "")).trim() || "none";
  }

  async merges(pairs: ReadonlyArray<readonly [string, string]>, target: string): Promise<Merge[]> {
    if (!pairs.length) return [];
    const size = Math.max(8, Math.ceil(pairs.length / SIDE_BY_SIDE));
    const parts = Array.from({ length: Math.ceil(pairs.length / size) }, (_, i) => pairs.slice(i * size, (i + 1) * size));
    return (await sideBySide(parts, SIDE_BY_SIDE, (part) => this.batch(part, target))).flat();
  }

  private async batch(pairs: ReadonlyArray<readonly [string, string]>, target: string): Promise<Merge[]> {
    try {
      const said = await this.own([`--attr-source=${target}`, "merge-tree", "--write-tree", "--stdin", "-z", "--name-only", "--allow-unrelated-histories"], {
        input: pairs.map(([a, b]) => `${a} ${b}\n`).join(""),
        ms: GIT_MS + pairs.length * 500,
      });
      const merges = readMerges(said);
      if (merges.length !== pairs.length) throw new Error(`git answered ${merges.length} of ${pairs.length} merges`);
      return merges;
    } catch (error) {
      // One commit that is gone ends the whole batch: each half is asked by itself, so only its own pairs fail.
      if (pairs.length === 1) return [{ failed: (error as Error).message }];
      const half = pairs.length >> 1;
      return [...(await this.batch(pairs.slice(0, half), target)), ...(await this.batch(pairs.slice(half), target))];
    }
  }

  async contains(commit: string, ancestor: string): Promise<boolean> {
    return this.own(["merge-base", "--is-ancestor", ancestor, commit]).then(
      () => true,
      () => false,
    );
  }

  /** The engine's store on disk, in bytes, without the objects it borrows. */
  size(): Promise<number> {
    return this.own(["count-objects", "-v"]).then((said) =>
      [...said.matchAll(/^(?:size|size-pack): (\d+)$/gm)].reduce((sum, [, kib]) => sum + Number(kib) * 1024, 0),
    );
  }

  /** Whether a folder is there: a checkout can be removed between two looks. */
  static there(path: string): boolean {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  }
}

const added = (path: string): FileTouched => ({ path, how: "A" });

function statuses(said: string): FileTouched[] {
  const parts = said.split("\0");
  const files: FileTouched[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) files.push({ path: parts[i + 1]!, how: parts[i] === "A" ? "A" : parts[i] === "D" ? "D" : "M" });
  return files;
}

/** `git merge-tree --stdin -z --name-only`, one result after another. Only one that conflicts has a list of messages. */
export function readMerges(said: string): Merge[] {
  const parts = said.split("\0");
  const merges: Merge[] = [];
  let i = 0;
  const until = () => {
    const from = i;
    while (i < parts.length && parts[i] !== "") i++;
    return parts.slice(from, i++);
  };
  while (i < parts.length && parts[i] !== "") {
    const clean = parts[i++] === "1";
    const tree = parts[i++] ?? "";
    const paths = until();
    if (clean) {
      merges.push({ clean, tree });
      continue;
    }
    const conflicts = new Map<string, ConflictAt>();
    while (i < parts.length && parts[i] !== "") {
      const count = Number(parts[i++]);
      const about = parts.slice(i, i + count);
      i += count;
      const kind = /^CONFLICT \((.+)\)$/.exec(parts[i++] ?? "")?.[1];
      i++; // the sentence says the same again
      if (kind && about[0] !== undefined) conflicts.set(about[0], { path: about[0], kind });
    }
    i++;
    // A path git leaves unmerged is one, whatever it says of it.
    for (const path of paths) if (!conflicts.has(path)) conflicts.set(path, { path, kind: "unmerged" });
    merges.push({ clean, tree, conflicts: [...conflicts.values()].sort((a, b) => (a.path < b.path ? -1 : 1)) });
  }
  return merges;
}
