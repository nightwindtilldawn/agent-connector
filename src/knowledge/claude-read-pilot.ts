import { randomUUID } from "node:crypto";
import type { Db } from "../db.ts";
import type { AccessSubject } from "../messaging/access.ts";
import type { AgentTools } from "../messaging/agent-tools.ts";
import { CLAUDE_MEMORY, type ClaudeMemoryAdmission } from "./claude-admission.ts";
import { EnrollmentError, KnowledgeEnrollment } from "./enrollment.ts";
import { CASE_OPERATIONS, type CasePacket } from "./case-packet.ts";
import { MEMORY_DELIVER_OPERATIONS, MEMORY_DELIVER_REFERENCE_OPERATIONS, MEMORY_OBSERVE_OPERATIONS, MEMORY_READ_OPERATIONS } from "./memory-operations.ts";
import type { ClaudeTaskReads } from "./task-reads.ts";

export const PILOT_TASK_MS = 15 * 60_000;
export const PILOT_AUDIENCE = "748bbf51-0518-4984-bab3-d3f95f47d348";
/** A context unit's byte budget when the launch names none (docs/post-admission-delivery.md). */
export const CONTEXT_DEFAULT_BUDGET = 2048;
/** Put before a context unit's owner prompt: the packet is read first. */
export const CONTEXT_FIRST =
  "Before anything else, call memory_context once, with no arguments. It returns the context Agent Connector selected for this task.";

/** Native process or scratch cleanup failed. Keep that failure visible to the engine's shutdown join. */
export class ClaudeTaskTeardownError extends Error {
  constructor() {
    super("Native Claude task teardown could not be confirmed.");
  }
}

/** The trusted launch adapter owns the process, its profile, and its verified runtime callbacks. No HTTP-supplied configuration. */
export interface ClaudeReadTask {
  unit: string;
  enrollment: string;
  audience: string;
  profile: string;
  workspace: string;
  prompt: string;
  signal: AbortSignal;
  expiresAt: number;
  ready(verifiedSessionId: string, deliveryAllowed: () => boolean): void;
  /** Launchers call this as soon as they decide the task failed, before any cleanup, to fix when it failed. */
  failing?(): void;
}

const unavailable = () => new EnrollmentError("Claude memory is unavailable for this task. Refresh its settings.");
/**
 * The task ended because its own deadline passed, and its teardown was confirmed. It looks like any other refusal to
 * the workbench; the frozen pilot runner uses it to tell a genuine time-limit outcome from a late refusal.
 */
export class ClaudeTaskDeadline extends EnrollmentError {
  constructor() {
    super("Claude memory is unavailable for this task. Refresh its settings.");
  }
}
/**
 * The harness finished, but the unit's grant had ended (revoked or expired) by then, so its answer is withheld. It
 * looks like any other refusal to the workbench; the delivery acceptance check uses it to tell this from other failures.
 */
export class ClaudeTaskGrantEnded extends EnrollmentError {
  constructor() {
    super("Claude memory is unavailable for this task. Refresh its settings.");
  }
}
const id = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const nullableId = (v: unknown): v is string | null => v === null || id(v);

/** Supplied to the owner-authenticated workbench only when a host has a qualified launch profile. */
export class ClaudeReadPilot {
  private readonly enrollment: KnowledgeEnrollment;
  private readonly store: ClaudeTaskReads;
  private readonly profile: string;
  private readonly launch: (task: ClaudeReadTask) => Promise<string>;
  private active: { unit: string; enrollment: string; collection: string; sessionId?: string; abort: AbortController } | null = null;

  private readonly taskMs: number;
  private readonly deploymentCurrent: () => boolean;
  private readonly observations: boolean;
  private closing = false;
  private finished?: Promise<void>;
  private readonly operations?: readonly ("search" | "read" | "propose" | "context" | "reference")[];
  private teardownFailure?: ClaudeTaskTeardownError;

  constructor(
    db: Db,
    store: ClaudeTaskReads,
    profile: string,
    launch: (task: ClaudeReadTask) => Promise<string>,
    taskMs = PILOT_TASK_MS,
    deploymentCurrent = () => true,
    observations = false,
    /** Pilot runner only: this role's exact memory operations, possibly none. Otherwise set by `observe` per task. */
    operations?: readonly ("search" | "read" | "propose" | "context" | "reference")[],
  ) {
    this.enrollment = new KnowledgeEnrollment(db);
    this.store = store;
    this.profile = profile;
    this.launch = launch;
    this.taskMs = taskMs;
    this.deploymentCurrent = deploymentCurrent;
    this.observations = observations;
    this.operations = operations;
  }

  view(enrollment: string | null, items: readonly string[] = []) {
    if ((enrollment !== null && !id(enrollment)) || items.length > 50 || !items.every(id)) throw unavailable();
    return {
      available: true as const,
      ...this.store.view(enrollment ?? undefined, items),
      launchProfile: this.profile,
      taskMs: this.taskMs,
      active: this.active && { unit: this.active.unit, enrollment: this.active.enrollment },
      observations: this.observations,
    };
  }

