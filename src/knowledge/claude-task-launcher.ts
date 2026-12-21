import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { readServerFile } from "../../app/engine.mjs";
import { lookUpStartTimesAsync } from "../live.ts";
import { canonicalPath, within } from "../messaging/projects.ts";
import type { ClaudeMemoryAdmission } from "./claude-admission.ts";
import { bindLaunchedClaudeRelay, type RelayLaunchReference } from "./claude-peer.ts";
import {
  CLAUDE_READ_MODEL,
  CLAUDE_READ_SURFACE,
  claudeReadArgs,
  claudeReadInitMismatch,
  isolatedClaudeEnvironment,
  isPilotTools,
  nativeObserveTools,
  nativePilotTools,
  nativeReadTools,
  type QualifiedClaudeBuild,
  qualifiedClaudeExecutable,
  readRelay,
  readRelayArgs,
  readRelayConfig,
  restrictedReadSettings,
} from "./claude-read-launch.ts";
import { genuineDeliveryRunner, pilotQualifying } from "./case-packet.ts";
import { type ClaudeReadTask, ClaudeTaskTeardownError, PILOT_AUDIENCE } from "./claude-read-pilot.ts";
import {
  dedicatedConfigDir,
  personalSubscriptionInit,
  requireClaudeSubscriptionBilling,
  requirePersonalSubscription,
  subscriptionLimitRefusal,
  subscriptionOwnerMode,
  subscriptionReadSettings,
} from "./claude-subscription.ts";

export const CLAUDE_READ_BOOTSTRAP = "Reply with exactly READY. Do not use any tools.";
export const GENERATED_OWNER_READ =
  "Search once for 'generated measurement', read the first returned revision and digest once, then reply with only its complete quote.";
export const APPROVED_PROJECT_QUERY = "Agent Connector PR #84 and PR #85";
export const APPROVED_PROJECT_READ = `Search once for '${APPROVED_PROJECT_QUERY}', read the returned revision and digest once, and reply with only its complete quote.`;
export const APPROVED_PROJECT_PROFILE = createHash("sha256")
  .update("agent-connector/approved-project-read/v1/claude-2.1.337/first-party-personal/task-evidence-84-85")
  .digest("hex");
/** The one-task operator consumed its authorization on this exact build. */
const APPROVED_PROJECT_BUILD = "2.1.337";
// Profiles name the qualified native surface, not one build, so a compatible registered build keeps the owner's trust.
const workbenchProfile = `agent-connector/workbench-read/v1/${CLAUDE_READ_SURFACE}/${CLAUDE_READ_MODEL}/`;
export const WORKBENCH_CLAUDE_READ_PROFILE = createHash("sha256")
  .update(workbenchProfile + "first-party-personal")
  .digest("hex");
export const LOOPBACK_WORKBENCH_READ_PROFILE = createHash("sha256")
  .update(workbenchProfile + "generated-loopback")
  .digest("hex");
/** Distinct trust pins: the observation tool changes the native tool surface the owner trusts. */
const observeProfile = `agent-connector/workbench-observe/v1/${CLAUDE_READ_SURFACE}/${CLAUDE_READ_MODEL}/`;
export const LOOPBACK_WORKBENCH_OBSERVE_PROFILE = createHash("sha256")
  .update(observeProfile + "generated-loopback")
  .digest("hex");
/** Real data: selected only by an owner-installed deployment marker for the pinned Task evidence collection. */
export const WORKBENCH_CLAUDE_OBSERVE_PROFILE = createHash("sha256")
  .update(observeProfile + "first-party-personal")
  .digest("hex");
/** Frozen acceptance pilot profiles, in the pilot runner's private engine only. They name the recipient and every tool. */
export const claudePilotProfile = (tools: readonly string[], recipient: "subscription" | "loopback") =>
  createHash("sha256")
    .update(
      `agent-connector/claude-pilot/v1/${CLAUDE_READ_SURFACE}/${CLAUDE_READ_MODEL}/${tools.join(",")}/${recipient === "subscription" ? "first-party-personal" : "generated-loopback"}`,
    )
    .digest("hex");
