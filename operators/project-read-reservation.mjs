import { execFile } from "node:child_process";
import { link, lstat, mkdir, open, readFile, realpath, unlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);
const attemptName = "AgentConnectorProjectRead-84-85-v1";
const merges = ["6a3c176b046555432c4c749947ce33c43e72e44f", "5c40ef26497f62830edf65f7be60988301cbdf72"];
const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const unavailable = () => Error("Project read preflight unavailable.");

export const MILESTONE = "Agent Connector PR #84 and PR #85 merged as 6a3c176 and 5c40ef2. PR #84 verified a scoped native Claude read and denial after owner revocation. PR #85 added the opt-in dedicated-subscription owner task for generated evidence.";

// Worktrees share the primary checkout's enrollment. No repository file content is read into the task.
export async function approvedRepository(operatorDir) {
  const env = { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL" };
  const invoke = async (path, args) => (await execute("git", ["-C", path, ...args], { windowsHide: true, timeout: 5000, maxBuffer: 8192, env })).stdout.trim();
  const git = (...args) => invoke(operatorDir, args);
  const common = await realpath(await git("rev-parse", "--path-format=absolute", "--git-common-dir"));
  const selected = await realpath(await invoke(process.cwd(), ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
  if (basename(common) !== ".git" || !same(common, selected)) throw unavailable();
  const root = dirname(common);
  const origin = await git("config", "--local", "--get", "remote.origin.url");
  if (basename(root).toLowerCase() !== "agent-connector" || !["https://github.com/nightwindtilldawn/agent-connector.git", "git@github.com:nightwindtilldawn/agent-connector.git"].includes(origin)) throw unavailable();
  for (const sha of merges) {
    const parents = (await git("rev-list", "--parents", "-n", "1", sha)).split(" ");
    if (parents.length !== 3 || parents[0] !== sha) throw unavailable();
    await git("merge-base", "--is-ancestor", sha, "HEAD");
  }
  return root;
}

// The stable OS account directory, independent of an invocation's cwd, login configuration, and data overrides.
export async function pilotParent() {
  const win = process.env.SystemRoot, local = process.env.LOCALAPPDATA;
  if (process.platform !== "win32" || !isAbsolute(win ?? "") || !isAbsolute(local ?? "")) throw unavailable();
  const { stdout } = await execute(join(win, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", "[Environment]::GetFolderPath('LocalApplicationData')"],
    { windowsHide: true, timeout: 5000, maxBuffer: 4096 });
  const observed = stdout.trim();
  if (!isAbsolute(observed) || !same(observed, local) || !same(await realpath(observed), observed)) throw unavailable();
  const parent = join(observed, "AgentConnectorQualification");
  if (!same(await realpath(parent), parent)) throw unavailable();
  return parent;
}

export async function reserveAttempt(parent) {
  if (!same(await realpath(parent), parent)) throw unavailable();
  const path = join(parent, attemptName);
  // mkdir without recursive is the one-shot claim across processes. Never remove or reuse this directory.
  await mkdir(path);
  return path;
}

export async function finishAttempt(dir, state) {
  if (!["completed", "stopped", "incomplete"].includes(state)) throw unavailable();
  const pending = join(dir, "outcome.pending");
  const file = await open(pending, "wx");
  try { await file.writeFile(state); await file.sync(); } finally { await file.close(); }
  // Publish a complete value without replacing an existing verdict.
  try { await link(pending, join(dir, "outcome")); } finally { await unlink(pending); }
}

export async function attemptStatus(parent) {
  const dir = join(parent, attemptName);
  let folder;
  try { folder = await lstat(dir); } catch (e) { if (e.code === "ENOENT") return "unused"; throw e; }
  if (!folder.isDirectory() || !same(await realpath(dir), dir)) throw unavailable();
  const file = join(dir, "outcome");
  let details;
  try { details = await lstat(file); } catch (e) { if (e.code === "ENOENT") return "reserved"; throw e; }
  if (!details.isFile() || details.nlink !== 1 || details.size > 16) throw unavailable();
  const state = await readFile(file, "utf8");
  if (!["completed", "stopped", "incomplete"].includes(state)) throw unavailable();
  return state;
}
