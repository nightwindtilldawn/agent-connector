// What development coordination asks of a project's version control, and Git's answers (ADR 0010, decision 2).
//
// The project's repository and its checkouts are only read: no ref, index, hook or file there is written, and optional
// locks are off, so a look never gets in the way of an agent's own git command. What has to be written (trial merges,
// copies of uncommitted work, integration commits) goes to a bare store of the engine's own. The store borrows the
// project's objects, and has its own refs, index files and worktrees.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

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
  tree: string;
  files: FileTouched[];
  /** Folders the target had there and it no longer has: Git may take one for renamed, and move what others add to it. */
  emptied: string[];
  /** Its own commits, newest first. */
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
/** Two commits to merge, or, with a base, two trees that both came from it. */
export interface Ask {
  one: string;
  other: string;
  base: string | null;
}
/** What a merge gives. The same ask always gives the same under the same rules. */
export type Merge = { clean: true; tree: string } | { clean: false; tree: string; conflicts: ConflictAt[] } | { failed: string };

export interface SourceControl {
  /** Every branch and checkout, as they are now. `merged`: the branches whose commits the target has. */
  look(target: string): Promise<{ branches: Head[]; checkouts: CheckoutAt[]; merged: Set<string> }>;
  /** A commit of the project by any name it has there, or null. */
  commit(name: string): Promise<Head | null>;
  /** What each commit has that the target doesn't, in order. */
  changes(commits: readonly string[], target: string): Promise<Change[]>;
  /** Null: nothing uncommitted. */
  working(checkout: CheckoutAt): Promise<Working | null>;
  /** What of the project decides how files are merged, apart from the two commits: its attributes at the target. */
  rules(target: string): Promise<string>;
  /** One answer for each, in order, under the target's rules. */
  merges(asks: readonly Ask[], target: string): Promise<Merge[]>;
  /** A tree as a commit with these parents, kept by the engine alone. The same ones give the same commit. */
  combined(tree: string, parents: readonly string[]): Promise<string>;
  /** Whether `commit` has `ancestor` in its history. */
  contains(commit: string, ancestor: string): Promise<boolean>;
  /** The files that differ between two trees, for each pair. */
  differences(pairs: ReadonlyArray<readonly [string, string]>): Promise<FileTouched[][]>;
  /** Names a commit in the engine's store, so that it stays there. Null: forgets the name. */
  keep(name: string, commit: string | null): Promise<void>;
  /** A checkout of the engine's own, at a path that isn't there yet. */
  checkout(commit: string, path: string): Promise<void>;
  /** Removes one of those. What a link in it leads to stays. */
  discard(path: string): Promise<void>;
}

