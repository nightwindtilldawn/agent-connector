import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

async function closesWithin(closed, milliseconds) {
  let timer;
  try {
    return await Promise.race([
      closed.then(() => true),
      new Promise((resolve) => { timer = setTimeout(() => resolve(false), milliseconds); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Launch a disposable Windows Claude CLI using a private, freshly created root and an existing workspace.
 * The caller starts the observation endpoint, supplies the named stdio MCP peers, and owns cleanup of these directories.
 */
export async function fixtureProfile(root, peers) {
  const mcpServers = Object.create(null);
  if (!peers.length) throw new Error("The fixture requires at least one MCP peer.");
  for (const { name, file, args } of peers) {
    if (!name || Object.hasOwn(mcpServers, name)) throw new Error("Each fixture peer needs a distinct name.");
    mcpServers[name] = { type: "stdio", command: process.execPath, args: [file, ...args] };
  }
  const configDir = join(root, "claude");
  const profile = join(root, "profile");
  const temp = join(root, "temp");
  for (const dir of [configDir, profile, temp]) await mkdir(dir);
  const mcp = join(root, "fixture-mcp.json");
  await writeFile(mcp, JSON.stringify({ mcpServers }), { flag: "wx" });

  const env = {};
  for (const key of ["SystemRoot", "SystemDrive", "WINDIR", "ComSpec", "PATH", "PATHEXT"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  Object.assign(env, {
    USERPROFILE: profile, HOME: profile, APPDATA: profile, LOCALAPPDATA: profile,
    TEMP: temp, TMP: temp, CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_BASE_URL: "http://127.0.0.1:0",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
  });
  return { configDir, mcp, env };
}

export async function startHarness({ root, workspace, sessionId, peers }) {
  const { configDir, mcp, env } = await fixtureProfile(root, peers);
  // Leaving stdin open permits normal MCP discovery. No prompt, SDK command or model request is submitted.
  const child = spawn("claude.exe", [
    "--bare", "--restricted", "--setting-sources", "", "--strict-mcp-config", "--mcp-config", mcp,
    "--session-id", sessionId, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--print",
  ], { cwd: workspace, env, windowsHide: true, stdio: ["pipe", "ignore", "ignore"] });
  // No data is written to this pipe. An early child exit can race with closing it.
  child.stdin.on("error", () => {});
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    await once(child, "spawn");
  } catch {
    throw new Error("Could not launch the disposable Claude CLI. Check that claude.exe is on PATH.");
  }
  let stopping;
  async function shutdown() {
    if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
    if (await closesWithin(closed, 3000)) return;
    child.kill();
    if (!(await closesWithin(closed, 3000))) throw new Error("The disposable Claude CLI did not exit.");
  }
  return { pid: child.pid, configDir, stop: () => (stopping ??= shutdown()) };
}