  cancel(unit: string) {
    if (this.active?.unit === unit) this.active.abort.abort();
    this.store.revoke(unit);
  }

  close() {
    if (this.active) this.cancel(this.active.unit);
  }

  revokeSubject(subject: AccessSubject) {
    const agent = subject.kind === "session" ? subject.agent : subject.integration;
    if (agent !== "claude" && agent !== CLAUDE_MEMORY) return;
    if (subject.kind === "integration" || this.active?.sessionId === subject.sessionId) this.close();
  }

  async shutdown() {
    this.closing = true;
    this.close();
    await this.finished;
    if (this.teardownFailure) throw this.teardownFailure;
  }

  refreshScope() {
    const task = this.active;
    if (task && this.store.view(task.enrollment).collection?.id !== task.collection) this.cancel(task.unit);
  }

  change(body: Record<string, unknown>) {
    const { action, enrollment, collection } = body;
    if (action === "trust" || action === "withdraw-trust") {
      if (action === "trust" && !this.deploymentCurrent()) throw unavailable();
      if (body.launchProfile !== this.profile || !nullableId(body.epoch)) throw unavailable();
      this.store.setTrust(action === "trust" ? this.profile : null, body.epoch);
      if (action === "withdraw-trust") this.close();
    } else if (action === "stop" && id(body.unit)) {
      this.cancel(body.unit);
    } else if (id(enrollment) && action === "collection" && nullableId(collection) && typeof body.name === "string" && typeof body.includeNew === "boolean") {
      this.store.configure(enrollment, { name: body.name, audience: PILOT_AUDIENCE, includeNew: body.includeNew }, collection);
    } else if (
      id(enrollment) &&
      action === "classify" &&
      id(collection) &&
      typeof body.share === "boolean" &&
      Array.isArray(body.items) &&
      body.items.length > 0 &&
      body.items.length <= 50 &&
      body.items.every(id)
    ) {
      this.store.classify(enrollment, collection, body.items, body.share);
    } else throw unavailable();
    this.refreshScope();
  }

  async run(body: Record<string, unknown>, disconnected: AbortSignal, changed: () => void) {
    const { enrollment, collection, epoch, prompt, observe = false, context } = body;
    // A context unit (generated data, private engine only) carries the selection query the owner fixed for it.
    const delivers = this.operations?.includes("context") === true;
    if (
      delivers !== (context !== undefined) ||
      (context !== undefined &&
        (!context ||
          typeof context !== "object" ||
          typeof (context as { query?: unknown }).query !== "string" ||
          ((context as { budget?: unknown }).budget !== undefined && !Number.isSafeInteger((context as { budget?: unknown }).budget)) ||
          ![undefined, "tool", "push"].includes((context as { delivery?: unknown }).delivery as string) ||
          ((context as { selector?: unknown }).selector !== undefined && typeof (context as { selector?: unknown }).selector !== "string"))) ||
      typeof observe !== "boolean" ||
      (observe && !this.observations) ||
      this.closing ||
      !this.deploymentCurrent() ||
      this.teardownFailure ||
      this.active ||
      disconnected.aborted ||
      !id(enrollment) ||
      !id(collection) ||
      !id(epoch) ||
      typeof prompt !== "string" ||
      !prompt.trim() ||
      prompt.length > 4000
    )
      throw unavailable();
    const before = this.store.view(enrollment);
    const project = this.enrollment.view().active;
    if (
      before.profile !== this.profile ||
      before.epoch !== epoch ||
      before.collection?.id !== collection ||
      before.collection.audience !== PILOT_AUDIENCE ||
      project?.id !== enrollment ||
      !project.available
    )
      throw unavailable();
    const push = (context as { delivery?: string } | undefined)?.delivery === "push";
    const unit = randomUUID();
    const launchedAt = Date.now();
    const expiresAt = launchedAt + this.taskMs;
    const abort = new AbortController();
    this.active = { unit, enrollment, collection, abort };
    const finished = Promise.withResolvers<void>();
    this.finished = finished.promise;
    const cancel = () => this.cancel(unit);
    let expired = false;
    let failedAt: number | undefined;
    const timer = setTimeout(() => {
      expired = true;
      cancel();
    }, this.taskMs);
    timer.unref();
    disconnected.addEventListener("abort", cancel, { once: true });
    let deliveryAllowed: (() => boolean) | undefined;
    try {
      changed();
      const answer = await this.launch({
        unit,
        enrollment,
        audience: PILOT_AUDIENCE,
        profile: this.profile,
        workspace: project.root,
        // Only an agent that pulls its packet is told to call for it; a pushed packet arrives in the first turn.
        prompt: delivers && push !== true ? `${CONTEXT_FIRST}\n\n${prompt}` : prompt,
        signal: abort.signal,
        expiresAt,
        failing: () => {
          failedAt ??= Date.now();
        },
        ready: (sessionId, checkAccess) => {
          if (
            deliveryAllowed ||
            !id(sessionId) ||
            this.active?.unit !== unit ||
            abort.signal.aborted ||
            Date.now() >= expiresAt ||
            !checkAccess() ||
            !this.deploymentCurrent()
          )
            throw unavailable();
          this.store.grant({
            unit,
            epoch,
            profile: this.profile,
            enrollment,
            collection,
            audience: PILOT_AUDIENCE,
            // The owner chooses once per task whether this unit may file unverified observations.
            operations: this.operations ?? (observe ? ["search", "read", "propose"] : ["search", "read"]),
            ...(delivers && {
              context: {
                query: (context as { query: string }).query,
                budget: (context as { budget?: number }).budget ?? CONTEXT_DEFAULT_BUDGET,
                delivery: push ? "push" : "tool",
                ...((context as { selector?: string }).selector !== undefined && { selector: (context as { selector: string }).selector }),
              },
            }),
            launchedAt,
            expiresAt,
          });
          this.active.sessionId = sessionId;
          deliveryAllowed = checkAccess;
        },
      });
      if (
        typeof answer !== "string" ||
        answer.length > 32768 ||
        !deliveryAllowed?.() ||
        !this.deploymentCurrent() ||
        abort.signal.aborted ||
        Date.now() >= expiresAt
      )
        throw unavailable();
      if (!this.store.view(enrollment).units.some((u) => u.unit === unit)) throw new ClaudeTaskGrantEnded();
      return { answer };
    } catch (error) {
      if (error instanceof ClaudeTaskTeardownError) this.teardownFailure = error;
      // Only the deadline itself makes a time-limit outcome: it had passed when the launcher first saw the failure, or
      // the launcher never reported one. A failure seen earlier stays a refusal, however long its cleanup took.
      else if ((expired || Date.now() >= expiresAt) && (failedAt === undefined || failedAt >= expiresAt)) throw new ClaudeTaskDeadline();
      throw error;
    } finally {
      clearTimeout(timer);
      disconnected.removeEventListener("abort", cancel);
      this.active = null;
      try {
        this.store.revoke(unit);
      } finally {
        abort.abort();
        this.finished = undefined;
        finished.resolve();
        changed();
      }
    }
  }
}

