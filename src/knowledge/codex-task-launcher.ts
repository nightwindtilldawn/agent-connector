// Connector-launched Codex adapter for task-scoped project memory (Stage 8A, owner option 1).
// See docs/stage-8a-codex-app-server.md.
//
// The engine starts a private `codex app-server` on stdio pipes it owns, with a disposable CODEX_HOME and an empty
// scratch workspace. It creates one ephemeral thread whose only memory tools are the shared memory operations,
// declared as dynamic tools. Codex delivers each call to the engine as an `item/tool/call` request on those pipes.
// The task's unit is bound to this process, this thread and the current turn. A call naming anything else ends
// the task. The shared store applies grants, accounting, limits and audit exactly as it does for Claude.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { codexExecutable } from "../agents/codex-hook-review.ts";
import { pinInstallation } from "../windows-installation.ts";
import { canonicalPath } from "../messaging/projects.ts";
import { type ClaudeReadTask, ClaudeTaskTeardownError } from "./claude-read-pilot.ts";
import { CASE_OPERATIONS, type CaseOperation, type CasePacket, genuineDeliveryRunner, pilotQualifying } from "./case-packet.ts";
import { MEMORY_OBSERVE_OPERATIONS, MEMORY_PUSHED_REFERENCE_OPERATIONS, MEMORY_READ_OPERATIONS, type MemoryOperation } from "./memory-operations.ts";
import { CODEX_BUILD_VERSION, type CodexBuild, codexSurfaceLabel, type CodexToolSurface, loadCodexLoopbackBuilds } from "./codex-surface.ts";
import { stopTree } from "./process-tree.ts";
import { fileSha256, loadQualifiedBuilds } from "./qualified-builds.ts";
import type { ClaudeTaskReads } from "./task-reads.ts";
import { contextText, toolResultText } from "../tool-text.ts";

/** The native surface the Codex profiles name. A registered build must reproduce it exactly. */
export const CODEX_SURFACE = codexSurfaceLabel("legacy");
export const CODEX_LOOPBACK_MODEL = "ac-generated-loopback";
const LOOPBACK_PROVIDER = "ac-generated";
const LOOPBACK_KEY = "AC_GENERATED_MODEL_KEY";
/** The genuine recipient: the owner's ChatGPT sign-in in a dedicated home, and one pinned model. */
export const CODEX_SUBSCRIPTION_MODEL = "gpt-6.2-sol";
const SUBSCRIPTION_PROVIDER = "openai";

/** The dedicated home the owner signs in to once. Login files are never copied or read by the engine. */
export function codexSubscriptionHome() {
  const local = process.env.LOCALAPPDATA;
  if (!local) throw refused();
  return join(local, "AgentConnectorQualification", "CodexSubscription");
}

/** Windows builds that passed generated app-server qualification for the loopback recipient. */
export const QUALIFIED_CODEX_BUILDS = loadCodexLoopbackBuilds(new URL("./codex-builds.json", import.meta.url));
/**
 * Builds qualified with a genuine task on the owner's ChatGPT plan, for the subscription recipient. Each is added
 * only with genuine evidence, separately from the generated registry, and lists only the capabilities that
 * evidence exercised.
 */
export const QUALIFIED_CODEX_SUBSCRIPTION_BUILDS = loadQualifiedBuilds(new URL("./codex-subscription-builds.json", import.meta.url), CODEX_BUILD_VERSION);

export async function qualifiedCodexExecutable(registry: readonly CodexBuild[] = QUALIFIED_CODEX_BUILDS) {
  if (process.platform !== "win32") throw Error("The Codex memory adapter requires Windows qualification.");
  const { exe, current } = pinInstallation(codexExecutable);
  const sha256 = await fileSha256(exe);
  const build = registry.find((b) => b.sha256 === sha256);
  if (!build || !current()) throw Error("Codex executable differs from every qualified build.");
  return { exe, build, current };
}

/**
 * Builtins disabled for the qualified profiles. The generated check also inspects the question function
 * on each model request. In Default mode Codex refuses it locally. Unexpected host requests end the task.
 */
