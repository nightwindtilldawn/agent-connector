// Native ACP capabilities for one owner-launched Grok Build session.
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import type { Requests } from "../../requests.ts";
import { GROK_MANAGED_TOOLS, managedRelay } from "./grok-acp-relay.ts";
import type { ConversationItem } from "../../agents/types.ts";
import type { StopStatus } from "../integration.ts";
import type { Db } from "../../db.ts";
import type { AgentIntegration, Delivery, Eligibility, SessionInfo } from "../integration.ts";
import { canonicalPath } from "../projects.ts";
import { addPlanReport, PLAN_LIMITS, planArguments } from "../../plan-reports.ts";

import { Journal } from "../journal.ts";
import type { Principal } from "../principal.ts";
import { type PremiumCheck, PREPAID_REASON } from "../../grok-prepaid.ts";

const AGENT = "grok-acp";
const FRAME_LIMIT = 256 * 1024;
const RECENT_RECEIPTS = 128;
const CLOSED = "The managed Grok session is closed.";
const BUSY = "The managed Grok session is in a turn.";
/** How long an approval card may wait for the owner before the agent is told it was declined. */
const OWNER_DECISION_MS = 10 * 60_000;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

interface Pending {
  id: number;
  timer: ReturnType<typeof setTimeout>;
  deadline: number;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
}

/** One ACP client on the private pipes of one child. The caller owns the process and its teardown. */
class AcpPipe {
  private nextId = 0;
  private pending?: Pending;
  private frame = Buffer.alloc(0);
  private closed = false;
  onNotice?: (method: string, params: unknown) => void;
  onPermission?: (params: unknown, answer: (result: object) => void) => boolean;
  onClosed?: () => void;
  private readonly input: Writable;

  constructor(input: Writable, output: Readable) {
    this.input = input;
    output.on("data", (chunk: Buffer) => {
      if (this.closed) return;
      for (let start = 0; start < chunk.length && !this.closed; ) {
        const newline = chunk.indexOf(10, start);
        const part = chunk.subarray(start, newline < 0 ? chunk.length : newline);
        if (this.frame.length + part.length > FRAME_LIMIT) {
          this.close();
          return;
        }
        this.frame = Buffer.concat([this.frame, part]);
        if (newline < 0) break;
        const frame = this.frame;
        this.frame = Buffer.alloc(0);
        try {
          this.receive(JSON.parse(frame.toString("utf8")));
        } catch {
          this.close();
        }
        start = newline + 1;
      }
    });
    output.once("end", () => this.close());
    output.once("close", () => this.close());
    output.on("error", () => this.close());
    input.once("close", () => this.close());
    input.on("error", () => this.close());
  }

  get open() {
    return !this.closed;
  }

  get waiting() {
    return this.pending !== undefined;
  }

  call(method: string, params: object, timeoutMs: number): Promise<unknown> {
    if (this.closed || this.pending) return Promise.reject(new Error("The ACP pipe is unavailable."));
    return new Promise((resolve, reject) => {
      const id = ++this.nextId;
      const timer = setTimeout(() => this.close(), timeoutMs);
      this.pending = { id, timer, deadline: Date.now() + timeoutMs, resolve, reject };
      this.write({ id, method, params });
    });
  }

