// The Agent Connector app's side of the engine: use one that's running, or
// start one and wait until it's ready, and stop only one it started. No
// Electron here, so tests run it with plain Node.
//
// - Use: server.json names a live process, and GET /api/v1/engine on its port
//   names the same process, so it's this data folder's engine and it answers.
//   Quitting the app leaves it running.
// - Start: Node 24 or later from PATH (inside Electron, process.execPath is
//   electron.exe, so the engine would be Electron: never fork). Ready once
//   server.json names that process and it answers. If it exits
//   first (another program has the port), its own message is the error, and
//   nothing is deleted.
// - Stop: "shutdown" over the channel it was started with; the engine drops
//   its connections and exits, which removes its server.json. Still running
//   after the deadline: killed, and once it has exited, server.json is removed
//   only if it names that process (a kill on Windows skips the engine's own
//   exit handler).
// - Again: an engine this app started that ended by itself, and not cleanly, is
//   started again a few times (startsAgain). Nobody may be there to do it.
import { spawn, execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";

export const MIN_NODE = 24;

/** The data folder, as the engine works it out (src/config.ts). */
export const dataDirOf = (env = process.env) => env.AGENT_CONNECTOR_DATA ?? join(env.LOCALAPPDATA ?? homedir(), "agent-connector");

/**
 * server.json's contents, or null when it's missing, unreadable or not one. Its hook key isn't required here:
 * the relay needs only the port, and an engine started before the hook key still names its port and pid.
 */
export function readServerFile(dataDir) {
  try {
    const v = JSON.parse(readFileSync(join(dataDir, "server.json"), "utf8"));
    return typeof v?.port === "number" &&
      typeof v?.pid === "number" &&
      (v.hookKey === undefined || typeof v.hookKey === "string") &&
      (v.instance === undefined || typeof v.instance === "string")
      ? v
      : null;
  } catch {
    return null; // not there, or being written
  }
}

/** Removes server.json only if it names `pid` (the same rule as src/server-file.ts). */
export function removeServerFile(dataDir, pid) {
  if (readServerFile(dataDir)?.pid !== pid) return false;
  rmSync(join(dataDir, "server.json"), { force: true });
  return true;
}

export function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM"; // there, and someone else's
  }
}

/** Node from PATH, version 24 or later; throws a message a person can act on. */
export function findNode(env = process.env) {
  const names = process.platform === "win32" ? ["node.exe"] : ["node"];
  for (const dir of (env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const file = join(dir.replace(/^"|"$/g, ""), name);
      if (!existsSync(file)) continue;
      let version = "";
      try {
        version = execFileSync(file, ["--version"], { encoding: "utf8", timeout: 10_000, windowsHide: true }).trim();
      } catch {
        continue; // not runnable: try the next one on PATH
      }
      const major = Number(/^v(\d+)\./.exec(version)?.[1]);
      if (major >= MIN_NODE) return { file, version };
      throw new Error(`Agent Connector needs Node.js ${MIN_NODE} or later; the node on PATH (${file}) is ${version}. Install a newer one from nodejs.org.`);
    }
  }
  throw new Error(`Agent Connector needs Node.js ${MIN_NODE} or later, and no node was found on PATH. Install it from nodejs.org.`);
}

/** The workbench key (src/workbench-auth.ts), or null when the engine hasn't made one. Only for this app's main process. */
export function readWorkbenchKey(dataDir) {
  try {
    const key = readFileSync(join(dataDir, "workbench-key"), "utf8").trim();
    return /^[0-9a-f]{48}$/.test(key) ? key : null;
  } catch {
    return null;
  }
}

/**
 * What the app (and `npm run open`) presents to one engine run: derived from the workbench key, that run's process
 * id and its random instance id (server.json), so the key itself never travels and a bearer is good for that run
 * only, even if Windows later gives another engine the same pid (src/workbench-auth.ts).
 */
export function appBearer(key, { pid, instance }) {
  return createHmac("sha256", key).update(`agent-connector/app-bearer/2:${pid}:${instance}`).digest("hex");
}

/**
 * A one-time link that signs a browser in to the workbench (docs/stage-7-design.md §7.11):
 * asked of the engine with the workbench key. Rejects with a message a person can act on.
 */
