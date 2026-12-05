import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { readServerFile } from "../../app/engine.mjs";
import { lookUpStartTimesAsync } from "../live.ts";
import { canonicalPath } from "../messaging/projects.ts";
import type { ClaudeMemoryAdmission } from "./claude-admission.ts";
import { bindLaunchedClaudeRelay, type RelayLaunchReference } from "./claude-peer.ts";
import {
  claudeReadArgs,
  isolatedClaudeEnvironment,
  matchesClaudeReadInit,
  pinnedClaudeExecutable,
  readRelay,
  readRelayArgs,
  readRelayConfig,
  restrictedReadSettings,
} from "./claude-read-launch.ts";
import type { ClaudeReadTask } from "./claude-read-pilot.ts";

export const CLAUDE_READ_BOOTSTRAP = "Reply with exactly READY. Do not use any tools.";
const refused = () => Error("Claude task launch unavailable.");

// Two user turns in one owned process. Only the fixed bootstrap can be sent before
// the first complete matching init and its successful neutral result.
export class ClaudeTaskTurns {
  private readonly session: string;
  private readonly cwd: string;
  private initialized = false;
  private phase: "bootstrap" | "await-owner-init" | "owner" | "done" | "closed" = "bootstrap";

  constructor(session: string, cwd: string) {
    this.session = session;
    this.cwd = cwd;
  }

  close() {
    this.phase = "closed";
  }
  get admitted() {
    return this.phase === "owner";
  }

  receive(event: Record<string, unknown>): "send-owner" | "register" | "complete" | undefined {
    if (this.phase === "closed" || this.phase === "done") throw refused();
    const fail = (): never => {
      this.close();
      throw refused();
    };
    if (event.session_id !== this.session || event.parent_tool_use_id != null) return fail();
    if (event.type === "system") {
      if (!this.initialized && event.subtype === "ui_invalidate") return;
      if (
        (this.initialized && this.phase !== "await-owner-init") ||
        !matchesClaudeReadInit(event, this.session) ||
        event.apiKeySource !== "ANTHROPIC_API_KEY" ||
        event.served_by_anthropic !== false ||
        canonicalPath(event.cwd) !== this.cwd ||
        canonicalPath(event.original_cwd) !== this.cwd
      )
        return fail();
      if (this.phase === "await-owner-init") {
        this.phase = "owner";
        return "register";
      }
      this.initialized = true;
      return;
    }
    if (!this.initialized || this.phase === "await-owner-init") return fail();
    if (event.type === "assistant" || event.type === "user") {
      if (this.phase === "bootstrap") {
        const message = event.message;
        if (
          typeof message !== "object" ||
          message === null ||
          !("content" in message) ||
          !Array.isArray(message.content) ||
          message.content.some((block) => block?.type !== "text" && block?.type !== "thinking")
        )
          return fail();
      }
      return;
    }
    if (event.type !== "result") return fail();
    if (event.is_error !== false || event.subtype !== "success" || typeof event.result !== "string" || event.result.length > 32768) return fail();
    if (this.phase === "bootstrap") {
      if (event.result.trim() !== "READY") return fail();
      this.phase = "await-owner-init";
      return "send-owner";
    }
    this.phase = "done";
    return "complete";
  }
}

interface LoopbackHost {
  root: string;
  dataDir: string;
  modelUrl: string;
  modelToken: string;
  profile: string;
  admission: ClaudeMemoryAdmission;
}

/** Host dependency for ClaudeReadPilot. The only supported deployment here is a disposable
 * loopback provider and in-process synthetic engine. The normal engine does not instantiate it. */
