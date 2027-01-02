// The engine as a command outside it sees it: which one runs, ending it, and starting the installed version. The rules
// for finding and asking an engine are the app's own (app/engine.mjs).
import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { alive, readServerFile, runningEngine } from "../../app/engine.mjs";
import { type Host, Refused } from "./carry.ts";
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

/** How long one look at the request may take. An engine that is just starting takes a call and answers nothing. */
const LOOK_MS = 10_000;

/** The engine's own no, with its code (OperationError in src/operations.ts). */
class EngineRefusal extends Refused {
  readonly code: string;
  constructor(message: string, code = "") {
    super(message);
    this.code = code;
  }
}

/**
 * Asks through the engine, where the owner decides in the desktop app. Null when they decline, or the request runs out.
 * Throws `Refused` where the approval didn't come through: then nothing has begun.
 */
export async function approveThroughEngine(dataDir: string, plan: Plan, say: (text: string) => void, everyMs = 1000): Promise<Approved | null> {
  const secret = randomBytes(32).toString("hex");
  /** Throws `EngineRefusal` for the engine's own no. Any other error is no answer: it isn't known then what the engine did. */
  const call = async (path: string, body: unknown = {}, signal?: AbortSignal) => {
    // Read each time: an app that was started again has another key, and still has the request.
    const engine = readServerFile(dataDir);
    if (!engine?.hookKey) throw new Error("The engine can't be asked.");
    const res = await fetch(`http://127.0.0.1:${engine.port}/api/v1/operations/requests${path}`, {
      method: "POST",
      // A connection for each call: one that is kept may be closed by the engine in the moment it is used again.
      headers: { "x-hook-key": engine.hookKey, "x-operation-secret": secret, "content-type": "application/json", connection: "close" },
      body: JSON.stringify(body),
      signal,
    });
    const said = (await res.json()) as { id: string; state: string; expiresAt: number; error?: string; code?: string };
    if (res.ok) return said;
    const why = said.error ?? `The engine refused (HTTP ${res.status}).`;
    throw res.status === 409 ? new EngineRefusal(why, said.code) : new Error(why);
  };
  /** Gives up what is left of the request. Null once it is closed, and otherwise why that isn't known. */
  const close = async (id: string): Promise<string | null> => {
    try {
      await call(`/${id}/end`);
      return null;
    } catch (error) {
      // A refusal closes nothing. Only "request-declined" and its like say that it was closed before.
      return error instanceof EngineRefusal && error.code.startsWith("request-") ? null : (error as Error).message;
    }
  };
  /** Once for each time that no answer comes, and not for every look. */
  let silent = false;
  /** The request as it is now, or null where no answer came. A look changes nothing, so it can be made again until the request has run out. */
  const look = async (id: string, until: number) => {
    try {
      const { state } = await call(`/${id}/view`, {}, AbortSignal.timeout(LOOK_MS));
      if (silent) say("The app answers again.");
      silent = false;
      return state;
    } catch (error) {
      if (error instanceof EngineRefusal || Date.now() >= until) throw error;
      if (!silent) say(`The app doesn't answer now (${(error as Error).message}). Request ${id} stays open, and this goes on waiting for it.`);
      silent = true;
      return null;
    }
  };

  const scope = scopeOf(plan);
  const asking = { operation: OPERATION[plan.kind], scope, secretHash: createHash("sha256").update(secret).digest("hex") };
  // Asked once only, as the step is. Where the answer is lost nobody knows the request's number, so only the owner can close it.
  const { id, expiresAt } = await call("", asking).catch((error: Error) => {
    if (error instanceof EngineRefusal) throw error;
    throw new Refused(
      `No answer came from the app (${error.message}). Nothing was begun. A request may be open all the same, and then another one is refused. Decline it under Operations, or let it run out.`,
    );
  });
  say(`Request ${id}. Approve it in the Agent Connector app, under Operations.`);
  try {
    for (;;) {
      const state = await look(id, expiresAt);
      if (state === "approved") break;
      if (state !== null && state !== "pending") return null;
      await wait(everyMs);
    }
    // Recorded before anything happens: the approval is spent, also if this ends in the next moment. Asked once only: where
    // the answer is lost, it may be spent already, and nothing starts.
    await call(`/${id}/step`, { use: scope.uses[0], step: plan.kind });
  } catch (error) {
    // Nobody waits for it any more, and left open it would hold up the next one.
    const open = await close(id);
    if (open) say(`Request ${id} may still be open (${open}), and then another one is refused. Decline or end it under Operations, or let it run out.`);
    throw error instanceof EngineRefusal
      ? error
      : new Refused(`No answer came from the app to request ${id} (${(error as Error).message}). Nothing was begun.`);
  }
  // It was for this one time. Left open it would hold up the next request until it runs out.
  const open = await close(id);
  if (open) say(`Request ${id} is used, but it couldn't be closed: ${open} Another one may be refused until it runs out or you end it under Operations.`);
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
