import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, realpathSync, statSync, existsSync } from "node:fs";
import { basename, dirname, join, isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { readJsonFile, writeJsonFile } from "../json-file.ts";
import { config } from "../config.ts";
import { canonicalPath, within } from "../messaging/projects.ts";
import { startJsonProcess, type JsonProcess } from "../quotas.ts";
import { CODEX_CLIENT, codexExecutable, codexAvailable } from "./codex-hook-review.ts";
import { interactiveClaude } from "./native-locations.ts";
import { pinInstallation } from "../windows-installation.ts";
import { channelConfigured, pluginInstalledAsync } from "../plugin-install.ts";
import { claudeSessionsVerified } from "../live.ts";
import type { ClaudeChannel } from "../claude-channel.ts";
import { LaunchRefusal, type NativeStart } from "../native-start.ts";
import { codexPermissions, permissionKey, permissionRows, savedAsReported } from "./codex-permissions.ts";
import { claudeModelArguments, claudeModelOptions, claudeModels, codexModels } from "./native-models.ts";

// Pass Windows profile paths, never the engine's provider overrides or Connector environment.
export function nativeEnvironment(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (
      value &&
      /^(SystemRoot|WINDIR|SystemDrive|COMSPEC|PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|TEMP|TMP|ProgramData|ProgramFiles|ProgramFiles\(x86\)|USERNAME|USERDOMAIN|LANG)$/i.test(
        key,
      )
    )
      env[key] = value;
  }
  return env;
}

const executable = (file: string | null) => (file && isAbsolute(file) && /\.exe$/i.test(file) ? file : null);
const codexBin = () => !process.env.AGENT_CONNECTOR_NO_CODEX_TRUST && executable(codexExecutable());
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const uncertain = "Could not confirm the new Codex session. Check recent sessions before creating another.";

/** The settings a thread started now would keep, from threads Codex never saves. No name, turn or settings change. */
export async function reviewCodexThread(server: JsonProcess, root: string, model: string, recheck: () => void) {
  const failed = "Codex didn't report the settings this session would keep. Default doesn't need them.";
  let id = 0;
  const request = async (method: string, params: unknown) => {
    server.send({ method, id: ++id, params });
    const answer = await server.next((m) => m?.id === id, Date.now() + 20000);
    if (!answer?.result || answer.error) throw Error(failed);
    return answer.result;
  };
  try {
    await request("initialize", { clientInfo: CODEX_CLIENT });
    server.send({ method: "initialized" });
    // Each start opens the project in Codex, so each needs permission of its own.
    const start = async (params: { model?: string }) => {
      recheck();
      const started = await request("thread/start", { cwd: root, ephemeral: true, ...params });
      if (started.thread?.ephemeral !== true || canonicalPath(started.thread.cwd) !== root || (params.model && started.model !== params.model))
        throw Error(failed);
      const permissions = codexPermissions(started);
      if (!permissions) throw Error("Codex reported approval or sandbox settings that can't be shown in full here. Choose Default, or set the model in Codex.");
      return permissions;
    };
    const usual = await start({});
    const chosen = await start({ model });
    if (permissionKey(usual) !== permissionKey(chosen))
      throw Error("Codex gives this model different approval or sandbox settings. Choose Default or another model.");
    return { rows: permissionRows(chosen), key: permissionKey(chosen) };
  } finally {
    server.close();
  }
}