/** A pilot task may read every case file and work for up to its frozen limit, so its turn and stream bounds are larger. */
const PILOT_MAX_TURNS = "60";
const PILOT_STREAM_BYTES = 16 * 1024 * 1024;
const PILOT_PROMPT_CHARS = 8000;
const refused = () => Error("Claude task launch unavailable.");
export const NATIVE_TASK_DEADLINE_MS = Object.freeze({ subscription: 90000, loopback: 120000 });
export class NativeTaskDeadline extends Error {
  readonly forcedDrain: boolean;
  constructor(forcedDrain: boolean) {
    super("Native task deadline reached.");
    this.forcedDrain = forcedDrain;
  }
}

type ProtocolReason =
  | NonNullable<ReturnType<typeof claudeReadInitMismatch>>
  | "session"
  | "parent"
  | NonNullable<ReturnType<typeof subscriptionLimitRefusal>>
  | "init-order"
  | "init-recipient"
  | "init-workspace"
  | "missing-init"
  | "bootstrap-content"
  | "event-type"
  | "result"
  | "bootstrap-answer"
  | "after-close";
type TurnPhase = "bootstrap" | "await-owner-init" | "owner" | "done" | "closed";

/** Content-free thinking progress reported during a turn since Claude 2.1.341: token estimates only. */
function thinkingProgress(event: Record<string, unknown>) {
  return (
    event.subtype === "thinking_tokens" &&
    Object.keys(event).sort().join(",") === "estimated_tokens,estimated_tokens_delta,session_id,subtype,type,uuid" &&
    Number.isSafeInteger(event.estimated_tokens) &&
    (event.estimated_tokens as number) >= 0 &&
    Number.isSafeInteger(event.estimated_tokens_delta) &&
    typeof event.uuid === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(event.uuid)
  );
}

function eventCategory(event: Record<string, unknown>) {
  if (event.type === "system") {
    if (event.subtype === "init" || event.subtype === "ui_invalidate") return event.subtype;
    return "system-other";
  }
  if (event.type === "assistant" || event.type === "user" || event.type === "rate_limit_event") return event.type;
  if (event.type === "result") {
    if (event.is_error === true) {
      const error = event.error;
      if (error === "rate_limit" || (error && typeof error === "object" && "type" in error && error.type === "rate_limit_error")) return "result-rate-limit";
    }
    if (event.subtype === "success") return "result-success";
    if (event.subtype === "error_max_turns" || event.subtype === "error_during_execution") return event.subtype;
    return "result-other";
  }
  return "unknown";
}

// Local qualification sees only closed categories. The owner API continues to give its generic refusal.
export class ClaudeTaskProtocolRefusal extends Error {
  readonly phase: TurnPhase;
  readonly reason: ProtocolReason;
  readonly category: ReturnType<typeof eventCategory>;
  constructor(phase: TurnPhase, reason: ProtocolReason, category: ReturnType<typeof eventCategory>) {
    super("Claude task protocol unavailable.");
    this.phase = phase;
    this.reason = reason;
    this.category = category;
  }
}

/**
 * Observation tools run only on a build qualified for the observe profile. Case-file tools need the pilot capability
 * on a genuine recipient; a generated loopback rehearsal sends nothing anywhere.
 */
export function buildQualifiedFor(build: Pick<QualifiedClaudeBuild, "profiles">, tools: readonly string[], genuine = true) {
  return (
    build.profiles.includes("read") &&
    (!tools.some((t) => t.endsWith("__memory_propose")) || build.profiles.includes("observe")) &&
    (!genuine || !tools.some((t) => t.endsWith("__case_read")) || build.profiles.includes("pilot"))
  );
}

/** Content-free by construction. The compatibility qualification classifies failures by this line. */
export function protocolRefusalLine(error: ClaudeTaskProtocolRefusal) {
  return `[claude-task] protocol refusal: ${error.phase} ${error.reason} ${error.category}`;
}

// Two user turns in one owned process. Only the fixed bootstrap can be sent before
// the first complete matching init and its successful neutral result.
export class ClaudeTaskTurns {
  private readonly session: string;
  private readonly cwd: string;
  private readonly build: string;
  private readonly recipient: "loopback" | "subscription";
  private readonly tools: readonly string[];
  private readonly permissionMode: "dontAsk" | "default";
  private initialized = false;
  private phase: TurnPhase = "bootstrap";

