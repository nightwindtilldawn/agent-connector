// Files that left a folder because its checkout moved to another branch, and not because anybody deleted them. A
// session that finishes one task on its branch and begins the next one's branch from `main` leaves the first task's
// files behind: they are gone from the folder and stand in the repository as they were. Without this every such file was
// called deleted, and a deletion is the owner's, so a worker with more than one branch couldn't finish a task by itself.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";

/** A file that is gone from a folder, by its path from there, with what it held by then. */
export interface GoneFile {
  path: string;
  /** The ids git would give what it held: as it stood there, and with the line endings a repository may keep. */
  ids: readonly string[];
}

/** How many files are asked about at once. With more gone than that nothing is said of any. */
export const ASKED_MOST = 1000;

/** The id git gives a file with this text. */
export const contentId = (text: Buffer) => createHash("sha1").update(`blob ${text.length}\0`).update(text).digest("hex");

/** Each time a file of these was written or removed in the history of `revs`, by its path from the folder, and the id of what it held then. */
function history(folder: string, revs: readonly string[], paths: readonly string[], ms: number): Promise<Map<string, Set<string>>> {
  // The folder's own repository answers. Nothing is fetched, and no program is run that a repository or its owner named.
  const env = {
    ...process.env,
    ...{ GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_COMMON_DIR: undefined },
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const args = [
    "--literal-pathspecs",
    ...["-c", "core.fsmonitor=false", "-c", "core.quotepath=off", "-c", "log.showRoot=true"],
    ...["log", "--full-history", "-m", "--no-renames", "--no-ext-diff", "--no-show-signature", "--no-color"],
    ...["--relative", "--raw", "--no-abbrev", "--format=", "-z", ...revs, "--stdin"],
  ];
  return new Promise((done, fail) => {
    const child = execFile("git", args, { cwd: folder, env, maxBuffer: 50 * 1024 * 1024, timeout: ms, windowsHide: true }, (error, out) => {
      if (error) return fail(error);
      const found = new Map<string, Set<string>>();
      const parts = out.split("\0");
      // ":<mode> <mode> <id before> <id after> <letter>", then the path.
      for (let i = 0; i + 1 < parts.length; i++) {
        const head = /^\s*:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) [A-Z]\d*$/.exec(parts[i]);
        if (!head) continue;
        const path = parts[++i];
        found.set(path, (found.get(path) ?? new Set()).add(head[1]));
      }
      done(found);
    });
    child.stdin?.on("error", () => {}); // git may be gone before it has read it all: its own failure says so
    child.stdin?.end(["--", ...paths, ""].join("\n"));
  });
}

/**
 * Which of these files went with a branch. For each of them both must hold:
 * - The history of what the folder has checked out now never had a file by that path. So nobody removed it there: a file
 *   that was deleted, in the folder or by a commit, stood in that history before.
 * - A branch still has it in its own history, with what it held in the folder. So nothing of it is lost.
 *
 * Any other file is gone for all anybody can tell, and so is each of them where git can't say, or not in time.
 */
export async function wentWithBranch(folder: string, gone: readonly GoneFile[], ms = 10_000): Promise<ReadonlySet<string>> {
  const asked = gone.filter((f) => !/[\r\n]/.test(f.path));
  if (!asked.length || gone.length > ASKED_MOST) return new Set();
  const paths = asked.map((f) => f.path);
  try {
    const [here, elsewhere] = await Promise.all([
      history(folder, ["HEAD"], paths, ms),
      history(folder, ["--branches", "--remotes", "--not", "HEAD"], paths, ms),
    ]);
    return new Set(asked.filter((f) => !here.has(f.path) && f.ids.some((id) => elsewhere.get(f.path)?.has(id))).map((f) => f.path));
  } catch {
    return new Set();
  }
}