/** Only the private Claude memory transport declares these tools. Every call obtains fresh peer evidence. */
export function registerClaudeMemoryReads(
  tools: AgentTools,
  admission: ClaudeMemoryAdmission,
  store: ClaudeTaskReads,
  { proposals = false, context = false, references = false } = {},
) {
  if ((proposals && context) || (references && !context)) throw unavailable();
  const ops = context
    ? references
      ? MEMORY_DELIVER_REFERENCE_OPERATIONS
      : MEMORY_DELIVER_OPERATIONS
    : proposals
      ? MEMORY_OBSERVE_OPERATIONS
      : MEMORY_READ_OPERATIONS;
  for (const op of ops)
    tools.register({
      name: op.name,
      description: op.description,
      requiredTrust: "corroborated",
      inputSchema: op.inputSchema,
      async run(call) {
        if (call.integration !== CLAUDE_MEMORY) return null;
        // Arguments are checked after admission, so an authenticated call with invalid arguments still counts.
        const valid = op.accepts(call.args);
        return admission.atEffect(
          call,
          (caller) => {
            if (!valid) {
              if (op.operation === "context") store.contextRejected(caller, call.idempotencyKey);
              else store.deny(op.operation, caller);
              return null;
            }
            const result = op.run(store, caller, call.args, call.idempotencyKey, caller.stillCurrent);
            // A released packet's delivery is recorded once the transport took the response, or as unknown.
            if (op.operation === "context" && result && typeof result === "object" && "entries" in result) {
              const entries = (result.entries as Array<{ revision: string }>).map((e) => e.revision);
              const attempt = store.contextAttempt(caller.unit, call.idempotencyKey);
              call.afterResponse?.((outcome) => store.contextTransport(caller.unit, call.idempotencyKey, attempt, outcome, entries));
            }
            return result;
          },
          () => store.deny(op.operation, null),
        );
      },
    });
}

/**
 * Frozen acceptance pilot only: registers the case-file tools in the pilot runner's private engine. Each call is
 * admitted like a memory call, then served from the calling unit's own packet. A unit without a packet gets nothing.
 */
export function registerCaseTools(
  tools: AgentTools,
  admission: ClaudeMemoryAdmission,
  packetFor: (unit: string, profile: string, tool: string) => CasePacket | undefined,
) {
  for (const op of CASE_OPERATIONS)
    tools.register({
      name: op.name,
      description: op.description,
      requiredTrust: "corroborated",
      inputSchema: op.inputSchema,
      async run(call) {
        if (call.integration !== CLAUDE_MEMORY) return null;
        const valid = op.accepts(call.args);
        return admission.atEffect(call, (caller) => {
          if (!valid) return null;
          const packet = packetFor(caller.unit, caller.profile, op.name);
          return packet ? op.run(packet, call.args) : null;
        });
      },
    });
}
