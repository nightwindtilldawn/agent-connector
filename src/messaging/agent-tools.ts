// The engine's tool registry (docs/stage-7-design.md §7.7): features register
// the tools agents may call; the relay lists and forwards whatever is here, so
// later stages add tools (Stage 8's memory_*) without changing the relay.
import type { AgentSessionPrincipal, TrustLevel } from "./principal.ts";

/** Total MCP startup text, measured in the same UTF-16 units as the relay's response check. */
export const MAX_INSTRUCTIONS = 1000;

/** Catalog opt-in only. Every operation still needs the live session's binding. */
export const PROJECT_MEMORY_TOOLS = [
  "project_memory_status",
  "project_memory_request",
  "project_memory_search",
  "project_memory_get",
  "project_memory_contribute",
] as const;

export const WORKING_STATE_TOOLS = ["list_tasks", "claim_task", "report_progress", "release_task", "assign_task", "review_task", "propose_plan"] as const;

/** Explicit opt-in for integrations that offer the complete Workbench catalog. Listing and call checks still apply. */
export const WORKBENCH_TOOLS = [
  "whoami",
  "list_sessions",
  "send_message",
  "get_replies",
  "publish_plan",
  ...WORKING_STATE_TOOLS,
  "team_workers",
  "team_run",
  "team_skills",
  "team_report",
  "team_coordinate",
  "team_overview",
  "organize_sessions",
  "development",
  "get_guidelines",
  ...PROJECT_MEMORY_TOOLS,
] as const;

export interface ToolCall {
  /** Opaque identity of this live grant, held inside the engine. Never a relay token or a caller argument. */
  sessionBinding?: object;
  /** Digest of the current relay process's private memory channel, never its raw value. */
  sessionChannel?: string;
  /** Integration's verified recipient profile for this operation only. Never from tool arguments or relay metadata. */
  projectProfile?: string;
  /** Current idle/absolute expiry of the paired grant, without renewing it. */
  sessionExpiresAt?: () => number;
  /** Engine-observed HTTP peer. The socket stays private; a closed connection cannot establish continuity. */
  peer?: { readonly localPort: number; readonly remotePort: number; readonly destroyed: boolean };
  /** For operations that re-check transport revocation and expiry immediately before their effect. */
  transportCurrent?: () => boolean;
  principal: AgentSessionPrincipal;
  /** Integration that admitted the call, taken from the verified grant. */
  integration?: string;
  /** The session's folder as its integration reported it at this call's admission check (the grant's may be older). */
  sessionWorkspace?: string | null;
  args: Record<string, unknown>;
  /**
   * Called once the HTTP response carrying this call's result was written ("handed") or its connection closed first
   * ("unknown"). Handed means the transport took it, not that the model saw it.
   */
  afterResponse?: (listener: (outcome: "handed" | "unknown") => void) => void;
  /** The relay's key for this call: a repeated request with it must not act twice. */
  idempotencyKey: string;
  /** What the call's context showed (for whoami's report). */
  meta: Record<string, unknown> | undefined;
  grantExpiresAt: number;
}

export interface AgentTool {
  name: string;
  description: string;
  /** JSON Schema for the arguments. */
  inputSchema: Record<string, unknown>;
  /**
   * One sentence on when to use the tool, for the relay's MCP server instructions. Clients load tools on demand
   * and show only these instructions up front, so a tool agents should reach for unprompted needs one.
   */
  guidance?: string;
  /** The least trust a caller needs (§7.1). */
  requiredTrust: TrustLevel;
  /**
   * Whether the tool is offered at all now. Asked with no caller: tools are listed before a relay binds, so this is
   * a fact about the engine, never about a session. While it answers false the tool is in no list, no instructions
   * mention it, and a call to it is answered as a call to a tool that doesn't exist. Absent: always offered.
   */
  listed?(): boolean;
  /** Optional cost hint only. A skipped probe never establishes automatic access. */
  wantsProjectProfile?(principal: AgentSessionPrincipal): boolean;
  /** Clear last observed inherited access when a binding fails verification before dispatch. */
  unverifiedBinding?(binding: object): void;
  run(call: ToolCall): Promise<unknown>;
  /**
   * Told when an identified caller was refused before `run`: because its access or eligibility no longer holds, or,
   * with `why` "identity", because its identity doesn't meet `requiredTrust`.
   */
  refused?(call: Pick<ToolCall, "principal" | "integration" | "idempotencyKey" | "args">, why?: "access" | "identity"): void;
}

const offered = (tool: AgentTool) => !tool.listed || tool.listed();

export class AgentTools {
  private readonly byName = new Map<string, AgentTool>();

  register(tool: AgentTool): this {
    if (this.byName.has(tool.name)) throw new Error(`Tool ${tool.name} is registered twice.`);
    this.byName.set(tool.name, tool);
    return this;
  }

  /** The tool with this name, while it is offered (`AgentTool.listed`): every list, instruction and call reads this. */
  get(name: string): AgentTool | undefined {
    const tool = this.byName.get(name);
    return tool && offered(tool) ? tool : undefined;
  }

  list(): Array<Pick<AgentTool, "name" | "description" | "inputSchema">> {
    return [...this.byName.values()].filter(offered).map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
  }

  /** The guidance of the named tools, as one text, or undefined when none has any. */
  instructions(names: string[]): string | undefined {
    const text = names
      .map((name) => this.get(name)?.guidance)
      .filter(Boolean)
      .join(" ");
    return text || undefined;
  }
}

/** Shows a caller how Agent Connector sees it. Milestone 1 uses it to check each client's identity in the real app. */
export const whoamiTool: AgentTool = {
  name: "whoami",
  description:
    "Shows how Agent Connector identifies this session: the agent, the session id, how that was established (the evidence) and how far it can be trusted. Changes nothing.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  requiredTrust: "routing",
  async run(call) {
    const p = call.principal;
    return {
      agent: p.agent,
      sessionId: p.sessionId,
      workspace: p.workspace,
      project: p.project ?? null,
      trust: p.trust,
      evidence: p.evidence,
      grantExpiresAt: new Date(call.grantExpiresAt).toISOString(),
      metaKeys: Object.keys(call.meta ?? {}),
    };
  },
};