  constructor(
    session: string,
    cwd: string,
    build: string,
    recipient: "loopback" | "subscription" = "loopback",
    tools: readonly string[] = nativeReadTools,
    permissionMode: "dontAsk" | "default" = "dontAsk",
  ) {
    this.session = session;
    this.cwd = cwd;
    this.build = build;
    this.recipient = recipient;
    this.tools = Object.freeze([...tools]);
    this.permissionMode = permissionMode;
  }

  close() {
    this.phase = "closed";
  }
  get admitted() {
    return this.phase === "owner";
  }

  receive(event: Record<string, unknown>): "send-owner" | "register" | "complete" | undefined {
    const fail = (reason: ProtocolReason): never => {
      const phase = this.phase;
      this.close();
      throw new ClaudeTaskProtocolRefusal(phase, reason, eventCategory(event));
    };
    if (this.phase === "closed" || this.phase === "done") return fail("after-close");
    if (event.session_id !== this.session) return fail("session");
    if (event.parent_tool_use_id != null) return fail("parent");
    if (this.recipient === "subscription" && event.type === "rate_limit_event") {
      const refusal = subscriptionLimitRefusal(event.rate_limit_info);
      if (refusal) return fail(refusal);
      return;
    }
    if (event.type === "system") {
      if (!this.initialized && event.subtype === "ui_invalidate") return;
      // Within an admitted or bootstrap turn only. Any other system event after init still ends the task.
      if (this.initialized && this.phase !== "await-owner-init" && thinkingProgress(event)) return;
      const recipientMatches =
        this.recipient === "subscription" ? personalSubscriptionInit(event) : event.apiKeySource === "ANTHROPIC_API_KEY" && event.served_by_anthropic === false;
      if (this.initialized && this.phase !== "await-owner-init") return fail("init-order");
      const mismatch = claudeReadInitMismatch(event, this.session, this.build, this.tools, this.permissionMode);
      if (mismatch) return fail(mismatch);
      if (!recipientMatches) return fail("init-recipient");
      if (canonicalPath(event.cwd) !== this.cwd || canonicalPath(event.original_cwd) !== this.cwd) return fail("init-workspace");
      if (this.phase === "await-owner-init") {
        this.phase = "owner";
        return "register";
      }
      this.initialized = true;
      return;
    }
    if (!this.initialized || this.phase === "await-owner-init") return fail("missing-init");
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
          return fail("bootstrap-content");
      }
      return;
    }
    if (event.type !== "result") return fail("event-type");
    if (event.is_error !== false || event.subtype !== "success" || typeof event.result !== "string" || event.result.length > 32768) return fail("result");
    if (this.phase === "bootstrap") {
      // Only the completed tool-free turn matters. Discard its wording before sending the owner task.
      // The fresh native init for that task must still pass before the launcher registers a grant.
      if (!event.result.trim()) return fail("bootstrap-answer");
      this.phase = "await-owner-init";
      return "send-owner";
    }
    this.phase = "done";
    return "complete";
  }
}

interface TaskHost {
  root: string;
  dataDir: string;
  profile: string;
  admission: ClaudeMemoryAdmission;
  checkpoint?: (stage: "launch" | "preflight" | "spawn" | "relay-reference" | "bootstrap-stream" | "owner-stream" | "register" | "result") => void;
}

interface WorkbenchTaskHost {
  dataDir: string;
  admission: ClaudeMemoryAdmission;
  shutdownSignal?: AbortSignal;
  currentProject(): { id: string; root: string; available: boolean } | null;
}

interface LoopbackProvider {
  modelUrl: string;
  modelToken: string;
}

function loopbackProvider({ modelUrl, modelToken }: LoopbackProvider) {
  if (
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(modelUrl) ||
    new URL(modelUrl).origin !== modelUrl ||
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(modelToken)
  )
    throw refused();
  return { modelUrl, modelToken };
}

/** The workbench supplies its own enrollment lookup. No transport or launch setting comes from the owner task. */
export function createWorkbenchClaudeTaskLauncher(host: WorkbenchTaskHost & { observations?: boolean }) {
  const { dataDir, admission, currentProject, shutdownSignal } = host;
  const observe = host.observations === true;
  return createTaskLauncher(
    { dataDir, admission, profile: observe ? WORKBENCH_CLAUDE_OBSERVE_PROFILE : WORKBENCH_CLAUDE_READ_PROFILE },
    "subscription",
    { currentProject, shutdownSignal },
    observe ? nativeObserveTools : nativeReadTools,
  );
}