/** Merges done side by side. */
const SIDE_BY_SIDE = 4;
/** Uncommitted work with more paths than this is listed, not merged. */
const WORKING_PATHS = 2000;
const GIT_MS = 60_000;
/** `merge-tree` takes trees with a base of their own since this one. */
const OLDEST = [2, 45] as const;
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
    const [major = 0, minor = 0] = (await git(["--version"])).match(/\d+/g)?.map(Number) ?? [];
    if (major < OLDEST[0] || (major === OLDEST[0] && minor < OLDEST[1])) throw new Error(`This needs Git ${OLDEST.join(".")} or later.`);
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

  async changes(commits: readonly string[], target: string): Promise<Change[]> {
    if (!commits.length) return [];
    // Four commands for all of them, however many there are: one each would be hundreds.
    const listed = await this.own(["rev-list", "--parents", "--stdin"], { input: `${[...new Set(commits)].join("\n")}\n^${target}\n` });
    const parents = new Map<string, string[]>();
    for (const line of listed.split("\n").filter(Boolean)) {
      const [commit, ...its] = line.split(" ") as [string, ...string[]];
      parents.set(commit, its);
    }
    const place = new Map([...parents.keys()].map((commit, i) => [commit, i]));
    const found = await sideBySide(commits, SIDE_BY_SIDE, async (commit) => {
      const [own, left, next] = [new Set<string>(), new Set<string>(), [commit]];
      for (let at = next.pop(); at; at = next.pop()) {
        const its = parents.get(at);
        if (!its) left.add(at);
        else if (!own.has(at)) {
          own.add(at);
          next.push(...its);
        }
      }
      // It left the target at one commit, unless it merged the target since: then Git says which one counts.
      const base = left.size > 1 ? (await this.own(["merge-base", target, commit])).trim() : ([...left][0] ?? null);
      return { base, commits: [...own].sort((a, b) => place.get(a)! - place.get(b)!) };
    });
    const names = [...new Set([...commits, ...found.flatMap((f) => f.base ?? [])])];
    const trees = new Map((await this.resolved(names.map((n) => `${n}^{tree}`))).map((tree, i) => [names[i]!, tree!]));
    const pairs = found.map((f, i) => (f.base ? ([trees.get(f.base)!, trees.get(commits[i]!)!] as const) : null));
    const touched = await this.differences(pairs.filter((p) => p !== null));
    const files = await Promise.all(pairs.map((pair, i) => (pair ? touched.shift()! : this.everything(commits[i]!))));
    const folders = files.flatMap((list, i) =>
      [...new Set(list.flatMap((f) => (f.how === "D" ? above(f.path) : [])))].map((folder) => ({ i, folder, name: `${commits[i]}:${folder}` })),
    );
    const there = await this.resolved(folders.map((f) => f.name));
    return found.map((f, i) => ({
      ...{ base: f.base, tree: trees.get(commits[i]!)!, files: files[i]!, commits: f.commits },
      emptied: folders.flatMap((x, n) => (x.i === i && !there[n] ? [x.folder] : [])),
    }));
  }

  private everything(commit: string): Promise<FileTouched[]> {
    return this.own(["ls-tree", "-r", "-z", "--name-only", commit]).then((said) =>
      said
        .split("\0")
        .filter(Boolean)
        .map((path) => ({ path, how: "A" })),
    );
  }

  /** The object each name stands for, or null where there is none. */
  private async resolved(names: readonly string[]): Promise<Array<string | null>> {
    if (!names.length) return [];
    const said = await this.own(["cat-file", "--batch-check=%(objectname)", "-z"], { input: `${names.join("\0")}\0` });
    // One that is missing is named in full, and a name may hold a line's end: only whole answers are taken apart.
    const answers: Array<string | null> = [];
    let rest = said;
    for (const name of names) {
      const missing = `${name} missing\n`;
      const gone = rest.startsWith(missing);
      const end = gone ? missing.length : rest.indexOf("\n") + 1;
      answers.push(gone ? null : rest.slice(0, end - 1));
      rest = rest.slice(end);
    }
    return answers;
  }

  async differences(pairs: ReadonlyArray<readonly [string, string]>): Promise<FileTouched[][]> {
    if (!pairs.length) return [];
    const said = await this.own(["diff-tree", "--stdin", "-r", "--no-renames", "--name-status", "-z"], {
      input: pairs.map((p) => `${p.join(" ")}\n`).join(""),
    });
    const lists: FileTouched[][] = [];
    // Each pair's own line first, then a letter and a path for each file.
    for (let at = 0; at < said.length; ) {
      const line = /^[0-9a-f]{40,64} [0-9a-f]{40,64}\n/.exec(said.slice(at, at + 130));
      if (line) {
        lists.push([]);
        at += line[0].length;
        continue;
      }
      const [letter, path] = [said.indexOf("\0", at), said.indexOf("\0", said.indexOf("\0", at) + 1)];
      const how = said.slice(at, letter);
      lists.at(-1)!.push({ path: said.slice(letter + 1, path), how: how === "A" || how === "D" ? how : "M" });
      at = path + 1;
    }
    if (lists.length !== pairs.length) throw new Error(`git answered ${lists.length} of ${pairs.length} comparisons`);
    return lists;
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

  combined(tree: string, parents: readonly string[]): Promise<string> {
    return this.commitTree(tree, parents, "Combined", 0);
  }

  async merges(asks: readonly Ask[], target: string): Promise<Merge[]> {
    if (!asks.length) return [];
    const size = Math.max(8, Math.ceil(asks.length / SIDE_BY_SIDE));
    const parts = Array.from({ length: Math.ceil(asks.length / size) }, (_, i) => asks.slice(i * size, (i + 1) * size));
    return (await sideBySide(parts, SIDE_BY_SIDE, (part) => this.batch(part, target))).flat();
  }

  private async batch(asks: readonly Ask[], target: string): Promise<Merge[]> {
    try {
      const said = await this.own([`--attr-source=${target}`, "merge-tree", "--write-tree", "--stdin", "-z", "--name-only", "--allow-unrelated-histories"], {
        input: asks.map(({ one, other, base }) => `${base ? `${base} -- ` : ""}${one} ${other}\n`).join(""),
        ms: GIT_MS + asks.length * 500,
      });
      const merges = readMerges(said);
      if (merges.length !== asks.length) throw new Error(`git answered ${merges.length} of ${asks.length} merges`);
      return merges;
    } catch (error) {
      // One that is gone ends the whole batch: each half is asked by itself, so only what names it fails.
      if (asks.length === 1) return [{ failed: (error as Error).message }];
      const half = asks.length >> 1;
      return [...(await this.batch(asks.slice(0, half), target)), ...(await this.batch(asks.slice(half), target))];
    }
  }

  async contains(commit: string, ancestor: string): Promise<boolean> {
    return this.own(["merge-base", "--is-ancestor", ancestor, commit]).then(
      () => true,
      () => false,
    );
  }

  async keep(name: string, commit: string | null): Promise<void> {
    const ref = `refs/agent-connector/${name}`;
    await this.own(commit ? ["update-ref", ref, commit] : ["update-ref", "-d", ref]);
  }

  async checkout(commit: string, path: string): Promise<void> {
    mkdirSync(dirname(path), { recursive: true });
    await this.own(["worktree", "add", "-q", "--detach", path, commit], { ms: 5 * GIT_MS });
  }

  async discard(path: string): Promise<void> {
    // Never `git worktree remove --force`: it deletes through a junction, such as a linked node_modules. This unlinks one.
    await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    await this.own(["worktree", "prune"]);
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

/** Every folder a path is in, the innermost first. */
export function above(path: string): string[] {
  const folders: string[] = [];
  for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) folders.push(path.slice(0, at));
  return folders;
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