  /** Give a supervised owner decision its own bounded wait, preserving the remaining execution budget. */
  waitForOwner(until: number) {
    const pending = this.pending;
    if (!pending) return;
    const now = Date.now();
    const remaining = pending.deadline - now;
    if (remaining <= 0 || until <= now) return;
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => this.close(), until - now);
    return () => {
      if (this.pending !== pending) return;
      clearTimeout(pending.timer);
      pending.deadline = Date.now() + remaining;
      pending.timer = setTimeout(() => this.close(), remaining);
    };
  }

  cancel(sessionId: string) {
    if (this.open && this.waiting) this.write({ method: "session/cancel", params: { sessionId } });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.onClosed?.();
    const pending = this.takePending();
    pending?.reject(new Error("The ACP pipe closed before a valid response."));
  }

  private takePending() {
    const pending = this.pending;
    if (pending) clearTimeout(pending.timer);
    this.pending = undefined;
    return pending;
  }

  private write(fields: object) {
    try {
      this.input.write(JSON.stringify({ jsonrpc: "2.0", ...fields }) + "\n", (error) => {
        if (error) this.close();
      });
    } catch {
      this.close();
    }
  }

  private receive(value: unknown) {
    const message = object(value);
    if (!message || message.jsonrpc !== "2.0") return this.close();
    const { id, method, params, result } = message;
    if (typeof method === "string") {
      if (id === undefined) {
        this.onNotice?.(method, params);
      } else if (typeof id === "string" || (typeof id === "number" && Number.isSafeInteger(id))) {
        if (method === "session/request_permission") {
          const answer = (result: object) => {
            if (this.open) this.write({ id, result });
          };
          if (!this.onPermission?.(params, answer)) answer({ outcome: { outcome: "cancelled" } });
        } else this.write({ id, error: { code: -32601, message: "Host method unavailable" } });
      } else {
        this.close();
      }
      return;
    }
    if (id !== this.pending?.id || !this.pending || "result" in message === "error" in message) return this.close();
    const pending = this.takePending()!;
    if ("error" in message) pending.reject(new Error("The ACP agent refused the request."));
    else pending.resolve(result);
  }
}