/** Generated qualification only. Both the engine data and the enrollment must live in one temporary fixture. */
export function createLoopbackWorkbenchClaudeTaskLauncher(host: WorkbenchTaskHost & LoopbackProvider & { observations?: boolean }) {
  const { dataDir, admission, currentProject, shutdownSignal } = host;
  const observe = host.observations === true;
  return createTaskLauncher(
    { dataDir, admission, profile: observe ? LOOPBACK_WORKBENCH_OBSERVE_PROFILE : LOOPBACK_WORKBENCH_READ_PROFILE },
    loopbackProvider(host),
    { currentProject, shutdownSignal },
    observe ? nativeObserveTools : nativeReadTools,
  );
}

/** Generated-only qualification launchers. The host engine and relay run against a disposable fixture. */
export function createLoopbackClaudeTaskLauncher(
  host: TaskHost & { modelUrl: string; modelToken: string; stageExpiryTrial?: boolean },
): (task: ClaudeReadTask) => Promise<string> {
  return createTaskLauncher(host, loopbackProvider(host), { root: host.root, stageExpiryTrial: host.stageExpiryTrial === true });
}

export function createSubscriptionFixtureTaskLauncher(host: TaskHost): (task: ClaudeReadTask) => Promise<string> {
  if (
    process.argv.length !== 3 ||
    process.argv[1] !== fileURLToPath(new URL("../../experiments/claude-qualification/native-owner-task-check.mjs", import.meta.url)) ||
    !subscriptionOwnerMode(process.argv.slice(2))
  )
    throw refused();
  return createTaskLauncher(host, "subscription", { root: host.root, stageExpiryTrial: subscriptionOwnerMode(process.argv.slice(2)) === "expiry" });
}

/**
 * Frozen acceptance pilot only. The runner's private engine lives in `root`, an `ac-pilot-run-` folder under TEMP,
 * and serves the case-file tools there. Genuine runs come only from the pilot runner or its smoke check.
 */
export function createPilotClaudeTaskLauncher(
  host: TaskHost & { tools: readonly string[]; deadlineMs: number; loopback?: { modelUrl: string; modelToken: string } },
) {
  if (!isPilotTools(host.tools) || !Number.isSafeInteger(host.deadlineMs) || host.deadlineMs < 1000 || host.deadlineMs > 20 * 60 * 1000) throw refused();
  if (!host.loopback) {
    const runners = ["run-pilot.mjs", "pilot-smoke.mjs"].map((f) => fileURLToPath(new URL(`../../experiments/handoff-pilot/${f}`, import.meta.url)));
    if (!runners.includes(process.argv[1]) && !genuineDeliveryRunner()) throw refused();
  }
  const recipient = host.loopback ? loopbackProvider(host.loopback) : "subscription";
  return createTaskLauncher(host, recipient, { pilot: { root: host.root, deadlineMs: host.deadlineMs } }, host.tools);
}

/** The operator supplies the independently enrolled project. Claude still runs in its empty scratch workspace. */
export function createApprovedProjectReadLauncher(host: TaskHost & { projectRoot: string; enrollment: string }) {
  const { projectRoot, enrollment } = host;
  if (
    process.argv.length !== 3 ||
    process.argv[1] !== fileURLToPath(new URL("../../operators/claude-project-read.mjs", import.meta.url)) ||
    process.argv[2] !== "--run-approved-project-read" ||
    CLAUDE_READ_MODEL !== "claude-sonnet-4-6" ||
    host.profile !== APPROVED_PROJECT_PROFILE ||
    !/^[a-z]:[\\/]/i.test(projectRoot) ||
    canonicalPath(projectRoot) !== projectRoot ||
    within(projectRoot, host.root) ||
    within(host.root, projectRoot) ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(enrollment)
  )
    throw refused();
  const launch = createTaskLauncher(host, "subscription", { root: host.root, approvedProject: projectRoot });
  let consumed = false;
  return async (task: ClaudeReadTask) => {
    if (consumed) throw refused();
    consumed = true;
    if (task.enrollment !== enrollment || task.audience !== PILOT_AUDIENCE) throw refused();
    return launch({ ...task });
  };
}

