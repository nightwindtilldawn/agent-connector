import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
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
import {
  dedicatedConfigDir,
  personalSubscriptionInit,
  requirePersonalSubscription,
  subscriptionLimitAllowsTask,
  subscriptionOwnerMode,
  subscriptionReadSettings,
} from "./claude-subscription.ts";

export const CLAUDE_READ_BOOTSTRAP = "Reply with exactly READY. Do not use any tools.";
export const GENERATED_OWNER_READ =
  "Search once for 'generated measurement', read the first returned revision and digest once, then reply with only its complete quote.";
const refused = () => Error("Claude task launch unavailable.");
export const NATIVE_TASK_DEADLINE_MS = Object.freeze({ subscription: 90000, loopback: 120000 });
export class NativeTaskDeadline extends Error {}

// Two user turns in one owned process. Only the fixed bootstrap can be sent before
// the first complete matching init and its successful neutral result.
export class ClaudeTaskTurns {
  private readonly session: string;
  private readonly cwd: string;
  private readonly recipient: "loopback" | "subscription";
  private initialized = false;
  private phase: "bootstrap" | "await-owner-init" | "owner" | "done" | "closed" = "bootstrap";

  constructor(session: string, cwd: string, recipient: "loopback" | "subscription" = "loopback") {
    this.session = session;
    this.cwd = cwd;
    this.recipient = recipient;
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
    if (this.recipient === "subscription" && event.type === "rate_limit_event") {
      if (!subscriptionLimitAllowsTask(event.rate_limit_info)) return fail();
      return;
    }
    if (event.type === "system") {
      if (!this.initialized && event.subtype === "ui_invalidate") return;
      const recipientMatches =
        this.recipient === "subscription" ? personalSubscriptionInit(event) : event.apiKeySource === "ANTHROPIC_API_KEY" && event.served_by_anthropic === false;
      if (
        (this.initialized && this.phase !== "await-owner-init") ||
        !matchesClaudeReadInit(event, this.session) ||
        !recipientMatches ||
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

interface FixtureHost {
  root: string;
  dataDir: string;
  profile: string;
  admission: ClaudeMemoryAdmission;
}

/** Both launchers are limited to a disposable fixture and an in-process engine. */
export function createLoopbackClaudeTaskLauncher(
  host: FixtureHost & { modelUrl: string; modelToken: string; stageExpiryTrial?: boolean },
): (task: ClaudeReadTask) => Promise<string> {
  const { modelUrl, modelToken } = host;
  if (
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(modelUrl) ||
    new URL(modelUrl).origin !== modelUrl ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(modelToken)
  )
    throw refused();
  return createFixtureTaskLauncher(host, { modelUrl, modelToken }, host.stageExpiryTrial === true);
}

export function createSubscriptionFixtureTaskLauncher(host: FixtureHost): (task: ClaudeReadTask) => Promise<string> {
  if (
    process.argv.length !== 3 ||
    process.argv[1] !== fileURLToPath(new URL("../../experiments/claude-qualification/native-owner-task-check.mjs", import.meta.url)) ||
    !subscriptionOwnerMode(process.argv.slice(2))
  )
    throw refused();
  return createFixtureTaskLauncher(host, "subscription", subscriptionOwnerMode(process.argv.slice(2)) === "expiry");
}

function createFixtureTaskLauncher(
  { root, dataDir, profile, admission }: FixtureHost,
  recipient: { modelUrl: string; modelToken: string } | "subscription",
  stageExpiryTrial: boolean,
) {
  if (!/^[a-f0-9]{64}$/.test(profile)) throw refused();
  return async (task: ClaudeReadTask) => {
    const temp = await realpath(tmpdir());
    if (
      task.signal.aborted ||
      Date.now() >= task.expiresAt ||
      task.profile !== profile ||
      (recipient === "subscription" && task.prompt !== GENERATED_OWNER_READ) ||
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
    const subscriptionDir = recipient === "subscription" ? await dedicatedConfigDir() : undefined;
    const exe = await pinnedClaudeExecutable();
    const dir = await mkdtemp(join(root, "task-"));
    const workspace = join(dir, "workspace");
    let child: ReturnType<typeof spawn> | undefined;
    let stopped: Promise<number | null> | undefined;
    let reference: RelayLaunchReference | undefined;
    let deadline: NodeJS.Timeout | undefined, forceStop: NodeJS.Timeout | undefined;
    let invalid = false;
    let deadlineExpired = false;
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
      turns = new ClaudeTaskTurns(sessionId, cwd, recipient === "subscription" ? "subscription" : "loopback");
      const mcp = join(dir, "mcp.json");
      await writeFile(mcp, JSON.stringify(readRelayConfig(dataDir)), { flag: "wx" });
      const settings = join(dir, "settings.json");
      await writeFile(settings, JSON.stringify(recipient === "subscription" ? subscriptionReadSettings(true) : restrictedReadSettings()), { flag: "wx" });
      const env = isolatedClaudeEnvironment(dir, process.env.SystemRoot!);
      env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
      const configDir = subscriptionDir ?? join(dir, "claude");
      if (recipient === "subscription") {
        env.CLAUDE_CONFIG_DIR = configDir;
        await requirePersonalSubscription(exe, env, workspace);
      } else {
        env.ANTHROPIC_BASE_URL = recipient.modelUrl;
        env.ANTHROPIC_API_KEY = recipient.modelToken;
      }
      const args = claudeReadArgs(sessionId, mcp, settings);
      if (recipient === "subscription") args[args.indexOf("--max-turns") + 1] = "4";
      if (invalid || task.signal.aborted || Date.now() >= task.expiresAt) throw refused();
      const proc = spawn(exe, args, { cwd: workspace, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
      child = proc;
      stopped = new Promise((resolve) => proc.once("close", resolve));
      proc.stdin.on("error", () => {});
      const nativeLimit = NATIVE_TASK_DEADLINE_MS[recipient === "subscription" ? "subscription" : "loopback"];
      const available = task.expiresAt - Date.now();
      const cutoff = performance.now() + Math.min(available, nativeLimit);
      deadline = setTimeout(
        () => {
          if (!invalid && nativeLimit < available) deadlineExpired = true;
          cancel();
        },
        Math.min(available, nativeLimit),
      );
      await once(proc, "spawn");
      const start = (await lookUpStartTimesAsync([proc.pid!]))?.get(proc.pid!)?.start;
      if (!start || invalid) throw refused();
      reference = await bindLaunchedClaudeRelay(
        { pid: proc.pid!, configDir },
        { sessionId, workspace, harnessStart: start, relayFile: readRelay, relayArgs: readRelayArgs, peers: [{ file: readRelay, args: readRelayArgs }] },
      );
      if (invalid || !live()) throw refused();
      // Leave the fixture idle, with no prompt, grant or active tool. A 30s tool hold
      // emits an unqualified progress event on the pinned CLI. Keep that refusal intact.
      if (stageExpiryTrial) {
        await delay(Math.max(0, cutoff - performance.now() - 48000), undefined, { signal: task.signal });
        if (invalid || !live()) throw refused();
      }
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
      const code = await Promise.race([stopped, delay(3000, null, { ref: false })]);
      if (deadlineExpired && !task.signal.aborted) throw new NativeTaskDeadline("Native task deadline reached.");
      if (code !== 0 || invalid || task.signal.aborted || pending.trim() || answer === undefined) throw refused();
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
