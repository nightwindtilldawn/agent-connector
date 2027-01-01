// The engine as a command outside it sees it: which one runs, ending it, and starting the installed version. The rules
// for finding and asking an engine are the app's own (app/engine.mjs).
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { alive, readServerFile, runningEngine } from "../../app/engine.mjs";
import type { Host } from "./carry.ts";
import { held } from "./gate.ts";
import type { Authorization, Plan } from "./history.ts";
import type { PlanBody } from "./plan.ts";

const STOP_MS = 30_000;
/** start.cmd builds the page first. */
const START_MS = 180_000;
/**
 * What a session's own program has in its surroundings. The application gets none of it. With
 * NoDefaultCurrentDirectoryInExePath, which Claude Code sets, cmd finds no program in the folder it runs in.
 */
const SESSION =
  /^(CLAUDE|CLAUDECODE|AI_AGENT|GIT_|WT_|NO_COLOR|FORCE_COLOR|MSYS|MINGW|npm_|NODE_OPTIONS|ELECTRON_|ANTHROPIC_|OPENAI_|CODEX_|SHLVL$|TERM|OLDPWD$|PWD$|NoDefaultCurrentDirectoryInExePath$)/i;
export const clean = (env = process.env) => Object.fromEntries(Object.entries(env).filter(([k]) => !SESSION.test(k)));

interface Process {
  pid: number;
  command: string | null;
}
/** A process and its parent, by their command lines. */
function processOf(pid: number): Promise<{ own: Process | null; parent: Process | null }> {
  const unknown = { own: null, parent: null };
  if (process.platform !== "win32") return Promise.resolve(unknown);
  const ask = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; $q = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.ParentProcessId)"; $r = @{ own = $null; parent = $null }; if ($p) { $r.own = @{ pid = $p.ProcessId; command = $p.CommandLine } }; if ($q -and $q.CreationDate -le $p.CreationDate) { $r.parent = @{ pid = $q.ProcessId; command = $q.CommandLine } }; $r | ConvertTo-Json -Compress`;
  return new Promise((done) =>
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ask], { timeout: 20_000, windowsHide: true }, (error, out) => {
      try {
        done(error || !out.trim() ? unknown : (JSON.parse(out) as { own: Process | null; parent: Process | null }));
      } catch {
        done(unknown);
      }
    }),
  );
}
/** The installation an engine was started from, by its command line. Null: that names no whole path. */
export function installationIn(command: string | null): string | null {
  const [, quoted, bare] = /"([^"]+[\\/]src[\\/]main\.ts)"|(?:^|\s)(\S+[\\/]src[\\/]main\.ts)(?=\s|$)/i.exec(command ?? "") ?? [];
  const file = quoted ?? bare;
  return file && isAbsolute(file) ? resolve(file, "../..") : null;
}
const isApp = (command: string | null) => /electron/i.test(command ?? "") && /app[\\/]main\.mjs/i.test(command ?? "");

/**
 * Waits until an engine answers for the data folder. `ended` says why the one that was started is gone, or null while it
 * isn't. Where another has the folder already, such as one that a command started before it was killed, the new one ends
 * at once, and it is the other that is waited for.
 */
export async function answered(dataDir: string, ended: () => string | null, forMs = START_MS, everyMs = 100): Promise<void> {
  for (const end = Date.now() + forMs; Date.now() < end; await wait(everyMs)) {
    if (await runningEngine(dataDir)) return;
    const why = ended();
    if (why && !held(dataDir)) throw new Error(why);
  }
  throw new Error(`The version didn't answer within ${forMs / 1000} s.`);
}

