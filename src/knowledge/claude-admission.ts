// A memory unit exists only inside the engine that launched it. Registration is a trusted
// launcher callback before prompting; bindings and grants can never be reconstructed from a request.
import type { AccessSubject, AgentAccess } from "../messaging/access.ts";
import type { ToolCall } from "../messaging/agent-tools.ts";
import type { AgentIntegration, CallContext, Unavailable } from "../messaging/integration.ts";
import type { AgentSessionPrincipal } from "../messaging/principal.ts";
import { observePeer, samePeerLifetime, type ClaudeSocket, type RelayLaunchReference } from "./claude-peer.ts";

export const CLAUDE_MEMORY = "claude-memory";
const readTools = Object.freeze(["memory_search", "memory_get_source"]);
const observeTools = Object.freeze([...readTools, "memory_propose"]);
/** Generated data only, in a private engine: the post-admission context packet and the read tools. */
const deliverTools = Object.freeze(["memory_context", ...readTools]);
/** Generated data only (docs/retrieval-and-citations.md): the packet, then reads through its references. */
const referenceTools = Object.freeze(["memory_context", "memory_read_reference"]);
/** The pilot runner's private engine only: memory tools and the case-file tools. Each role disallows what it lacks. */
const caseTools = Object.freeze(["case_list", "case_read"]);
const pilotTools = Object.freeze([...caseTools, ...observeTools]);
const maxTaskMs = 8 * 60 * 60 * 1000;
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const unavailable: Unavailable = { ok: false, unavailable: true, reason: "Memory caller evidence unavailable.", retryAfterMs: 1000 };
const refused = { ok: false as const, reason: "Memory session unavailable." };

export interface ClaudeMemoryRegistration {
  unit: string;
  profile: string;
  audience: string;
  configDir: string;
  reference: RelayLaunchReference;
  launchedAt: number;
  expiresAt: number;
  /** Checks the launcher's owned process and current approved recipient configuration synchronously. */
  live(): boolean;
}

interface Binding extends ClaudeMemoryRegistration {
  subjects: readonly AccessSubject[];
  epoch: number;
  principal: AgentSessionPrincipal;
}

interface MemoryObservation {
  unit: string;
  profile: string;
  audience: string;
  stillCurrent(): boolean;
  /** How many distinct tool calls of this unit came before this one, case and memory tools alike. A retry keeps its key. */
  position: number;
}

function socketOf(context: CallContext): ClaudeSocket | undefined {
  const port = context.connection;
  if (port)
    return {
      remotePort: port.clientPort,
      localPort: port.serverPort,
      get destroyed() {
        return port.destroyed !== false;
      },
    };
}

export class ClaudeMemoryAdmission {
  private readonly access: Pick<AgentAccess, "check" | "epoch">;
  private readonly peer: typeof observePeer;
  private readonly clock: () => number;
  private readonly startedAt: number;
  private readonly sessions = new Map<string, Binding>();
  private readonly usedUnits = new Set<string>();
  /** Per bound unit: each distinct call key, in the order the authenticated boundary first saw it. Content-free. */
  private readonly callOrder = new Map<string, Map<string, number>>();
  private readonly usedSessions = new Set<string>();
  private readonly usedHarnesses = new Set<string>();
  private readonly tools: readonly string[];

  /** `proposals` is fixed for the engine's lifetime: tool discovery happens before any unit is bound. */
  constructor(
    access: Pick<AgentAccess, "check" | "epoch">,
    options: {
      observePeer?: typeof observePeer;
      now?: () => number;
      proposals?: boolean;
      cases?: boolean;
      context?: boolean;
      /** With `context`: R1's D surface, reads through the packet's references instead of search and raw reads. */
      references?: boolean;
    } = {},
  ) {
    this.access = access;
    // `context` (generated data, private engines only) adds the post-admission context packet.
    if (options.context === true && options.proposals === true) throw Error("Context delivery and observations are separate profiles.");
    if (options.references === true && options.context !== true) throw Error("Reference reads come with a context packet.");
    const base = options.cases === true ? pilotTools : options.proposals === true ? observeTools : readTools;
    const delivered = options.references === true ? referenceTools : deliverTools;
    // The reference surface declares only its own tools; the older deliver surface keeps the pilot's full list.
    const withCases = Object.freeze(
      options.references === true ? [...caseTools, ...referenceTools] : [...pilotTools, ...delivered.filter((t) => !pilotTools.includes(t))],
    );
    this.tools = options.context === true ? (options.cases === true ? withCases : delivered) : base;
    this.peer = options.observePeer ?? observePeer;
    this.clock = options.now ?? Date.now;
    this.startedAt = this.clock();
  }