// Starting alone is lazy. Naming the empty thread asks Codex to save it. Never
// start a turn or enqueue a placeholder. Leave all native approval settings intact.
export async function createCodexThread(server: JsonProcess, home: string, root: string, name: string, recheck: () => void, model?: string, retained?: string) {
  let refusal: unknown;
  function allowed() {
    try {
      recheck();
    } catch (error) {
      refusal = error;
      throw error;
    }
  }
  let id = 0;
  const request = async (method: string, params: unknown) => {
    server.send({ method, id: ++id, params });
    const answer = await server.next((m) => m?.id === id, Date.now() + 20000);
    if (!answer?.result || answer.error) throw Error(uncertain);
    return answer.result;
  };
  try {
    await request("initialize", {
      clientInfo: CODEX_CLIENT,
      // thread/settings/update is one of Codex's experimental methods.
      ...(model && { capabilities: { experimentalApi: true } }),
    });
    server.send({ method: "initialized" });
    allowed();
    const started = await request("thread/start", { cwd: root, ...(model && { model }) });
    const { thread } = started;
    // Nothing is saved until the thread is named, so this refusal leaves no thread behind.
    const kept = model ? codexPermissions(started) : undefined;
    if (model && (!kept || permissionKey(kept) !== retained)) {
      refusal = new LaunchRefusal("Codex's approval or sandbox settings changed since you checked them. Nothing was created. Check them again.");
      throw refusal;
    }
    if (
      (model && started.model !== model) ||
      typeof thread?.id !== "string" ||
      !uuid.test(thread.id) ||
      thread.ephemeral !== false ||
      canonicalPath(thread.cwd) !== root ||
      thread.turns?.length !== 0
    )
      throw Error(uncertain);
    const threadId = thread.id;
    allowed();
    await request("thread/name/set", { threadId, name });
    // Codex doesn't save the model a blank thread started with: reopened, it would use the default. Settings
    // changed once the thread is saved are written to it, and any later Codex process resumes with them.
    if (model) {
      // Not allowed(): the thread exists by now, so a refusal here is no longer one that is safe to retry.
      recheck();
      await request("thread/settings/update", { threadId, model });
    }
    const { thread: saved } = await request("thread/read", { threadId });
    if (saved?.id !== threadId || saved.name !== name || saved.turns?.length !== 0 || saved.path !== thread.path || canonicalPath(saved.cwd) !== root)
      throw Error(uncertain);
    const path = realpathSync.native(saved.path);
    if (
      !within(path, realpathSync.native(join(home, "sessions"))) ||
      !basename(path).startsWith("rollout-") ||
      !basename(path).endsWith(threadId + ".jsonl") ||
      statSync(path).size > 1024 * 1024
    )
      throw Error(uncertain);
    if (blankThread(path, threadId)?.cwd !== root) throw Error(uncertain);
    for (const until = Date.now() + 5000; model; ) {
      const saved = blankThread(path, threadId)?.settings;
      if (saved) {
        if (saved.model !== model || !kept || !savedAsReported(saved, kept, root)) throw Error(uncertain);
        break;
      }
      if (Date.now() >= until) throw Error(uncertain);
      await new Promise((done) => setTimeout(done, 50));
    }
    return threadId;
  } catch {
    if (refusal) throw refusal;
    throw Error(uncertain);
  } finally {
    server.close();
  }
}
// Used for display only. A fresh timestamp on a blank named rollout is not execution.
function blankThread(path: string, id: string) {
  const [header, ...extra] = readFileSync(path, "utf8").trim().split("\n");
  const record = JSON.parse(header);
  if (record.type !== "session_meta" || record.payload?.id !== id || record.payload.originator !== CODEX_CLIENT.name) return null;
  let settings: any;
  for (const line of extra) {
    const event = JSON.parse(line);
    if (event.type !== "event_msg") return null;
    if (event.payload?.type === "thread_settings_applied") settings = event.payload.thread_settings ?? {};
    else if (event.payload?.type !== "thread_name_updated") return null;
  }
  return { cwd: canonicalPath(record.payload.cwd), settings };
}
const blankFiles = new Map<string, { stamp: string; empty: boolean }>();
export function blankCodexRollout(path: string, id: string) {
  try {
    const stat = statSync(path);
    if (stat.size > 1024 * 1024) return false;
    const stamp = id + ":" + stat.size + ":" + stat.mtimeMs;
    const last = blankFiles.get(path);
    if (last?.stamp === stamp) return last.empty;
    const empty = !!blankThread(path, id)?.cwd;
    if (blankFiles.size >= 512) blankFiles.delete(blankFiles.keys().next().value!);
    blankFiles.set(path, { stamp, empty });
    return empty;
  } catch {
    return false;
  }
}
export const codexStart: NativeStart = {
  blankWorker: true,
  note: "Creates an empty native thread. Codex can load project configuration and integrations. Sending a message later may wake Codex Desktop.",
  unavailable: () => (!process.env.AGENT_CONNECTOR_NO_CODEX_TRUST && codexAvailable() ? undefined : "The native Codex executable is unavailable."),
  // Codex saves the whole settings snapshot with the model (docs/model-selection.md).
  modelNote:
    "This thread keeps Codex's current approval and sandbox settings from now on. If you tighten them in Codex's configuration later, even before the first message, it keeps the old ones. A Default thread follows the configuration until its first message.",
  review(root, model, recheck) {
    return reviewCodexThread(codexServer(pinInstallation(() => codexBin() || null).exe), root, model, recheck);
  },
  async models() {
    const pinned = pinInstallation(() => codexBin() || null);
    return { models: await codexModels(codexServer(pinned.exe)), current: pinned.current, installation: installationName(pinned) };
  },
  open(root, name, recheck, model, retained) {
    const { exe: bin, current } = pinInstallation(() => codexBin() || null);
    recheck();
    if (!current()) throw new LaunchRefusal("Codex installation changed.");
    return createCodexThread(codexServer(bin), config.codexHome, root, name, recheck, model, retained);
  },
};
function codexServer(bin: string) {
  const env = { ...nativeEnvironment(), CODEX_HOME: config.codexHome };
  const unset = Object.keys(process.env).filter((k) => !Object.hasOwn(env, k));
  return startJsonProcess([bin], ["app-server"], { env, unset });
}