export class LocalHost implements Host {
  readonly folder: string;
  private readonly dataDir: string;
  constructor(dataDir: string, folder: string) {
    this.dataDir = dataDir;
    this.folder = folder;
  }
  async running(): Promise<{ pid: number } | null> {
    return runningEngine(this.dataDir);
  }
  async folderOf(pid: number): Promise<string | null> {
    return installationIn((await processOf(pid)).own?.command ?? null);
  }
  /** How the engine that runs was started: by the desktop app, or by itself. */
  async kind(): Promise<PlanBody["start"]> {
    const engine = await this.running();
    return engine && !isApp((await processOf(engine.pid)).parent?.command ?? null) ? "engine" : "app";
  }
  async stop(): Promise<void> {
    const named = readServerFile(this.dataDir);
    if (!named || !alive(named.pid)) return;
    // Only an engine that answers as this data folder's own is ended. A process id alone may be another program's by now.
    if (!(await this.running())) throw new Error(`Process ${named.pid} is named as the engine and doesn't answer. End it by hand first.`);
    const app = (await processOf(named.pid)).parent;
    // The app would start its engine again, so it goes first. The engine ends with it.
    process.kill(app && isApp(app.command) ? app.pid : named.pid);
    for (const end = Date.now() + STOP_MS; alive(named.pid); await wait(50)) if (Date.now() > end) throw new Error("Agent Connector didn't stop.");
  }
  async start(how: PlanBody["start"]): Promise<void> {
    const [command, args] =
      how === "app"
        ? [join(process.env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"), ["/c", ".\\start.cmd"]]
        : [process.execPath, [join(this.folder, "src", "main.ts")]];
    const child = spawn(command, args, { cwd: this.folder, env: clean(), detached: true, stdio: "ignore", windowsHide: true });
    let ended: number | null | undefined;
    child.on("exit", (code) => (ended = code));
    child.on("error", () => (ended = -1));
    child.unref();
    const gone = "The version ended before it answered. Its log is engine.log in the data folder.";
    await answered(this.dataDir, () => (ended !== undefined && (how === "engine" || ended !== 0) ? gone : null));
  }
}

type Approved = Extract<Authorization, { kind: "approved" }>;
export const OPERATION = { deployment: "deployment", restoration: "restoration" } as const;
/** What a plan's approval is asked for: the same words the engine's list of operations has (src/operation-registry.ts). */
export const scopeOf = (plan: Plan) => {
  const { to } = plan.body as PlanBody;
  return { uses: [`${plan.kind}.${plan.id}`], binds: { revision: to.commit, tree: to.tree, plan: plan.digest } };
};

/** Asks through the engine, where the owner decides in the desktop app. Null when they decline, or the request runs out. */
export async function approveThroughEngine(dataDir: string, plan: Plan, say: (text: string) => void, everyMs = 1000): Promise<Approved | null> {
  const engine = readServerFile(dataDir);
  if (!engine?.hookKey) throw new Error("The engine can't be asked.");
  const secret = randomBytes(32).toString("hex");
  const call = async (path: string, body: unknown = {}) => {
    const res = await fetch(`http://127.0.0.1:${engine.port}/api/v1/operations/requests${path}`, {
      method: "POST",
      headers: { "x-hook-key": engine.hookKey!, "x-operation-secret": secret, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const said = (await res.json().catch(() => ({}))) as { id: string; state: string; error?: string };
    if (!res.ok) throw new Error(said.error ?? `The engine refused (HTTP ${res.status}).`);
    return said;
  };
  const scope = scopeOf(plan);
  const { id } = await call("", { operation: OPERATION[plan.kind], scope, secretHash: createHash("sha256").update(secret).digest("hex") });
  say(`Request ${id}. Approve it in the Agent Connector app, under Operations.`);
  for (;;) {
    const { state } = await call(`/${id}/view`);
    if (state === "approved") break;
    if (state !== "pending") return null;
    await wait(everyMs);
  }
  // Recorded before anything happens: the approval is spent, also if this ends in the next moment.
  await call(`/${id}/step`, { use: scope.uses[0], step: plan.kind });
  // It was for this one time. Left open it would hold up the next request until it runs out.
  await call(`/${id}/end`).catch((error: Error) =>
    say(`Request ${id} is used, but it couldn't be closed: ${error.message} Another one may be refused until it runs out or you end it under Operations.`),
  );
  return { kind: "approved", request: id, digest: plan.digest, at: Date.now() };
}

/** Where no engine runs to ask through, the question is a dialog on the owner's screen. An answer needs a click. */
export async function approveInDialog(plan: Plan, text: string, forMs = 30 * 60_000): Promise<Approved | null> {
  return (await askInDialog(text, forMs)) ? { kind: "approved", request: `dialog-${plan.id}`, digest: plan.digest, at: Date.now() } : null;
}
export async function askInDialog(text: string, forMs = 30 * 60_000): Promise<boolean> {
  if (process.platform !== "win32") return false;
  const code =
    "Add-Type -AssemblyName System.Windows.Forms; [string][System.Windows.Forms.MessageBox]::Show($env:AC_QUESTION, 'Agent Connector', 'OKCancel', 'Warning', 'Button2')";
  const answer = await new Promise<string>((done) =>
    execFile("powershell.exe", ["-NoProfile", "-STA", "-Command", code], { env: { ...process.env, AC_QUESTION: text }, timeout: forMs }, (_, out) =>
      done(String(out).trim()),
    ),
  );
  return answer === "OK";
}