export function createLoopbackClaudeTaskLauncher(host: LoopbackHost): (task: ClaudeReadTask) => Promise<string> {
  // Copy the trusted deployment intent. No address, path, argv or grant comes from tool arguments.
  const { root, dataDir, modelUrl, modelToken, profile, admission } = host;
  if (
    !/^[a-f0-9]{64}$/.test(profile) ||
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(modelUrl) ||
    new URL(modelUrl).origin !== modelUrl ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(modelToken)
  )
    throw refused();

  return async (task) => {
    const temp = await realpath(tmpdir());
    if (
      task.signal.aborted ||
      Date.now() >= task.expiresAt ||
      task.profile !== profile ||
      (await realpath(root)) !== root ||
      dirname(root) !== temp ||
      !basename(root).startsWith("ac-pilot-native-") ||
      (await realpath(dataDir)) !== dataDir ||
      dirname(dataDir) !== root ||
      canonicalPath(dirname(await realpath(task.workspace))) !== canonicalPath(root) ||
      canonicalPath(task.workspace) === canonicalPath(dataDir) ||
      readServerFile(dataDir)?.pid !== process.pid
    )
      throw refused();
    const exe = await pinnedClaudeExecutable();
    const dir = await mkdtemp(join(root, "task-"));
    const workspace = join(dir, "workspace");
    let child: ReturnType<typeof spawn> | undefined;
    let stopped: Promise<number | null> | undefined;
    let reference: RelayLaunchReference | undefined;
    let deadline: NodeJS.Timeout | undefined, forceStop: NodeJS.Timeout | undefined;
    let invalid = false;
    const sessionId = randomUUID();
    const launchedAt = Date.now();
    let turns: ClaudeTaskTurns | undefined;
    const live = () => !!child && child.exitCode === null && child.signalCode === null && !child.killed;
    const force = () => {
      if (live()) child?.kill();
      child?.stdout?.destroy();
    };
    const cancel = () => {
      if (invalid) return;
      invalid = true;
      const draining = turns?.admitted;
      turns?.close();
      admission.end(task.unit);
      child?.stdin?.end();
      if (draining && live()) {
        // Revoke at once. A native call already underway can receive its refusal and finish;
        // suppress every later result and bound the time the revoked process can survive.
        forceStop = setTimeout(force, 8000);
      } else force();
    };
    task.signal.addEventListener("abort", cancel, { once: true });
    try {
      for (const sub of ["workspace", "profile", "temp", "claude"]) await mkdir(join(dir, sub));
      const cwd = canonicalPath(workspace);
      if (!cwd) throw refused();
      turns = new ClaudeTaskTurns(sessionId, cwd);
      const mcp = join(dir, "mcp.json");
      await writeFile(mcp, JSON.stringify(readRelayConfig(dataDir)), { flag: "wx" });
      const settings = join(dir, "settings.json");
      await writeFile(settings, JSON.stringify(restrictedReadSettings()), { flag: "wx" });
      const env = isolatedClaudeEnvironment(dir, process.env.SystemRoot!);
      env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
      env.ANTHROPIC_BASE_URL = modelUrl;
      env.ANTHROPIC_API_KEY = modelToken;
      const args = claudeReadArgs(sessionId, mcp, settings);
      if (invalid || task.signal.aborted || Date.now() >= task.expiresAt) throw refused();
      const proc = spawn(exe, args, { cwd: workspace, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
      child = proc;
      stopped = new Promise((resolve) => proc.once("close", resolve));
      proc.stdin.on("error", () => {});
      deadline = setTimeout(cancel, Math.min(task.expiresAt - Date.now(), 120000));
      await once(proc, "spawn");
      const start = (await lookUpStartTimesAsync([proc.pid!]))?.get(proc.pid!)?.start;
      if (!start || invalid) throw refused();
      const configDir = join(dir, "claude");
      reference = await bindLaunchedClaudeRelay(
        { pid: proc.pid!, configDir },
        { sessionId, workspace, harnessStart: start, relayFile: readRelay, relayArgs: readRelayArgs, peers: [{ file: readRelay, args: readRelayArgs }] },
      );
      if (invalid || !live()) throw refused();
      const send = (text: string) =>
        proc.stdin.write(JSON.stringify({ type: "user", session_id: sessionId, parent_tool_use_id: null, message: { role: "user", content: text } }) + "\n");
      send(CLAUDE_READ_BOOTSTRAP);
      proc.stdout.setEncoding("utf8");
      let bytes = 0,
        pending = "";
      let answer: string | undefined;
      for await (const chunk of proc.stdout) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > 524288) throw refused();
        if (invalid) continue;
        pending += chunk;
        const lines = pending.split("\n");
        pending = lines.pop()!;
        for (const line of lines) {
          const parsed: unknown = JSON.parse(line);
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw refused();
          const event = parsed as Record<string, unknown>;
          const action = turns.receive(event);
          if (action === "send-owner") {
            if (!live() || task.signal.aborted || Date.now() >= task.expiresAt) throw refused();
            send(task.prompt);
          } else if (action === "register") {
            admission.register({
              unit: task.unit,
              profile,
              audience: task.audience,
              configDir,
              reference,
              launchedAt,
              expiresAt: task.expiresAt,
              live: () => !invalid && !task.signal.aborted && !!turns?.admitted && live(),
            });
            task.ready();
          } else if (action === "complete" && typeof event.result === "string") {
            answer = event.result;
            proc.stdin.end();
          }
        }
      }
      if ((await Promise.race([stopped, delay(3000, null, { ref: false })])) !== 0 || invalid || task.signal.aborted || pending.trim() || answer === undefined)
        throw refused();
      return answer;
    } finally {
      await cleanup();
    }

    async function cleanup() {
      clearTimeout(deadline);
      clearTimeout(forceStop);
      task.signal.removeEventListener("abort", cancel);
      admission.end(task.unit);
      if (live()) child?.kill();
      if (stopped) {
        const closed = await Promise.race([stopped.then(() => true), delay(3000, false, { ref: false })]);
        if (!closed) throw refused();
      }
      // If startup failed before identifying the direct relay, retain its scratch directory.
      // Without a frozen peer lifetime there is no positive evidence it exited.
      if (child?.pid && !reference) throw refused();
      if (reference) {
        const until = performance.now() + 2500;
        for (;;) {
          try {
            process.kill(reference.relayPid, 0);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ESRCH") break;
          }
          if (performance.now() >= until) throw refused();
          const now = (await lookUpStartTimesAsync([reference.relayPid], 800))?.get(reference.relayPid)?.start;
          if (now && now !== reference.relayStart) break;
          // The relay can exit between the PID probe and the creation-time lookup.
          await delay(50);
        }
      }
      const target = await realpath(dir);
      if (target !== dir || dirname(target) !== root || !basename(target).startsWith("task-")) throw refused();
      await rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
  };
}