/** Receives journaled messages in one host-created session. The provider's session ID never serves as a Connector identity. */
export async function managedGrokSession(options: {
  input: Writable;
  output: Readable;
  workspace: string;
  db: Db;
  turnTimeoutMs?: number;
  ownerDecisionMs?: number;
  requests?: Requests;
  relay?: { child: ChildProcessWithoutNullStreams; dataDir: string };
  register?: (integration: AgentIntegration) => void;
  expectedModel?: string;
  beforeTurn?: () => Promise<PremiumCheck>;
  changed?: () => void;
  disconnected?: () => void;
}): Promise<{ integration: AgentIntegration; close: () => void }> {
  const workspace = isAbsolute(options.workspace) && canonicalPath(options.workspace);
  if (!workspace) throw new Error("A managed Grok session needs an existing absolute workspace.");
  const pipe = new AcpPipe(options.input, options.output);
  let remoteId: string | undefined;
  const info: SessionInfo = { agent: AGENT, sessionId: randomUUID(), title: "Managed Grok", workspace };
  if (options.relay && (options.input !== options.relay.child.stdin || options.output !== options.relay.child.stdout || !isAbsolute(options.relay.dataDir))) {
    pipe.close();
    throw new Error("Managed messaging needs the launched child's private pipes and an absolute engine directory.");
  }
  const live = () => pipe.open && remoteId !== undefined;
  const relay = options.relay && managedRelay(options.relay.child, options.relay.dataDir, info, live);
  const receipts = new Set<string>();
  let active: { messageId: string; promptId: string; ownerWaitUntil?: number } | undefined;
  let plans = 0;
  const started = Date.now();
  let updated = started;
  const transcript: ConversationItem[] = [];
  let stop: { id: string; status: StopStatus } | undefined;
  const changed = () => {
    updated = Date.now();
    options.changed?.();
  };
  function append(item: ConversationItem) {
    transcript.push(item);
    if (transcript.length > 100) transcript.shift();
    changed();
  }

  function remember(messageId: string) {
    receipts.add(messageId);
    if (receipts.size > RECENT_RECEIPTS) receipts.delete(receipts.values().next().value!);
  }

  pipe.onNotice = (method, raw) => {
    const params = object(raw);
    if (!active || !pipe.waiting || !params || params.sessionId !== remoteId) return;
    if (method === "_x.ai/queue/changed" && params.runningKind === "prompt" && params.runningPromptId === active.promptId) {
      remember(active.messageId);
      return;
    }
    if (method !== "session/update" || object(params._meta)?.promptId !== active.promptId) return;
    const update = object(params.update);
    if (update?.sessionUpdate === "agent_message_chunk") {
      const content = object(update.content);
      if (content?.type !== "text" || typeof content.text !== "string") return;
      const id = "answer:" + active.promptId;
      const last = transcript.at(-1);
      if (last?.id !== id) append({ id, role: "assistant", at: Date.now(), text: content.text.slice(0, 32000) });
      else if ((last.text?.length ?? 0) < 32000) {
        last.text = (last.text + content.text).slice(0, 32000);
        changed();
      }
      return;
    }
    if (update?.sessionUpdate !== "plan" || !Array.isArray(update.entries) || update.entries.length > PLAN_LIMITS.steps) return;
    const plan = planArguments({
      plan: update.entries.map((raw) => {
        const entry = object(raw);
        return { step: entry?.content, status: entry?.status };
      }),
    });
    if (plan.ok && addPlanReport(options.db, AGENT + ":" + info.sessionId, "acp:" + ++plans, plan.steps).ok) changed();
  };

  let permission: string | undefined;
  let resumeExecution: (() => void) | undefined;
  let decisionTimer: ReturnType<typeof setTimeout> | undefined;
  const resume = () => {
    clearTimeout(decisionTimer);
    decisionTimer = undefined;
    resumeExecution?.();
    resumeExecution = undefined;
  };
  const withdraw = () => {
    resume();
    if (permission) options.requests?.withdraw(permission);
    permission = undefined;
  };
  pipe.onClosed = () => {
    withdraw();
    if (stop?.status.state === "waiting") stop.status = { state: "refused", reason: CLOSED };
    changed();
    options.disconnected?.();
  };
  pipe.onPermission = (raw, answer) => {
    const params = object(raw);
    const call = object(params?.toolCall);
    if (
      !active ||
      !pipe.waiting ||
      !options.requests ||
      permission ||
      !params ||
      params.sessionId !== remoteId ||
      (object(params._meta)?.promptId !== undefined && object(params._meta)?.promptId !== active.promptId) ||
      typeof call?.title !== "string" ||
      !call.title.trim() ||
      !Array.isArray(params.options)
    )
      return false;
    const choices = params.options.map(object);
    const once = choices.filter((v) => v?.kind === "allow_once");
    if (once.length !== 1 || typeof once[0]?.optionId !== "string" || choices.filter((v) => v?.optionId === once[0]?.optionId).length !== 1) return false;
    const optionId = once[0].optionId;
    const promptId = active.promptId;
    if (call.rawInput === undefined && call.content === undefined) return false;
    const detail = JSON.stringify(call.rawInput ?? call.content ?? {});
    if (detail.length > 8000 || call.title.length > 256) return false;
    // The turn's time limit bounds the agent's work, not the owner's decision. It stops while a card waits and the
    // rest of it resumes with the answer. A card nobody answers is withdrawn and the agent is told it was declined,
    // so the session stays usable. A supervised confirmation keeps its own, earlier deadline.
    const ownerWaitUntil = active.ownerWaitUntil;
    const decisionMs = options.ownerDecisionMs ?? OWNER_DECISION_MS;
    resumeExecution = pipe.waitForOwner(ownerWaitUntil ?? Date.now() + decisionMs + 5000);
    const requests = options.requests;
    const card = requests.add(
      AGENT,
      {
        kind: "permission",
        sessionId: info.sessionId,
        cwd: workspace,
        toolName: call.title,
        summary: call.title,
        detail,
        input: {},
        suggestions: [],
        questions: [],
      },
      (response) => {
        permission = undefined;
        resume();
        if (ownerWaitUntil !== undefined && Date.now() >= ownerWaitUntil) {
          pipe.close();
          return;
        }
        if (!pipe.waiting || active?.promptId !== promptId) return;
        answer(response ?? { outcome: { outcome: "cancelled" } });
      },
      (_request, decision) =>
        decision.kind === "allow"
          ? { outcome: { outcome: "selected", optionId } }
          : decision.kind === "deny"
            ? { outcome: { outcome: "cancelled" } }
            : undefined,
    );
    permission = card;
    if (ownerWaitUntil === undefined)
      decisionTimer = setTimeout(() => {
        if (permission === card) requests.settle(card);
      }, decisionMs);
    return true;
  };

  const matches = (id: string) => live() && id === info.sessionId;
  // Discovery is synchronous. Refresh its status on demand, and always run a fresh check for dispatch.
  const checking = "Checking Grok Premium availability.";
  let premiumReason: PremiumCheck;
  let usedConfirmation = false;
  const journal = new Journal(options.db);
  function refusal(check: PremiumCheck, request?: { from: Principal; text?: unknown }) {
    if (typeof check !== "object") return check;
    const from = request?.from;
    return !usedConfirmation &&
      Date.now() < check.expiresAt &&
      from?.kind === "agent-session" &&
      from.agent === "codex" &&
      from.sessionId === check.codexSession &&
      (request?.text === undefined || request?.text === check.text)
      ? undefined
      : PREPAID_REASON;
  }
  let statusUntil = 0;
  let latestCheck: Promise<PremiumCheck> | undefined;
  async function checkPremium() {
    const pending = Promise.resolve()
      .then(() => options.beforeTurn?.())
      .catch(() => "Grok Premium usage could not be checked.");
    latestCheck = pending;
    const reason = await pending;
    if (latestCheck === pending) {
      latestCheck = undefined;
      premiumReason = reason;
      statusUntil = Date.now() + 60_000;
      if (live()) options.changed?.();
    }
    return reason;
  }
  function readiness(request?: { from: Principal; text?: unknown }) {
    if (!options.beforeTurn) return undefined;
    if (Date.now() < statusUntil) return refusal(premiumReason, request);
    if (!latestCheck) void checkPremium();
    return statusUntil === 0 ? checking : refusal(premiumReason, request);
  }
  const availability: Delivery["availability"] = (id, request) => {
    const reason = !matches(id) ? CLOSED : active ? BUSY : readiness(request);
    return reason ? { ok: false, reason } : { ok: true, needsWake: false };
  };

  const delivery: Delivery = {
    availability,
    deferReply: (id) => matches(id) && !!active && !readiness(),
    async dispatch(id, message) {
      if (!matches(id)) return { state: "refused", reason: CLOSED };
      if (active) return { state: "refused", reason: BUSY };
      active = { messageId: message.id, promptId: randomUUID() };
      if (options.beforeTurn) {
        const check = await checkPremium();
        let reason: string | undefined;
        if (typeof check === "object") {
          const accepted = journal.get(message.id);
          reason =
            accepted?.state === "accepted" &&
            accepted.to.agent === AGENT &&
            accepted.to.sessionId === id &&
            accepted.requireReply &&
            !accepted.replyTo &&
            accepted.text === check.text
              ? refusal(check, accepted)
              : PREPAID_REASON;
          if (!reason && live()) {
            usedConfirmation = true;
            active.ownerWaitUntil = check.expiresAt;
          }
        } else reason = check;
        if (reason || !live()) {
          active = undefined;
          options.changed?.();
          return { state: "refused", reason: reason ?? CLOSED };
        }
      }
      append({ id: active.promptId, role: "user", at: Date.now(), text: message.text.slice(0, 32000) });
      const turn = pipe.call(
        "session/prompt",
        {
          sessionId: remoteId,
          _meta: { promptId: active.promptId },
          prompt: [{ type: "text", text: message.text }],
        },
        options.turnTimeoutMs ?? 120_000,
      );
      void turn
        .then(
          (raw) => {
            if (!pipe.open) return;
            const result = object(raw);
            if (result?.stopReason === "end_turn") {
              remember(message.id);
            } else if (result?.stopReason === "cancelled") {
              if (stop?.status.state === "waiting") stop.status = { state: "stopped" };
            } else {
              // Do not reuse a session after an unqualified completion status.
              pipe.close();
            }
          },
          () => pipe.close(),
        )
        .finally(() => {
          withdraw();
          if (stop?.status.state === "waiting") stop.status = { state: "refused", reason: "The turn finished before cancellation." };
          active = undefined;
          changed();
        });
      return { state: "queued", receipt: message.id };
    },
    observe(id, { id: messageId, receipt }) {
      if (id !== info.sessionId || receipt !== messageId) return "unknown";
      if (receipts.has(messageId)) return "observed";
      return pipe.open && active?.messageId === messageId ? "pending" : "unknown";
    },
    turnActive: (id) => (matches(id) ? active !== undefined : "unknown"),
  };

  const integration: AgentIntegration = {
    id: AGENT,
    name: "Managed Grok",
    ...(relay ? { identity: relay.identity, tools: GROK_MANAGED_TOOLS } : {}),
    sessions: {
      eligibility: (id): Eligibility => (matches(id) ? { ok: true, session: { ...info } } : { ok: false, reason: CLOSED }),
      list: () => (live() ? [{ ...info }] : []),
    },
    delivery,
    workbench: {
      list: (limit, id) =>
        !remoteId || limit <= 0 || (id && id !== info.sessionId)
          ? []
          : [
              {
                key: AGENT + ":" + info.sessionId,
                ...info,
                cwd: workspace,
                client: "Grok Build ACP",
                startedAt: started,
                updatedAt: updated,
                state: !live() ? "closed" : permission ? "waiting" : active ? "running" : "idle",
                reachable: live(),
                model: options.expectedModel ?? null,
                tokens: { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, calls: 0, total: 0 },
              },
            ],
      conversation: (id, limit) => (id === info.sessionId ? transcript.slice(-Math.max(1, Math.min(100, limit))).map((i) => ({ ...i })) : null),
      footer: (s) => {
        if (!s.reachable || !live()) return { kind: "offline", title: CLOSED };
        const reason = active ? undefined : readiness();
        return reason ? { kind: "readonly", title: reason } : { kind: "composer" };
      },
    },
    replies: {
      async send(id, text) {
        const messageId = randomUUID();
        const result = await delivery.dispatch(id, { id: messageId, text }, { mayWake: false });
        return result.state === "queued" ? { id: messageId } : { error: result.reason };
      },
      status(id, messageId) {
        if (id !== info.sessionId) return undefined;
        if (receipts.has(messageId)) return { id: messageId, state: "started" };
        if (active?.messageId === messageId) return { id: messageId, state: "waiting" };
        return undefined;
      },
    },
    interrupt: {
      availability: (id) => (matches(id) && pipe.waiting && active ? { ok: true } : { ok: false, reason: "No active Grok turn." }),
      async request(id) {
        if (!matches(id) || !active || !pipe.waiting || !remoteId) return { error: "No active Grok turn." };
        if (stop?.status.state !== "waiting") {
          stop = { id: randomUUID(), status: { state: "waiting" } };
          if (active.ownerWaitUntil !== undefined && permission) options.requests?.settle(permission);
          pipe.cancel(remoteId);
        }
        return { id: stop.id };
      },
      status: (id, request) => (id === info.sessionId && stop?.id === request ? stop.status : undefined),
    },
  };
  try {
    const initialized = object(
      await pipe.call(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "agent-connector", version: "0.1.0" },
          clientCapabilities: {},
        },
        15_000,
      ),
    );
    if (initialized?.protocolVersion !== 1) throw new Error("The ACP agent did not negotiate protocol version 1.");
    // Grok can start its MCP relay during session/new. Discovery needs the declaration now.
    // Identity and eligibility remain closed until session/new succeeds. A closed session retains its workbench transcript.
    options.register?.(integration);
    const opened = object(await pipe.call("session/new", { cwd: workspace, mcpServers: relay ? [relay.server] : [] }, 15_000));
    if (typeof opened?.sessionId !== "string" || !opened.sessionId || opened.sessionId.length > 512) {
      throw new Error("The ACP agent did not return a valid session ID.");
    }
    if (options.expectedModel) {
      const model =
        object(opened.models)?.currentModelId ??
        (Array.isArray(opened.configOptions)
          ? opened.configOptions.map(object).find((v) => v?.id === "model" || v?.category === "model")?.currentValue
          : undefined);
      if (model !== options.expectedModel) throw new Error("The managed session did not confirm the requested model.");
    }
    if (options.beforeTurn) await checkPremium();
    remoteId = opened.sessionId;
  } catch (error) {
    pipe.close();
    throw error;
  }

  return { integration, close: () => pipe.close() };
}