export async function pairingLink(info, key, pagePort = info.port) {
  const res = await fetch(`http://127.0.0.1:${info.port}/api/v1/workbench/pair-codes`, {
    method: "POST",
    headers: { authorization: `Bearer ${appBearer(key, info)}` },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || typeof body.code !== "string") throw new Error(body.error ?? `The engine refused a sign-in link (HTTP ${res.status}).`);
  // In the query, not the #: Windows' URL handlers may drop a fragment. The page takes it out of the address at once.
  return `http://127.0.0.1:${pagePort}/?pair=${body.code}`;
}

const PROBE_MS = 2000;

/** Whether the engine on `info.port` is the run server.json names (its pid, and its instance id when the file has one). */
export function answers(info, timeoutMs = PROBE_MS) {
  return new Promise((resolve) => {
    let settled = false;
    function finish(ready) {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (!ready) req.destroy();
      resolve(ready);
    }
    const failed = () => finish(false);
    const req = request({ host: "127.0.0.1", port: info.port, path: "/api/v1/engine", headers: { host: `127.0.0.1:${info.port}` } }, (res) => {
      let body = "";
      res.on("error", failed);
      res.on("close", failed); // A close before end means the response was interrupted.
      res.on("data", (c) => (body += c));
      res.on("end", () => {
        try {
          const v = JSON.parse(body);
          finish(res.complete && res.statusCode === 200 && v.pid === info.pid && (info.instance === undefined || v.instance === info.instance));
        } catch {
          failed();
        }
      });
    });
    // A socket's inactivity timeout restarts with each byte. Bound the whole probe instead.
    const deadline = setTimeout(failed, timeoutMs);
    req.on("error", failed);
    req.end();
  });
}

/** The engine already running for this data folder, or null. */
export async function runningEngine(dataDir) {
  const info = readServerFile(dataDir);
  if (!info || !alive(info.pid)) return null;
  return (await answers(info)) ? info : null;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** How long after each such end, within AGAIN_MS, the engine is started again. After the last it is left to a person. */
export const AGAIN = [5_000, 30_000, 120_000];
export const AGAIN_MS = 60 * 60_000;

/**
 * Starts an engine again that ended by itself. `start` settles once the new one is ready, and `wanted` says just before
 * whether it still has to be. Returns what to call with the exit code of each engine that ended, and `cancel` for when a
 * person starts one. One that ended cleanly (exit code zero) was told to, and stays ended.
 */
export function startsAgain({ start, wanted = () => true, say = (/** @type {string} */ _what) => {}, delays = AGAIN, clock = Date.now }) {
  const ends = [];
  let timer;
  const cancel = () => clearTimeout(timer);
  function ended(code) {
    if (code === 0) return;
    const now = clock();
    const ms = delays[ends.filter((at) => at > now - AGAIN_MS).length];
    ends.push(now);
    cancel();
    if (ms === undefined) return say(`it ended ${delays.length + 1} times within an hour, and isn't started again by itself`);
    say(`starting it again in ${ms / 1000} s`);
    timer = setTimeout(async () => {
      if (!wanted()) return;
      try {
        await start();
      } catch (error) {
        say(`couldn't start it again: ${error.message}`);
        // One that came up is counted when it ends. This one never did.
        ended(1);
      }
    }, ms);
  }
  return { ended, cancel };
}

/**
 * Starts the engine: `node src/main.ts` in `projectDir`, with a channel for
 * "shutdown". Resolves once it's ready: { child, info }. Rejects with the
 * engine's own words if it exits first, or after `timeoutMs`.
 */
export async function startEngine({ projectDir, node, env = process.env, timeoutMs = 30_000, confirmBillingUpgrade = () => false }) {
  const dataDir = dataDirOf(env);
  const child = spawn(node, [join(projectDir, "src", "main.ts")], {
    cwd: projectDir,
    env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  // Always read its output (a full pipe would stall it); keep the last lines for an error.
  const lines = [];
  const keep = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/)) if (line.trim()) lines.push(line.trim());
    lines.splice(0, Math.max(0, lines.length - 20));
  };
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  let exited; // A signal gives a null exit code.
  const exit = new Promise((resolve) =>
    child.on("exit", (code) => {
      exited = code;
      resolve(code);
    }),
  );
  child.on("error", (error) => lines.push(String(error.message)));
  let end = Date.now() + timeoutMs;
  child.once("message", (message) => {
    if (message !== "billing-upgrade") return;
    let accepted = false;
    try {
      accepted = confirmBillingUpgrade() === true;
    } catch (error) {
      lines.push(String(error));
    } finally {
      // Exclude time spent in the native dialog from the engine start deadline.
      end = Date.now() + timeoutMs;
      if (child.connected) child.send(accepted ? "install-subscription-only" : "defer");
    }
  });
  while (exited === undefined) {
    const info = readServerFile(dataDir);
    if (info && info.pid === child.pid) {
      const ready = await answers(info, Math.min(PROBE_MS, Math.max(1, end - Date.now())));
      if (exited !== undefined) break;
      if (ready) return { child, info, exit, output: () => lines.slice() };
    }
    if (Date.now() > end) {
      await stopEngine({ child, dataDir, exit });
      throw new Error(`The engine didn't start within ${Math.round(timeoutMs / 1000)} s.${lines.length ? `\n\n${lines.slice(-5).join("\n")}` : ""}`);
    }
    await Promise.race([wait(100), exit]);
  }
  // It ended before it was ready: say what it said (the port, a missing file).
  const said = lines.filter((l) => !l.startsWith("[engine] started")).slice(-5);
  throw new Error(said.length ? said.join("\n") : `The engine stopped before it was ready (exit code ${exited}).`);
}

/**
 * Stops an engine this app started. Returns "clean" for exit code zero, "failed" for
 * a nonzero or signaled shutdown, "killed" after the deadline, or "gone" if already stopped.
 */
export async function stopEngine({ child, dataDir, exit, deadlineMs = 5000 }) {
  if (child.exitCode !== null || child.signalCode !== null) return "gone";
  try {
    child.send({ type: "shutdown" });
  } catch {
    // its channel is closed: it's ending anyway
  }
  const done = await Promise.race([exit.then(() => true), wait(deadlineMs).then(() => false)]);
  if (done) return child.exitCode === 0 && child.signalCode === null ? "clean" : "failed";
  child.kill();
  await exit; // gone before its file goes
  removeServerFile(dataDir, child.pid);
  return "killed";
}