function createTaskLauncher(
  { dataDir: hostData, profile, admission, checkpoint }: Omit<TaskHost, "root">,
  recipient: LoopbackProvider | "subscription",
  scope:
    | { root: string; stageExpiryTrial?: boolean; approvedProject?: string }
    | Pick<WorkbenchTaskHost, "currentProject" | "shutdownSignal">
    | { pilot: { root: string; deadlineMs: number } },
  tools: readonly string[] = nativeReadTools,
) {
  if (!/^[a-f0-9]{64}$/.test(profile)) throw refused();
  const workbench = "currentProject" in scope;
  const pilot = "pilot" in scope ? scope.pilot : undefined;
  // Observations need the workbench and the matching observe profile: generated loopback, or the marker-selected subscription.
  const observeProfile = recipient === "subscription" ? WORKBENCH_CLAUDE_OBSERVE_PROFILE : LOOPBACK_WORKBENCH_OBSERVE_PROFILE;
  if (pilot) {
    if (!isPilotTools(tools) || profile !== claudePilotProfile(tools, recipient === "subscription" ? "subscription" : "loopback")) throw refused();
    // Context delivery reaches a subscription recipient only from the genuine acceptance runner, on generated data. The
    // runner runs only the delivery profiles: the pilot's own profiles stay with the pilot runners.
    const delivers = tools === nativePilotTools.deliver || tools === nativePilotTools.reference;
    if (recipient === "subscription" && delivers !== genuineDeliveryRunner()) throw refused();
  } else if (tools !== nativeReadTools && (tools !== nativeObserveTools || !workbench || profile !== observeProfile)) throw refused();
  const shutdownSignal = workbench ? scope.shutdownSignal : undefined;
  const dataDir = workbench ? canonicalPath(resolve(hostData)) : hostData;
  return async (task: ClaudeReadTask) => {
    if (shutdownSignal?.aborted) throw refused();
    checkpoint?.("launch");
    const temp = await realpath(tmpdir());
    const root = workbench ? temp : pilot ? pilot.root : (scope as { root: string }).root;
    const prefix = workbench ? "ac-workbench-claude-" : "task-";
    const projectCurrent = () => {
      if (!workbench) return true;
      const project = scope.currentProject();
      return project?.available === true && project.id === task.enrollment && project.root === task.workspace && canonicalPath(task.workspace) === project.root;
    };
    if (
      task.signal.aborted ||
      !Number.isFinite(task.expiresAt) ||
      Date.now() >= task.expiresAt ||
      task.profile !== profile ||
      !dataDir ||
      (await realpath(dataDir)) !== dataDir ||
      canonicalPath(task.workspace) === canonicalPath(dataDir) ||
      readServerFile(dataDir)?.pid !== process.pid
    )
      throw refused();
    if (workbench) {
      if (
        task.audience !== PILOT_AUDIENCE ||
        typeof task.prompt !== "string" ||
        !task.prompt.trim() ||
        task.prompt.length > 4000 ||
        !projectCurrent() ||
        within(root, task.workspace) ||
        within(root, dataDir)
      )
        throw refused();
      if (recipient !== "subscription") {
        const fixture = dirname(dataDir);
        if (dirname(fixture) !== temp || !basename(fixture).startsWith("ac-workbench-test-") || dirname(task.workspace) !== fixture) throw refused();
      }
    } else if (pilot) {
      if (
        (await realpath(root)) !== root ||
        dirname(root) !== temp ||
        !basename(root).startsWith("ac-pilot-run-") ||
        dirname(dataDir) !== root ||
        typeof task.prompt !== "string" ||
        !task.prompt.trim() ||
        task.prompt.length > PILOT_PROMPT_CHARS ||
        canonicalPath(dirname(await realpath(task.workspace))) !== canonicalPath(root)
      )
        throw refused();
    } else if (
      (await realpath(root)) !== root ||
      dirname(root) !== temp ||
      !basename(root).startsWith("ac-pilot-native-") ||
      dirname(dataDir) !== root ||
      (recipient === "subscription" && task.prompt !== ("approvedProject" in scope && scope.approvedProject ? APPROVED_PROJECT_READ : GENERATED_OWNER_READ)) ||
      ("approvedProject" in scope && scope.approvedProject
        ? task.workspace !== scope.approvedProject || canonicalPath(task.workspace) !== scope.approvedProject
        : canonicalPath(dirname(await realpath(task.workspace))) !== canonicalPath(root))
    )
      throw refused();
    if (shutdownSignal?.aborted) throw refused();
    // Also covers direct launchers outside the workbench. Refuse before profile access, diagnostics or scratch creation.
    if (recipient === "subscription") requireClaudeSubscriptionBilling("launch");
    checkpoint?.("preflight");
    const subscriptionDir = recipient === "subscription" ? await dedicatedConfigDir() : undefined;
    const qualified = await qualifiedClaudeExecutable();
    // The owner approved the one-shot project read for this build only. A later compatible build doesn't extend it.
    if ("approvedProject" in scope && scope.approvedProject && qualified.build.version !== APPROVED_PROJECT_BUILD) throw refused();
    // The genuine pilot smoke qualifies the pilot capability; other genuine pilot launches need the registry's.
    if (!buildQualifiedFor(qualified.build, tools, recipient === "subscription" && !(pilot && pilotQualifying()))) throw refused();
    const exe = qualified.exe;
    const dir = await mkdtemp(join(root, prefix));
    const workspace = join(dir, "workspace");
    let child: ReturnType<typeof spawn> | undefined;
    let stopped: Promise<number | null> | undefined;
    let reference: RelayLaunchReference | undefined;
    let deadline: NodeJS.Timeout | undefined, forceStop: NodeJS.Timeout | undefined;
    let invalid = false;
    let deadlineExpired = false;
    let forcedDeadlineDrain = false;
    const sessionId = randomUUID();
    const launchedAt = Date.now();
    let turns: ClaudeTaskTurns | undefined;
    const live = () => !!child && child.exitCode === null && child.signalCode === null && !child.killed;
    const force = () => {
      if (deadlineExpired && !task.signal.aborted && child?.stdout && !child.stdout.destroyed) forcedDeadlineDrain = true;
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
      if (draining && live() && !shutdownSignal?.aborted) {
        // Revoke at once. A native call already underway can receive its refusal and finish;
        // suppress every later result and bound the time the revoked process can survive.
        forceStop = setTimeout(force, 8000);
      } else force();
    };
    const shutdown = () => {
      clearTimeout(forceStop);
      // An earlier owner stop may already be draining the active call.
      if (invalid) force();
      else cancel();
    };
    task.signal.addEventListener("abort", cancel, { once: true });
    shutdownSignal?.addEventListener("abort", shutdown, { once: true });
    try {
      if (shutdownSignal?.aborted || task.signal.aborted) throw refused();
      for (const sub of ["workspace", "profile", "temp", "claude"]) await mkdir(join(dir, sub));
      const cwd = canonicalPath(workspace);
      if (!cwd) throw refused();
      turns = new ClaudeTaskTurns(sessionId, cwd, qualified.build.version, recipient === "subscription" ? "subscription" : "loopback", tools);
      const mcp = join(dir, "mcp.json");
      await writeFile(mcp, JSON.stringify(readRelayConfig(dataDir)), { flag: "wx" });
      const settings = join(dir, "settings.json");
      await writeFile(settings, JSON.stringify(recipient === "subscription" ? subscriptionReadSettings(true) : restrictedReadSettings()), { flag: "wx" });
      const env = isolatedClaudeEnvironment(dir, process.env.SystemRoot!);
      env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
      const configDir = subscriptionDir ?? join(dir, "claude");
      if (recipient === "subscription") {
        if (invalid || shutdownSignal?.aborted) throw refused();
        env.CLAUDE_CONFIG_DIR = configDir;
        await requirePersonalSubscription(exe, env, workspace, shutdownSignal);
      } else {
        env.ANTHROPIC_BASE_URL = recipient.modelUrl;
        env.ANTHROPIC_API_KEY = recipient.modelToken;
      }
      const args = claudeReadArgs(sessionId, mcp, settings, tools);
      // Search, read, up to three observations and the answer fit the observe profile's turn budget.
      if (pilot) args[args.indexOf("--max-turns") + 1] = PILOT_MAX_TURNS;
      else if (recipient === "subscription") args[args.indexOf("--max-turns") + 1] = tools === nativeObserveTools ? "6" : "4";
      if (invalid || task.signal.aborted || Date.now() >= task.expiresAt || !projectCurrent() || shutdownSignal?.aborted) throw refused();
      checkpoint?.("spawn");
      if (!qualified.current()) throw refused();
      const proc = spawn(exe, args, { cwd: workspace, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
      child = proc;
      stopped = new Promise((resolve) => proc.once("close", resolve));
      proc.stdin.on("error", () => {});
      const nativeLimit = pilot ? pilot.deadlineMs : NATIVE_TASK_DEADLINE_MS[recipient === "subscription" ? "subscription" : "loopback"];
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
      checkpoint?.("relay-reference");
      reference = await bindLaunchedClaudeRelay(
        { pid: proc.pid!, configDir },
        { sessionId, workspace, harnessStart: start, relayFile: readRelay, relayArgs: readRelayArgs, peers: [{ file: readRelay, args: readRelayArgs }] },
      );
      if (invalid || !live()) throw refused();
      // Leave the fixture idle, with no prompt, grant or active tool. A 30s tool hold
      // emits an unqualified progress event on the pinned CLI. Keep that refusal intact.
      if ("stageExpiryTrial" in scope && scope.stageExpiryTrial) {
        await delay(Math.max(0, cutoff - performance.now() - 48000), undefined, { signal: task.signal });
        if (invalid || !live()) throw refused();
      }
      const send = (turn: "bootstrap" | "owner") => {
        if (recipient === "subscription") requireClaudeSubscriptionBilling(turn);
        checkpoint?.(turn === "bootstrap" ? "bootstrap-stream" : "owner-stream");
        const text = turn === "bootstrap" ? CLAUDE_READ_BOOTSTRAP : task.prompt;
        proc.stdin.write(JSON.stringify({ type: "user", session_id: sessionId, parent_tool_use_id: null, message: { role: "user", content: text } }) + "\n");
      };
      send("bootstrap");
      proc.stdout.setEncoding("utf8");
      let bytes = 0,
        pending = "";
      let answer: string | undefined;
      for await (const chunk of proc.stdout) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > (pilot ? PILOT_STREAM_BYTES : 524288)) throw refused();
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
            if (!live() || task.signal.aborted || Date.now() >= task.expiresAt || !projectCurrent() || shutdownSignal?.aborted) throw refused();
            send("owner");
          } else if (action === "register") {
            if (!projectCurrent() || shutdownSignal?.aborted) throw refused();
            checkpoint?.("register");
            const deliveryAllowed = admission.register({
              unit: task.unit,
              profile,
              audience: task.audience,
              configDir,
              reference,
              launchedAt,
              expiresAt: task.expiresAt,
              live: () => !invalid && !task.signal.aborted && !!turns?.admitted && live() && projectCurrent(),
            });
            task.ready(reference.sessionId, deliveryAllowed);
          } else if (action === "complete" && typeof event.result === "string") {
            checkpoint?.("result");
            answer = event.result;
            proc.stdin.end();
          }
        }
      }
      const code = await Promise.race([stopped, delay(3000, null, { ref: false })]);
      if (deadlineExpired && !task.signal.aborted) throw new NativeTaskDeadline(forcedDeadlineDrain);
      if (code !== 0 || invalid || task.signal.aborted || pending.trim() || answer === undefined || !projectCurrent() || shutdownSignal?.aborted)
        throw refused();
      return answer;
    } catch (error) {
      // Before any cleanup: when the failure was seen decides whether the deadline caused it.
      task.failing?.();
      // Content-free by construction: the closed phase, the failed predicate and the event category. Operators and the
      // compatibility qualification use it to tell a changed native surface from other failures.
      if (error instanceof ClaudeTaskProtocolRefusal) console.log(protocolRefusalLine(error));
      // Destroying this still-streaming child after its deadline grace period can interrupt
      // the async iterator before the final exit check. Cleanup is still independently required.
      if (forcedDeadlineDrain && !task.signal.aborted && (error as NodeJS.ErrnoException)?.code === "ERR_STREAM_PREMATURE_CLOSE") {
        throw new NativeTaskDeadline(true);
      }
      throw error;
    } finally {
      await cleanup().catch(() => {
        throw new ClaudeTaskTeardownError();
      });
    }

    async function cleanup() {
      clearTimeout(deadline);
      clearTimeout(forceStop);
      task.signal.removeEventListener("abort", cancel);
      shutdownSignal?.removeEventListener("abort", shutdown);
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
      if (target !== dir || dirname(target) !== root || !basename(target).startsWith(prefix)) throw refused();
      await rm(target, { recursive: true, force: true, maxRetries: 4, retryDelay: 150 });
    }
  };
}
