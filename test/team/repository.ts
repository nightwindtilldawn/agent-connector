// The rehearsal's project as a Git repository, for a night in which a worker waits on its branch's checks
// (test/team/overnight.test.ts), as test/team/background.test.ts makes its own. Git is given settings of its own:
// nothing of the owner's is read, and nothing leaves the rehearsal's temporary folder.
import "./homes.ts";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Harness } from "./harness.ts";

export function repository(h: Harness) {
  const settings = join(h.root, "gitconfig");
  writeFileSync(
    settings,
    "[user]\n\tname = Test\n\temail = test@example.invalid\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n[gc]\n\tauto = 0\n",
  );
  const env = { ...process.env, GIT_CONFIG_GLOBAL: settings, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  const git = (args: string[], cwd = h.project) => {
    const at = `${Math.floor(Date.now() / 1000)} +0000`;
    return execFileSync("git", args, {
      cwd,
      env: { ...env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  };
  const commit = (file: string, text: string, cwd = h.project) => {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
    git(["add", "-A"], cwd);
    git(["commit", "-q", "-m", `Write ${file}`], cwd);
    return git(["rev-parse", "HEAD"], cwd);
  };
  git(["init", "-q"]);
  commit("README.md", "# Rehearsal\n");
  return {
    commit,
    head: (ref: string) => git(["rev-parse", ref]),
    /** A branch in a linked worktree beside the project, as an agent has one. */
    branch: (ref: string) => {
      const folder = join(h.root, "worktrees", ref);
      git(["worktree", "add", "-q", "-b", ref, folder, "main"]);
      return folder;
    },
  };
}