// A detached conhost with ignored standard handles can exit successfully
// without starting its child. Windows starts an independent interactive
// console. Pass only data through the environment, never interpolate a command.
// Use no cmdlet: finding one can make PowerShell read every installed module, which outlasts the time limit
// on a computer with many. Turning autoloading off makes one added by mistake fail everywhere.
const shell = () => join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const terminalScript = `
$ErrorActionPreference='Stop'
$PSModuleAutoLoadingPreference='None'
$cwd=$env:AC_NATIVE_ROOT
$exe=$env:AC_NATIVE_EXE
$arguments=$env:AC_NATIVE_ARGUMENTS
foreach ($key in 'AC_NATIVE_ROOT','AC_NATIVE_EXE','AC_NATIVE_ARGUMENTS') {
  [Environment]::SetEnvironmentVariable($key,$null,'Process')
}
[Console]::WriteLine('ready')
if ([Console]::ReadLine() -ne 'start') {exit 1}
$start=[System.Diagnostics.ProcessStartInfo]::new()
$start.FileName=$exe
$start.Arguments=$arguments
$start.WorkingDirectory=$cwd
$start.UseShellExecute=$true
$p=[System.Diagnostics.Process]::Start($start)
if ($p.HasExited) {exit 1}
[Console]::WriteLine('started')
$p.WaitForExit()
`;
/** The command line as Windows takes it. Neither value can hold a quote or end in a backslash (src/native-start.ts). */
export const claudeCommandLine = (id: string, name: string, model?: string) => `--session-id ${id} --name "${name}"` + (model ? ` --model "${model}"` : "");
export function startInteractive(root: string, bin: string, env: Record<string, string>, id: string, name: string, recheck: () => void, model?: string) {
  return new Promise<ReturnType<typeof spawn>>((resolve, reject) => {
    const child = spawn(shell(), ["-NoProfile", "-NonInteractive", "-Command", terminalScript], {
      // Avoid opening the project before the last admission check or
      // holding it open while a refused helper exits.
      cwd: dirname(shell()),
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      env: { ...env, AC_NATIVE_ROOT: root, AC_NATIVE_EXE: bin, AC_NATIVE_ARGUMENTS: claudeCommandLine(id, name, model) },
    });
    let released = false;
    let finished = false;
    const timer = setTimeout(() => fail(), 15000);
    function fail(reason?: unknown) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (!released && child.pid && child.exitCode === null && child.signalCode === null) child.kill();
      child.stdin.destroy();
      child.stdout.destroy();
      child.unref();
      reject(
        reason ?? (released ? Error("Could not confirm the Claude Code terminal.") : new LaunchRefusal("Could not start an interactive Windows console.")),
      );
    }
    child.once("error", () => fail());
    child.once("exit", () => fail());
    child.stdin.on("error", () => fail());
    child.stdout.on("error", () => fail());
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => {
      if (finished) return;
      if (line === "ready" && !released) {
        try {
          recheck();
        } catch (error) {
          fail(error);
          return;
        }
        released = true;
        child.stdin.end("start\r\n");
      } else if (line === "started" && released) {
        finished = true;
        clearTimeout(timer);
        lines.close();
        child.stdout.destroy();
        child.unref();
        resolve(child);
      }
    });
  });
}