export const CODEX_DISABLED_BUILTINS: readonly string[] = Object.freeze([
  "features.shell_tool=false",
  "features.view_image=false",
  "features.goals=false",
  "features.multi_agent=false",
  "features.multi_agent_v2=false",
  'web_search="disabled"',
  "features.hooks=false",
  "features.plugins=false",
  "features.apps=false",
  "features.image_generation=false",
  "features.computer_use=false",
  "features.browser_use=false",
  "features.in_app_browser=false",
  "features.sleep_tool=false",
  "features.shell_snapshot=false",
  "features.memories=false",
]);

function loopbackConfig(modelUrl: string) {
  const url = new URL(modelUrl);
  if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/v1" || url.search || url.hash) throw refused();
  return [
    `model_provider="${LOOPBACK_PROVIDER}"`,
    `model_providers.${LOOPBACK_PROVIDER}.name="Agent Connector generated loopback"`,
    `model_providers.${LOOPBACK_PROVIDER}.base_url="${url.href}"`,
    `model_providers.${LOOPBACK_PROVIDER}.wire_api="responses"`,
    `model_providers.${LOOPBACK_PROVIDER}.env_key="${LOOPBACK_KEY}"`,
    `model="${CODEX_LOOPBACK_MODEL}"`,
  ];
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const operations = (observations: boolean) => (observations ? MEMORY_OBSERVE_OPERATIONS : MEMORY_READ_OPERATIONS);
export const codexLoopbackProfile = (observations: boolean, surface: CodexToolSurface = "legacy") =>
  sha(
    `agent-connector/codex-memory/v1/${codexSurfaceLabel(surface)}/${CODEX_LOOPBACK_MODEL}/${operations(observations)
      .map((o) => o.name)
      .join(",")}/generated-loopback`,
  );
export const CODEX_LOOPBACK_READ_PROFILE = codexLoopbackProfile(false);
export const CODEX_LOOPBACK_OBSERVE_PROFILE = codexLoopbackProfile(true);
export const codexSubscriptionProfile = (observations: boolean) =>
  sha(
    `agent-connector/codex-memory/v1/${CODEX_SURFACE}/${CODEX_SUBSCRIPTION_MODEL}/${operations(observations)
      .map((o) => o.name)
      .join(",")}/chatgpt-subscription`,
  );
export const CODEX_SUBSCRIPTION_READ_PROFILE = codexSubscriptionProfile(false);

/**
 * Which memory tools a frozen-pilot role adds to the case-file tools. "reference" is R1's D surface for Codex, on
 * generated data only: the engine pushes the context packet into the first turn, and the agent reads further only
 * through the packet's references (docs/retrieval-and-citations.md#4-codex-delivery-a-genuine-push).
 */
export type PilotMemory = "none" | "read" | "observe" | "reference";
const pilotMemory = (memory: PilotMemory) =>
  memory === "none" ? [] : memory === "reference" ? MEMORY_PUSHED_REFERENCE_OPERATIONS : operations(memory === "observe");
/** Frozen acceptance pilot profiles, in the pilot runner's private engine only. They name the recipient and every tool. */
export const codexPilotProfile = (memory: PilotMemory, subscription: boolean, surface: CodexToolSurface = "legacy") => {
  if (surface !== "legacy" && (subscription || memory !== "reference")) throw refused();
  return sha(
    `agent-connector/codex-pilot/v1/${codexSurfaceLabel(surface)}/${subscription ? CODEX_SUBSCRIPTION_MODEL : CODEX_LOOPBACK_MODEL}/${[
      ...CASE_OPERATIONS,
      ...pilotMemory(memory),
    ]
      .map((o) => o.name)
      .join(",")}${memory === "reference" ? "+context-push" : ""}/${subscription ? "chatgpt-subscription" : "generated-loopback"}`,
  );
};

/**
 * The subscription preflight, before any thread exists: a ChatGPT sign-in, and ordinary included usage allowed.
 * With `credits`, an owner-approved run may instead draw on the plan's purchased credits: only while credits
 * remain and spend control is explicitly not reached. Missing or malformed fields refuse.
 * Returns the refusal reason, or undefined. `limit-` reasons describe the plan, not the build.
 *
 * This is a snapshot taken before the turn, not a cap inside it. A short task that starts within included usage
 * could cross into credits if the plan runs out mid-turn; the app-server offers no option that forbids that.
 */
export function codexSubscriptionRefusal(account: unknown, limits: unknown, credits = false) {
  if (!isObject(account) || !isObject(account.account) || account.account.type !== "chatgpt") return "account-chatgpt";
  if (!isObject(limits)) return "limit-unknown";
  const codex = isObject(limits.rateLimitsByLimitId) && isObject(limits.rateLimitsByLimitId.codex) ? limits.rateLimitsByLimitId.codex : limits.rateLimits;
  if (!isObject(codex) || codex.spendControlReached === true) return "limit-reached";
  if (limits.ordinaryUsageAllowed === true && codex.rateLimitReachedType === null) return;
  if (credits && codex.spendControlReached === false && isObject(codex.credits) && codex.credits.hasCredits === true) return;
  return limits.ordinaryUsageAllowed !== true ? "limit-ordinary-usage" : "limit-reached";
}

/**
 * Pilot tasks start only with headroom in every reported included-usage window, so a task is unlikely to run past the
 * plan. Returns the refusal reason, or undefined.
 */
export const PILOT_USAGE_CEILING = 90;
export function pilotUsageRefusal(limits: unknown) {
  const codex =
    isObject(limits) && isObject(limits.rateLimitsByLimitId) && isObject(limits.rateLimitsByLimitId.codex)
      ? limits.rateLimitsByLimitId.codex
      : isObject(limits)
        ? limits.rateLimits
        : undefined;
  if (!isObject(codex) || !isObject(codex.primary)) return "limit-headroom";
  for (const window of [codex.primary, codex.secondary])
    if (window !== null && window !== undefined && (!isObject(window) || typeof window.usedPercent !== "number" || !(window.usedPercent < PILOT_USAGE_CEILING)))
      return "limit-headroom";
}

/** The purchased-credit balance as reported, or null. Pilot runs compare it before and after every task. */
export function creditBalance(limits: unknown): string | null {
  const codex =
    isObject(limits) && isObject(limits.rateLimitsByLimitId) && isObject(limits.rateLimitsByLimitId.codex)
      ? limits.rateLimitsByLimitId.codex
      : isObject(limits)
        ? limits.rateLimits
        : undefined;
  return isObject(codex) && isObject(codex.credits) && typeof codex.credits.balance === "string" ? codex.credits.balance : null;
}

const refused = () => Error("Codex task launch unavailable.");
const ALLOWED_ITEMS = new Set(["userMessage", "agentMessage", "reasoning", "dynamicToolCall"]);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const samePath = (reported: unknown, expected: string) => {
  const real = canonicalPath(expected);
  return real !== null && canonicalPath(reported) === real;
};

/** Content-free: the protocol phase and the failed predicate. */
export class CodexTaskProtocolRefusal extends Error {
  readonly phase: string;
  readonly reason: string;
  constructor(phase: string, reason: string) {
    super("Codex task protocol refused.");
    this.phase = phase;
    this.reason = reason;
  }
}

interface ThreadExpectation {
  home: string;
  workspace: string;
  version: string;
  model: string;
  provider: string;
  tools: readonly string[];
}

/**
 * The app-server protocol for one task: initialize, one ephemeral thread with the exact surface, one turn, then
 * completion. Tool calls must name this thread, this turn, a fresh call and a declared tool.
 */
export class CodexTaskThread {
  private phase: "initialize" | "thread" | "turn" | "running" | "completed" | "refused" = "initialize";
  threadId?: string;
  turnId?: string;
  answer?: string;
  private readonly calls = new Set<string>();

  private readonly expect: ThreadExpectation;
  constructor(expect: ThreadExpectation) {
    this.expect = expect;
  }

  get completed() {
    return this.phase === "completed";
  }

  private refuse(reason: string): never {
    const phase = this.phase;
    this.phase = "refused";
    throw new CodexTaskProtocolRefusal(phase, reason);
  }

  initialized(result: unknown) {
    if (this.phase !== "initialize") this.refuse("order");
    if (!isObject(result) || !samePath(result.codexHome, this.expect.home)) this.refuse("init-home");
    if (result.platformFamily !== "windows") this.refuse("init-platform");
    if (typeof result.userAgent !== "string" || !result.userAgent.includes(`/${this.expect.version} `)) this.refuse("init-build");
    this.phase = "thread";
  }

  threadStarted(result: unknown): string {
    if (this.phase !== "thread") this.refuse("order");
    const thread = isObject(result) && isObject(result.thread) ? result.thread : undefined;
    if (!isObject(result) || !thread || typeof thread.id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(thread.id))
      this.refuse("thread-id");
    if (thread.ephemeral !== true || thread.cliVersion !== this.expect.version) this.refuse("thread-build");
    if (result.model !== this.expect.model || result.modelProvider !== this.expect.provider) this.refuse("thread-model");
    if (!samePath(result.cwd, this.expect.workspace)) this.refuse("thread-workspace");
    if (!Array.isArray(result.instructionSources) || result.instructionSources.length) this.refuse("thread-instructions");
    if (!Array.isArray(thread.environments) || thread.environments.length) this.refuse("thread-environments");
    if (result.approvalPolicy !== "never" || !isObject(result.sandbox) || result.sandbox.type !== "readOnly") this.refuse("thread-permission");
    this.threadId = thread.id;
    this.phase = "turn";
    return thread.id;
  }

  turnStarted(result: unknown): string {
    if (this.phase !== "turn") this.refuse("order");
    const turn = isObject(result) && isObject(result.turn) ? result.turn : undefined;
    if (!turn || typeof turn.id !== "string" || !turn.id || turn.status !== "inProgress") this.refuse("turn-id");
    this.turnId = turn.id;
    this.phase = "running";
    return turn.id;
  }

  /** Returns true once the turn has completed with an answer. Status and usage updates after that are ignored. */
  notification(method: unknown, params: unknown): boolean {
    if (this.phase === "completed") return false;
    if (this.phase === "refused") this.refuse("after-end");
    if (typeof method !== "string") this.refuse("notification");
    if (method === "error") this.refuse("error");
    const effect = method === "item/started" || method === "item/completed" || method === "turn/started" || method === "turn/completed";
    if (!isObject(params)) {
      if (effect) this.refuse("foreign-thread");
      return false;
    }
    // Effect-bearing notifications must name the bound thread; others may only name it.
    if (effect ? params.threadId !== this.threadId || this.threadId === undefined : typeof params.threadId === "string" && params.threadId !== this.threadId)
      this.refuse("foreign-thread");
    if (method === "item/started" || method === "item/completed") {
      if (this.phase !== "running" || params.turnId !== this.turnId) this.refuse("item-turn");
      this.checkItem(params.item);
      return false;
    }
    if (method === "turn/started" || method === "turn/completed") {
      const turn = params.turn;
      if (!isObject(turn) || (this.turnId !== undefined && turn.id !== this.turnId)) this.refuse("foreign-turn");
      if (method === "turn/started") return false;
      if (this.phase !== "running") this.refuse("order");
      if (turn.status !== "completed" || !Array.isArray(turn.items)) this.refuse("turn-status");
      // The final item list is checked like the notifications, even for items that were never announced.
      for (const item of turn.items) this.checkItem(item);
      const messages = turn.items.filter((i) => isObject(i) && i.type === "agentMessage" && typeof i.text === "string");
      const last = messages.at(-1) as { text: string } | undefined;
      if (!last) this.refuse("no-answer");
      this.answer = last.text;
      this.phase = "completed";
      return true;
    }
    return false;
  }

  private checkItem(item: unknown) {
    if (!isObject(item) || typeof item.type !== "string" || !ALLOWED_ITEMS.has(item.type)) this.refuse("item-type");
    if (item.type === "dynamicToolCall" && (item.namespace !== null || typeof item.tool !== "string" || !this.expect.tools.includes(item.tool)))
      this.refuse("item-tool");
  }

  /** The declared operation this call names. Anything else ends the task. */
  toolCall(params: unknown): string {
    if (this.phase !== "running") this.refuse("order");
    if (!isObject(params) || params.threadId !== this.threadId) this.refuse("foreign-thread");
    if (params.turnId !== this.turnId) this.refuse("foreign-turn");
    if (params.namespace !== null || typeof params.tool !== "string" || !this.expect.tools.includes(params.tool)) this.refuse("tool");
    if (typeof params.callId !== "string" || !params.callId || params.callId.length > 200 || this.calls.has(params.callId)) this.refuse("call-id");
    if (!isObject(params.arguments)) this.refuse("arguments");
    this.calls.add(params.callId);
    return params.tool;
  }
}

/** A stable request key per call, in the store's UUID form, so a duplicate delivery can't file twice. */
export function codexCallKey(binding: string, turn: string, call: string) {
  const h = sha(`${binding}\0${turn}\0${call}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${"89ab"[Number.parseInt(h[16], 16) & 3]}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export interface CodexTaskHost {
  /** Generated loopback only. No automatic upgrade from a trusted legacy profile. */
  toolSurface?: CodexToolSurface;
  store: ClaudeTaskReads;
  profile: string;
  /** Generated-data harness: the loopback Responses endpoint, `http://127.0.0.1:<port>/v1`. */
  modelUrl?: string;
  /** The genuine recipient: the owner's ChatGPT sign-in in the dedicated home. Exclusive with modelUrl. */
  subscription?: boolean;
  /** Owner-approved only: the subscription task may draw on purchased credits when included usage is exhausted. */
  credits?: boolean;
  observations?: boolean;
  /** Pilot runner only: this task's frozen case packet, and the memory tools its role adds. */
  pilot?: { packet: CasePacket; memory: PilotMemory };
  checkpoint?(stage: string): void;
  /** The generated qualification harness correlates expected refusals with their own negative controls. */
  onProtocolRefusal?(error: CodexTaskProtocolRefusal): void;
  /**
   * Pilot subscription tasks: the purchased-credit balance at preflight and after the answer. Returning false at
   * preflight refuses the task before any turn starts.
   */
  credit?(when: "before" | "after", balance: string | null): boolean | undefined;
}

/** Launches one Codex task per pilot run. Refused unless the host names the profile of its recipient. */
export function createCodexTaskLauncher(host: CodexTaskHost) {
  const pilot = host.pilot;
  const observe = pilot ? pilot.memory === "observe" : host.observations === true;
  const ops: readonly MemoryOperation[] = pilot ? pilotMemory(pilot.memory) : operations(observe);
  const caseOps: readonly CaseOperation[] = pilot ? CASE_OPERATIONS : [];
  const subscription = host.subscription === true;
  if (subscription === (host.modelUrl !== undefined) || (host.credits === true && !subscription)) throw refused();
  if (pilot && host.observations !== undefined) throw refused();
  // The pushed packet reaches a subscription recipient only from the genuine acceptance runner, on generated data, and
  // that runner runs only the push profile.
  const pushes = pilot?.memory === "reference";
  if (subscription && pilot && pushes !== genuineDeliveryRunner()) throw refused();
  // Delivery runs on included usage only: purchased credits are never available to it.
  if (pushes && host.credits === true) throw refused();
  // Outside the pilot, genuine evidence covers subscription reads only. Pilot capabilities come from the registry.
  if (!pilot && subscription && observe) throw refused();
  const surface = host.toolSurface === undefined ? "legacy" : host.toolSurface;
  if (subscription && surface !== "legacy") throw refused();
  const expected = pilot
    ? codexPilotProfile(pilot.memory, subscription, surface)
    : subscription
      ? codexSubscriptionProfile(observe)
      : codexLoopbackProfile(observe, surface);
  if (host.profile !== expected) throw refused();
  const model = subscription ? CODEX_SUBSCRIPTION_MODEL : CODEX_LOOPBACK_MODEL;
  const recipient = subscription
    ? [`model="${CODEX_SUBSCRIPTION_MODEL}"`, 'model_reasoning_effort="low"', 'forced_login_method="chatgpt"', 'cli_auth_credentials_store="file"']
    : loopbackConfig(host.modelUrl as string);
  const config = [...recipient, ...CODEX_DISABLED_BUILTINS];
  const byName = new Map<string, MemoryOperation>(ops.map((o) => [o.name, o]));
  const caseByName = new Map<string, CaseOperation>(caseOps.map((o) => [o.name, o]));
  const declared = [...caseOps, ...ops];

  return async (task: ClaudeReadTask): Promise<string> => {
    if (task.profile !== expected || host.profile !== expected || task.signal.aborted || Date.now() >= task.expiresAt || typeof task.prompt !== "string")
      throw refused();
    const { exe, build, current } = await qualifiedCodexExecutable(subscription ? QUALIFIED_CODEX_SUBSCRIPTION_BUILDS : QUALIFIED_CODEX_BUILDS);
    if ((build.toolSurface ?? "legacy") !== surface) throw refused();
    // The genuine pilot smoke qualifies the pilot capabilities, including subscription observations, for this build.
    const qualifying = pilot && subscription && pilotQualifying();
    if (!qualifying && (!build.profiles.includes(observe ? "observe" : "read") || (pilot && subscription && !build.profiles.includes("pilot"))))
      throw refused();
    const root = await realpath(tmpdir());
    const prefix = "ac-codex-task-";
    const dir = await mkdtemp(join(root, prefix));
    const workspace = join(dir, "workspace");
    const temp = join(dir, "temp");
    for (const d of [workspace, temp, join(dir, "local"), join(dir, "roaming")]) await mkdir(d);
    let home = join(dir, "home");
    if (subscription) {
      // The dedicated home holds only the owner's sign-in and Codex's own state. A config file or instructions
      // there would change the surface, so either refuses the task.
      home = await realpath(codexSubscriptionHome()).catch(() => "");
      const present = home ? await readdir(home).catch(() => null) : null;
      if (!present || present.some((n) => /^(config\.toml|agents(\.override)?\.md)$/i.test(n))) {
        await rm(dir, { recursive: true, force: true });
        throw refused();
      }
    } else await mkdir(home);
    const thread = new CodexTaskThread({
      home,
      workspace,
      version: build.version,
      model,
      provider: subscription ? SUBSCRIPTION_PROVIDER : LOOPBACK_PROVIDER,
      tools: declared.map((o) => o.name),
    });
    const system = process.env.SystemRoot ?? "C:\\Windows";
    if (!current() || task.signal.aborted || Date.now() >= task.expiresAt) {
      await rm(dir, { recursive: true, force: true });
      throw refused();
    }
    const child = spawn(exe, ["app-server", ...config.flatMap((c) => ["-c", c])], {
      cwd: workspace,
      windowsHide: true,
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        SystemRoot: system,
        PATH: join(system, "System32"),
        CODEX_HOME: home,
        USERPROFILE: dir,
        HOME: dir,
        TEMP: temp,
        TMP: temp,
        LOCALAPPDATA: join(dir, "local"),
        APPDATA: join(dir, "roaming"),
        ...(!subscription && { [LOOPBACK_KEY]: "generated" }),
      },
    });
    const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
    child.once("error", () => fail(refused()));
    const binding = randomUUID();
    const caller = { unit: task.unit, audience: task.audience, profile: expected };
    let bound = false;
    let finished = false;
    let failure: Error | undefined;
    const done = Promise.withResolvers<void>();
    done.promise.catch(() => {});
    const fail = (error: Error) => {
      failure ??= error;
      done.reject(failure);
    };
    const live = () => !failure && child.exitCode === null && !task.signal.aborted && Date.now() < task.expiresAt;
    // After a clean finish the engine itself stopped the server, so delivery depends on how the task ended.
    const deliveryAllowed = () => (finished ? !failure && !task.signal.aborted && Date.now() < task.expiresAt : bound && live());
    const pending = new Map<number, (message: Record<string, unknown>) => void>();
    let nextId = 0;
    const write = (message: unknown) => {
      if (child.stdin.writable) child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    const request = (method: string, params: unknown) =>
      new Promise<unknown>((resolve, reject) => {
        const id = ++nextId;
        pending.set(id, (reply) => (isObject(reply) && "result" in reply && !("error" in reply) ? resolve(reply.result) : reject(refused())));
        write({ id, method, params });
        done.promise.catch(reject);
      });

    function serve(id: unknown, method: unknown, params: unknown) {
      if (method !== "item/tool/call") {
        write({ id, error: { code: -32601, message: "Unavailable." } });
        return fail(new CodexTaskProtocolRefusal("request", "request-method"));
      }
      let name: string;
      try {
        name = thread.toolCall(params);
      } catch (error) {
        write({ id, error: { code: -32602, message: "Unavailable." } });
        return fail(error as Error);
      }
      const p = params as { arguments: Record<string, unknown>; callId: string };
      const current = () => bound && live();
      const caseOp = caseByName.get(name);
      let result: unknown;
      if (caseOp && pilot) {
        // Case files are read-only and belong to this task alone; they need only a live binding.
        host.checkpoint?.(`call:${caseOp.name}`);
        result = current() && caseOp.accepts(p.arguments) ? caseOp.run(pilot.packet, p.arguments) : null;
      } else {
        const op = byName.get(name) as MemoryOperation;
        host.checkpoint?.(`call:${op.operation}`);
        result =
          current() && op.accepts(p.arguments)
            ? op.run(host.store, caller, p.arguments, codexCallKey(binding, thread.turnId as string, p.callId), current)
            : host.store.deny(op.operation, caller);
      }
      // A read by reference is sent as the meter counts it; the qualified tools keep their compact form.
      const text =
        result !== null && result !== undefined && byName.get(name)?.operation === "reference"
          ? toolResultText(result)
          : JSON.stringify(result ?? { error: "Memory is unavailable for this call." });
      write({
        id,
        result: {
          contentItems: [{ type: "inputText", text }],
          success: result !== null && result !== undefined,
        },
      });
    }

    const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
    lines.on("line", (line) => {
      if (failure) return;
      let message: unknown;
      try {
        message = line.length <= 4_000_000 ? JSON.parse(line) : undefined;
      } catch {}
      if (!isObject(message)) return fail(new CodexTaskProtocolRefusal("stream", "json"));
      try {
        if (typeof message.id === "number" && !("method" in message)) {
          const settle = pending.get(message.id);
          pending.delete(message.id);
          if (!settle) return fail(new CodexTaskProtocolRefusal("stream", "reply-id"));
          return settle(message);
        }
        if ("id" in message) return serve(message.id, message.method, message.params);
        if (thread.notification(message.method, message.params)) done.resolve();
      } catch (error) {
        fail(error as Error);
      }
    });
    const stop = () => fail(refused());
    task.signal.addEventListener("abort", stop, { once: true });
    const deadline = setTimeout(stop, Math.max(0, task.expiresAt - Date.now()));
    const exitedEarly = () => fail(refused());
    child.once("close", exitedEarly);

    try {
      host.checkpoint?.("spawned");
      thread.initialized(await request("initialize", { clientInfo: { name: "agent-connector", version: "0.1.0" }, capabilities: { experimentalApi: true } }));
      write({ method: "initialized" });
      if (subscription) {
        const limits = await request("account/rateLimits/read", undefined);
        const reason =
          codexSubscriptionRefusal(await request("account/read", { refreshToken: false }), limits, host.credits === true) ??
          // On owner-approved credits, the preflight above still refuses once they run out or spend control is reached.
          (pilot && host.credits !== true ? pilotUsageRefusal(limits) : undefined);
        // The runner may refuse the task here, before any turn, when it cannot verify the balance.
        const accepted = pilot ? host.credit?.("before", creditBalance(limits)) !== false : true;
        if (reason) throw new CodexTaskProtocolRefusal("preflight", reason);
        if (!accepted) throw new CodexTaskProtocolRefusal("preflight", "credit-unverified");
      }
      const threadId = thread.threadStarted(
        await request("thread/start", {
          cwd: workspace,
          ephemeral: true,
          sandbox: "read-only",
          approvalPolicy: "never",
          environments: [],
          model,
          dynamicTools: declared.map((o) => ({ name: o.name, description: o.description, inputSchema: o.inputSchema })),
        }),
      );
      bound = true;
      task.ready(binding, deliveryAllowed);
      host.checkpoint?.("bound");
      const prompt = { type: "text", text: task.prompt, text_elements: [] };
      if (pushes) {
        // The grant is live: the engine releases the unit's one packet through the same checks as a tool call, under
        // a key reserved for the push (no turn exists yet). A refusal sends nothing, and the attempt is on record.
        const key = codexCallKey(binding, "context-push", "context");
        host.checkpoint?.("call:context");
        // The store enforces the grant's delivery, and records any refusal with the grant's state, so a refused push is
        // never mistaken for one that wasn't attempted.
        const packet = host.store.context(caller, key, () => bound && live(), "adapter");
        if (!packet) throw new CodexTaskProtocolRefusal("push", "context-refused");
        const attempt = host.store.contextAttempt(caller.unit, key);
        const revisions = packet.entries.map((e) => e.revision);
        let handed = false;
        try {
          host.checkpoint?.("released");
          const input = [{ type: "text", text: contextText(packet, "push"), text_elements: [] }, prompt];
          // Released is not sent: if the store's grant was revoked or ended, or the task lapsed meanwhile, nothing is
          // written and the delivery stays unknown. The store's checks can block, so the task's own deadline is sampled
          // last, with nothing but the synchronous write after it.
          if (!(bound && host.store.unitLive(caller.unit) && live())) throw new CodexTaskProtocolRefusal("push", "lapsed");
          // One user turn: the framed packet, exactly as measured, then the owner's prompt as its own item. Handed
          // only once the correlated reply is accepted; a lost or malformed reply leaves it unknown. Never retried.
          thread.turnStarted(await request("turn/start", { threadId, input }));
          handed = true;
        } finally {
          host.store.contextTransport(caller.unit, key, attempt, handed ? "handed" : "unknown", handed ? revisions : []);
        }
      } else thread.turnStarted(await request("turn/start", { threadId, input: [prompt] }));
      await done.promise;
      if (!thread.completed || !live()) throw refused();
      host.checkpoint?.("result");
      const answer = thread.answer as string;
      if (pilot && subscription) {
        // An unreadable balance is reported as null; the runner then treats the task's usage as unverified.
        const after = await request("account/rateLimits/read", undefined).then(creditBalance, () => null);
        host.credit?.("after", after);
      }
      await teardown(true);
      return answer;
    } catch (error) {
      // Before any cleanup: when the failure was seen decides whether the deadline caused it.
      task.failing?.();
      if (error instanceof ClaudeTaskTeardownError) throw error;
      const capture = subscription ? undefined : host.onProtocolRefusal;
      if (!capture && error instanceof CodexTaskProtocolRefusal) console.log(`[codex-task] protocol refusal: ${error.phase} ${error.reason}`);
      // A teardown failure takes precedence. No diagnostic callback can interrupt cleanup.
      await teardown();
      if (error instanceof CodexTaskProtocolRefusal) capture?.(error);
      throw refused();
    }

    async function teardown(clean = false) {
      child.off("close", exitedEarly);
      bound = false;
      finished = clean && !failure;
      clearTimeout(deadline);
      task.signal.removeEventListener("abort", stop);
      lines.close();
      await releaseCodexTask({ pid: child.pid, exited: child.exitCode !== null || child.signalCode !== null, closed, dir, root, prefix });
    }
  };
}

/**
 * Stops the server's process tree and only then removes the task's scratch folder. If the tree can't be confirmed
 * stopped, or the folder isn't the one this task created, the scratch is kept and teardown fails: the pilot then
 * refuses further tasks, and no answer is released.
 *
 * A server that has already exited is never killed: its PID no longer proves ownership, because Windows may have
 * reassigned it. Its descendants can't be confirmed stopped either, so teardown fails closed.
 */
export async function releaseCodexTask(task: {
  pid: number | undefined;
  /** The server's exit was already observed (exit code or signal). */
  exited: boolean;
  closed: Promise<unknown>;
  dir: string;
  root: string;
  prefix: string;
  stop?: typeof stopTree;
}) {
  const stopped = task.pid !== undefined && !task.exited && (await (task.stop ?? stopTree)(task.pid, task.closed));
  const target = await realpath(task.dir).catch(() => undefined);
  if (!stopped || target !== task.dir || dirname(task.dir) !== task.root || !basename(task.dir).startsWith(task.prefix)) throw new ClaudeTaskTeardownError();
  try {
    await rm(task.dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
  } catch {
    throw new ClaudeTaskTeardownError();
  }
}
