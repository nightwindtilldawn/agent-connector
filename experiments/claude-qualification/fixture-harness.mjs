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

/** Stop just this fixture CLI, including when an early process exit races with closing stdin. */
export async function stopHarness(child, closed) {
  if (!child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end();
  if (await closesWithin(closed, 3000)) return;
  child.kill();
  if (!(await closesWithin(closed, 3000))) throw new Error("The disposable Claude CLI did not exit.");
}

/** Prepare a private profile and explicit named MCP peers. The caller owns the temporary directory. */
export async function fixtureProfile(root, peers) {
  const mcpServers = Object.create(null);
  if (!peers.length) throw new Error("The fixture requires at least one MCP peer.");
  for (const { name, file, args, dataDir } of peers) {
    if (!name || Object.hasOwn(mcpServers, name)) throw new Error("Each fixture peer needs a distinct name.");
    mcpServers[name] = { type: "stdio", command: process.execPath, args: [file, ...args] };
    // The installed relay can use this fixture's discovery files without a wrapper process.
    if (dataDir !== undefined) {
      if (dataDir !== join(root, "fixture-engine")) throw Error("Expected this launch's disposable engine directory.");
      mcpServers[name].env = { AGENT_CONNECTOR_DATA: dataDir };
    }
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
  return { pid: child.pid, configDir, stop: () => (stopping ??= stopHarness(child, closed)) };
}