// Explicitly setting even the default directory can select a different Claude
// onboarding state. Keep the same profile for both plugin discovery and launch.
export function claudeEnvironment(source: NodeJS.ProcessEnv = process.env) {
  const env = nativeEnvironment(source);
  if (source.CLAUDE_CONFIG_DIR) env.CLAUDE_CONFIG_DIR = source.CLAUDE_CONFIG_DIR;
  return env;
}

const claudeBin = interactiveClaude;
async function interactiveTerminal(root: string, id: string, name: string, recheck: () => void, model?: string) {
  let pinned: ReturnType<typeof pinInstallation>;
  try {
    pinned = pinInstallation(claudeBin);
  } catch {
    // No terminal has started. Later errors may still mean a lost acknowledgement.
    throw new LaunchRefusal("Could not verify the Claude Code installation.");
  }
  const { exe: bin, current } = pinned;
  const env = claudeEnvironment();
  if (!(await pluginInstalledAsync({ bin, env }))) throw new LaunchRefusal("Could not verify the Claude Code plugin. Check Settings → Integrations.");
  const check = () => {
    recheck();
    if (!current()) throw new LaunchRefusal("Claude installation changed.");
  };
  return startInteractive(root, bin, env, id, name, check, model);
}
// A private, bounded display hint for an empty terminal. Never replay a launch
// or authorize a reply from it. Only an id, a root digest and a time survive.
const pendingLifetime = 24 * 60 * 60 * 1000;
const pendingLimit = 64;
const digest = (root: string) => createHash("sha256").update(root).digest("hex");
type Pending = { sessionId: string; root: string; at: number; title?: string; cwd?: string; check?: symbol };

/**
 * Whether Claude Code has written a transcript for this conversation: it keeps one file per conversation, named by its
 * id, in a folder per project, and writes it with the first prompt. Throws where its folder can't be listed.
 */
export function claudeTranscriptWritten(id: string, home: string = config.claudeHome): boolean {
  const projects = join(home, "projects");
  // Only "there is no such thing" is an answer of no. A folder or a file that couldn't be looked at (no permission, a
  // lock, a failing disk) is not known to be absent, and throws: `existsSync` would have said false for both.
  const missing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException)?.code ?? "");
  let folders: string[];
  try {
    folders = readdirSync(projects);
  } catch (error) {
    if (missing(error)) return false;
    throw error;
  }
  // Every entry is looked into, whatever it is: a project's folder can be a link or a junction to another place, and
  // a transcript written through one is as much a first prompt. A plain file has nothing under it, which reads as no.
  return folders.some((name) => {
    try {
      statSync(join(projects, name, `${id}.jsonl`));
      return true;
    } catch (error) {
      if (missing(error)) return false;
      throw error;
    }
  });
}

/**
 * The name a pinned installation goes by after a restart (NativeModels.installation): its path, the identity of its
 * file and the identity of the folder it is in, the three things the pin holds it to while the engine runs
 * (pinInstallation). Another file at that path, a file that was written again, another path, a file of that name in
 * another folder and another folder at that path each read as another installation. It is no digest and no version,
 * and nothing is qualified by it: it only says whether what the owner reviewed is still what is there.
 */
export const installationName = ({ exe, file, directory }: Pick<ReturnType<typeof pinInstallation>, "exe" | "file" | "directory">) =>
  createHash("sha256")
    .update(JSON.stringify([exe, file, directory]))
    .digest("hex");