  register(reg: ClaudeMemoryRegistration): () => boolean {
    const reference = Object.freeze({ ...reg.reference });
    const { unit, profile, audience } = reg;
    const { sessionId, harnessPid, relayPid, harnessStart, relayStart } = reference;
    const processLifetime = harnessPid + "/" + harnessStart;
    const now = this.clock();
    if (
      !uuid.test(unit) ||
      !uuid.test(sessionId) ||
      !uuid.test(audience) ||
      !/^[a-f0-9]{64}$/.test(profile) ||
      !Number.isSafeInteger(harnessPid) ||
      !Number.isSafeInteger(relayPid) ||
      harnessPid <= 0 ||
      relayPid <= 0 ||
      relayPid === harnessPid ||
      !/^[1-9]\d*$/.test(harnessStart) ||
      !/^[1-9]\d*$/.test(relayStart) ||
      BigInt(relayStart) < BigInt(harnessStart) ||
      !reg.configDir ||
      !reference.workspace ||
      !Number.isSafeInteger(reg.launchedAt) ||
      reg.launchedAt < this.startedAt ||
      reg.launchedAt > now ||
      !Number.isSafeInteger(reg.expiresAt) ||
      this.usedUnits.has(unit) ||
      this.usedSessions.has(sessionId) ||
      this.usedHarnesses.has(processLifetime)
    )
      throw Error(refused.reason);
    const subjects: AccessSubject[] = ["claude", CLAUDE_MEMORY].flatMap((agent) => [
      { kind: "integration", integration: agent } as const,
      { kind: "session", agent, sessionId } as const,
    ]);
    const binding: Binding = {
      ...reg,
      reference,
      subjects,
      epoch: this.access.epoch(subjects),
      expiresAt: Math.min(reg.expiresAt, reg.launchedAt + maxTaskMs),
      principal: {
        kind: "agent-session",
        agent: CLAUDE_MEMORY,
        sessionId,
        workspace: reference.workspace,
        trust: "corroborated",
        evidence: [{ kind: "runtime-corroborated", source: "connector-launched-claude-direct-relay" }],
      },
    };
    this.usedUnits.add(unit);
    this.usedSessions.add(sessionId);
    this.usedHarnesses.add(processLifetime);
    this.sessions.set(sessionId, binding);
    if (!this.current(binding)) throw Error(refused.reason);
    // The transport is closed before the owner receives the answer. Retain only the
    // durable access check for that delivery, including revocation followed by restore.
    return () => this.accessCurrent(binding);
  }

  end(unit: string): void {
    for (const [id, b] of this.sessions) if (b.unit === unit) this.sessions.delete(id);
    this.callOrder.delete(unit);
  }

  reset(): void {
    this.sessions.clear();
  }

  revokeSubject(subject: AccessSubject): void {
    const integration = subject.kind === "session" ? subject.agent : subject.integration;
    if (integration !== CLAUDE_MEMORY && integration !== "claude") return;
    if (subject.kind === "session") this.sessions.delete(subject.sessionId);
    else this.reset();
  }

  private current(b: Binding): boolean {
    if (this.sessions.get(b.reference.sessionId) !== b) return false;
    if (this.clock() < b.expiresAt && b.live() && this.accessCurrent(b)) return true;
    this.sessions.delete(b.reference.sessionId);
    return false;
  }

  private accessCurrent(b: Binding): boolean {
    return (
      this.access.check(b.principal, CLAUDE_MEMORY).ok &&
      this.access.check({ ...b.principal, agent: "claude" }, CLAUDE_MEMORY).ok &&
      this.access.epoch(b.subjects) === b.epoch
    );
  }

  private async identify(socket?: ClaudeSocket): Promise<Binding | false | null> {
    if (!socket || socket.destroyed) return null;
    const inventory = [...this.sessions.values()];
    if (!inventory.length) return false;
    try {
      const peer = await this.peer(
        socket,
        inventory.map((b) => ({ pid: b.reference.harnessPid, configDir: b.configDir })),
        false,
      );
      const b = inventory.find((entry) => entry.reference.harnessPid === peer.harnessPid && entry.reference.harnessStart === peer.harnessStart);
      if (!b) return false;
      if (peer.sessionId !== b.reference.sessionId) {
        this.end(b.unit); // A confirmed session reset on the original harness ends its original unit.
        return false;
      }
      return !socket.destroyed && peer.depth === 1 && samePeerLifetime(b.reference, peer) && this.current(b) ? b : false;
    } catch {
      return null;
    }
  }

  /** Private transport only. The normal Claude integration still uses its original registry. */
  integration(): AgentIntegration {
    return {
      id: CLAUDE_MEMORY,
      tools: this.tools,
      identity: {
        resolve: async (context) => {
          const b = await this.identify(socketOf(context));
          if (!b) return b === null ? unavailable : refused;
          return { ok: true, principal: b.principal, anchor: { unit: b.unit } };
        },
        stillMatches: async (principal, anchor, context) => {
          const b = await this.identify(socketOf(context));
          return b === null ? unavailable : !!b && b.unit === anchor?.unit && b.reference.sessionId === principal.sessionId;
        },
        grantContextKey: () => CLAUDE_MEMORY,
      },
      sessions: {
        eligibility: (id) => {
          const b = this.sessions.get(id);
          return b && this.current(b) ? { ok: true, session: { agent: CLAUDE_MEMORY, sessionId: id, workspace: b.reference.workspace, title: null } } : refused;
        },
      },
    };
  }

  /** Reobserve at the last asynchronous boundary. The callback must perform its ledger transaction synchronously. */
  async atEffect<T>(call: ToolCall, effect: (observed: MemoryObservation) => T, denied: () => null = () => null): Promise<T | null> {
    const socket = call.peer;
    if (
      !socket ||
      call.integration !== CLAUDE_MEMORY ||
      call.principal.agent !== CLAUDE_MEMORY ||
      call.principal.trust !== "corroborated" ||
      !call.transportCurrent?.()
    )
      return denied();
    const b = await this.identify(socket);
    if (!b || b.reference.sessionId !== call.principal.sessionId) return denied();
    // Every call the bound unit makes counts, allowed or not; the relay's same-key retry is one logical call.
    let order = this.callOrder.get(b.unit);
    if (!order) {
      order = new Map();
      this.callOrder.set(b.unit, order);
    }
    let position = order.get(call.idempotencyKey);
    if (position === undefined) {
      position = order.size;
      order.set(call.idempotencyKey, position);
    }
    let active = true;
    const stillCurrent = () => active && !socket.destroyed && this.clock() < call.grantExpiresAt && !!call.transportCurrent?.() && this.current(b);
    try {
      return stillCurrent() ? effect({ unit: b.unit, profile: b.profile, audience: b.audience, position, stillCurrent }) : denied();
    } finally {
      active = false;
    }
  }
}