/**
 * Whether the model Claude Code's records name is the one a worker was started with. Its picker names a choice by a
 * family's alias or by a full id, sometimes with a setting in brackets after it, and a transcript names the full id
 * that ran, which can carry more after it. So: the same id, the chosen id with more after a dash, or the alias as one
 * part of the id that ran. Anything else is not the same, also an alias that names no family (the comparison can't be
 * made, and that is never read as a match). Not qualified against a real client.
 */
export function claudeSameModel(chosen: string, reported: string): boolean {
  const plain = (id: string) =>
    id
      .trim()
      .toLowerCase()
      .replace(/\[[^\]]*\]$/, "");
  const want = plain(chosen);
  const ran = plain(reported);
  if (!want || !ran) return false;
  return ran === want || ran.startsWith(want + "-") || ran.split("-").includes(want);
}

export function claudeStart(
  channel: Pick<ClaudeChannel, "canReach">,
  launch: (
    root: string,
    id: string,
    name: string,
    recheck: () => void,
    model?: string,
  ) => Promise<Pick<import("node:events").EventEmitter, "once">> = interactiveTerminal,
  verified: () => Promise<ReadonlyMap<string, { cwd?: string; name?: string }>> = async () => (await claudeSessionsVerified()).live,
  /** What is read from the installed client itself. A test gives its own, and no client is touched. */
  installed: Pick<NativeStart, "unavailable"> & { models: NonNullable<NativeStart["models"]> } = {
    unavailable: () =>
      !claudeBin() || !existsSync(shell())
        ? "Interactive Claude Code is unavailable."
        : !channelConfigured()
          ? "Set up the Agent Connector plugin in Claude Code first."
          : undefined,
    async models() {
      const pinned = pinInstallation(claudeBin);
      return {
        models: await claudeModels(startJsonProcess([pinned.exe], claudeModelArguments, claudeModelOptions(claudeEnvironment()))),
        current: pinned.current,
        installation: installationName(pinned),
      };
    },
  },
  /** Whether the client has written a transcript for this conversation, read from its own folder now. */
  written: (id: string) => boolean = claudeTranscriptWritten,
): NativeStart {
  const launched = new Map<string, Pending>();
  let file: string | undefined;

  function persist() {
    if (file)
      writeJsonFile(
        file,
        Array.from(launched.values(), ({ sessionId, root, at }) => ({ sessionId, root, at })),
      );
  }
  function forget(id: string) {
    if (!launched.delete(id)) return;
    try {
      persist();
    } catch {
      // Cleanup must not break session reads. On restart stale hints still
      // require a verified live terminal and yield to indexed transcripts.
    }
  }
  const fresh = (at: number) => at <= Date.now() && at > Date.now() - pendingLifetime;
  async function reconnect(only?: string) {
    // List, detail and readiness reads can overlap. Invalidate only checks
    // for the affected ids, even when the newer read sees no channel.
    const check = Symbol();
    const candidates = [...launched.values()].filter((s) => {
      if (!fresh(s.at)) {
        forget(s.sessionId);
        return false;
      }
      if (only && s.sessionId !== only) return false;
      s.check = check;
      if (channel.canReach(s.sessionId)) return true;
      s.cwd = undefined;
      return false;
    });
    if (!candidates.length) return false;
    const live = await verified().catch(() => undefined);
    // Preserve the last display on a probe failure, without confirming readiness.
    if (!live) return false;
    let confirmed = false;
    for (const s of candidates) {
      if (s.check !== check || launched.get(s.sessionId) !== s) continue;
      const current = live.get(s.sessionId);
      const cwd = canonicalPath(current?.cwd);
      if (!cwd || digest(cwd) !== s.root || !channel.canReach(s.sessionId) || !fresh(s.at)) {
        s.cwd = undefined;
        continue;
      }
      s.cwd = cwd;
      s.title ??= current?.name || "Claude Code";
      confirmed = true;
    }
    return confirmed;
  }
  return {
    // What the contract asks, and where each part is met. A new conversation: every launch names a session id made
    // here for it, which no conversation has. Its folder: the terminal is started in the reviewed project, and the
    // session counts for nothing until the client's own table of live sessions shows that id in that folder and its
    // plugin has checked in (`ready`, and the worker's own readiness check). Its model: only one the pinned
    // installation offered, on the command line. No turn: the terminal is given no prompt. A native prompt the
    // client shows first waits for the owner in that terminal, and the session isn't ready until it is answered.
    // Before a task is offered to it, `untouched` is asked: a terminal somebody typed into first is never a worker.
    // Not verified here: the model the client really runs, which its records show only after a first turn. So the
    // contract this adapter offers is the narrower one, and it says so: a worker of it is created only where the
    // owner accepted exactly that for the delegation (NativeStart.modelUnverified).
    blankWorker: true,
    modelUnverified: true,
    // What its records name after a first turn is compared here, where the client's names are known.
    sameModel: claudeSameModel,
    note: "Opens an interactive Claude Code terminal. Leave it open and complete any native prompts there. Terminal activity is outside Connector budget control.",
    modelNote: "Claude Code is started with this model. Agent Connector can't confirm the model it really uses until the session's first turn is on record.",
    unavailable: installed.unavailable,
    restore(dir) {
      file = join(dir, "claude-pending-starts.json");
      const saved = readJsonFile(file);
      if (saved.state !== "ok" || !Array.isArray(saved.value)) return;
      for (const s of saved.value.slice(-pendingLimit)) {
        if (typeof s?.sessionId !== "string" || !uuid.test(s.sessionId) || typeof s.root !== "string" || !/^[a-f0-9]{64}$/.test(s.root)) continue;
        if (Number.isSafeInteger(s.at) && fresh(s.at)) launched.set(s.sessionId, { sessionId: s.sessionId, root: s.root, at: s.at });
      }
    },
    async reconnect(id) {
      await reconnect(id);
    },
    models: installed.models,
    async open(root, name, recheck, model) {
      const hash = digest(root);
      for (const s of launched.values()) {
        if (!fresh(s.at)) forget(s.sessionId);
        else if (s.root === hash && !s.cwd && Date.now() - s.at < 90000) throw new LaunchRefusal("Claude Code is already starting here. Check the terminal.");
      }
      if (launched.size >= pendingLimit) throw new LaunchRefusal("Too many Claude Code sessions are awaiting their first transcript.");
      const id = randomUUID();
      launched.set(id, { sessionId: id, root: hash, title: name, at: Date.now() });
      try {
        persist();
      } catch {
        launched.delete(id);
        throw new LaunchRefusal("Could not save the session launch record. Check the local data folder.");
      }
      try {
        const child = await launch(root, id, name, recheck, model);
        child.once("exit", () => forget(id));
      } catch (error) {
        // Only a definite refusal permits another attempt. A lost startup
        // acknowledgement can still be followed by a real plugin check-in.
        if (error instanceof LaunchRefusal) forget(id);
        throw error;
      }
      return id;
    },
    async ready(id, root) {
      if (!uuid.test(id)) return false;
      const started = launched.get(id);
      if (!started) {
        // Indexing can finish before the dialog's lookup. Only the real ledger
        // can supply the row in that case. Never synthesize an untracked id.
        const live = await verified().catch(() => undefined);
        return canonicalPath(live?.get(id)?.cwd) === root && channel.canReach(id);
      }
      if (started.root !== digest(root)) return false;
      return (await reconnect(id)) && launched.get(id)?.cwd === root && channel.canReach(id);
    },
    beforeLog() {
      return [...launched.values()].flatMap(({ sessionId, cwd, title, at }) =>
        cwd && title && fresh(at) && channel.canReach(sessionId) ? [{ sessionId, cwd, title, at }] : [],
      );
    },
    indexed: forget,
    // Still the conversation `open` made, in that folder, with nothing said in it. Two things say so, and both are
    // read now, with nothing awaited: this adapter's own record of the launch, with the folder the client's table
    // showed for it, and the client's folder of transcripts, which has none for this id until a first prompt is
    // given. The second doesn't wait for anything to index that transcript. A terminal somebody used first, one
    // opened elsewhere, any id this adapter didn't make, and a folder that can't be read are all not this.
    untouched(id, root) {
      const started = launched.get(id);
      if (!started || !fresh(started.at) || started.root !== digest(root) || started.cwd !== root) return false;
      try {
        return !written(id);
      } catch {
        return false;
      }
    },
  };
}
