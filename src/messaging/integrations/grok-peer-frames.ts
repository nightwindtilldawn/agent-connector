// How Unified 2.0.15 describes a call to one of Connector's own messaging
// tools: announced as "use_tool", then shown, requested and reported under the
// tool's name. Recorded offline. Anything else is not a peer call.
const SERVER = "agent_connector";
export const peerTools = ["whoami", "list_sessions", "send_message", "get_replies", "publish_plan"] as const;

export type CallState = "announced" | "requested" | "granted" | "denied" | "done";
const record = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);

/** The client reorders fields between messages, so compare content, not order. */
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join() + "]";
  const fields = record(value);
  if (!fields) return JSON.stringify(value) ?? "null";
  return (
    "{" +
    Object.keys(fields)
      .sort()
      .map((key) => JSON.stringify(key) + ":" + canonical(fields[key]))
      .join() +
    "}"
  );
}

function nativeTool(call: Record<string, unknown>, name: string) {
  const tool = record(record(call._meta)?.["x.ai/tool"]);
  return tool?.version === 1 && tool.namespace === "grok_build" && tool.name === name && tool.kind === name;
}

function named(raw: unknown, allowed: readonly string[]) {
  const { tool_name, tool_input, variant = "MCPTool", ...rest } = record(raw) ?? {};
  const tool = allowed.find((name) => tool_name === SERVER + "__" + name);
  if (!tool || !record(tool_input) || variant !== "MCPTool" || Object.keys(rest).length) return;
  const shape = canonical([tool_name, tool_input]);
  return shape.length <= 8000 ? { tool, shape } : undefined;
}

/** The exact Connector call in an announcement, preview or permission request. */
export function peerCall(call: Record<string, unknown>, allowed: readonly string[] = peerTools): string | undefined {
  const found = nativeTool(call, "use_tool") && call.content === undefined ? named(call.rawInput, allowed) : undefined;
  return found && (call.title === "use_tool" || call.title === SERVER + "__" + found.tool) ? found.shape : undefined;
}

/** Whether a later report fits the announced call and the owner's decision so far. */
export function peerReport(update: Record<string, unknown>, shape: string, state: CallState, allowed: readonly string[] = peerTools): boolean {
  const { status, rawOutput, locations } = update;
  if (locations !== undefined && !(Array.isArray(locations) && !locations.length)) return false;
  const found = named(update.rawInput, allowed);
  if (found?.shape !== shape || update.title !== SERVER + "__" + found.tool) return false;
  const notRun = record(update._meta)?.toolNotRun;
  if (status === undefined) return state === "announced" && rawOutput === undefined && notRun === undefined && peerCall(update, allowed) === shape;
  if (status === "failed" && state === "denied") return rawOutput === undefined && (notRun === "cancelled" || notRun === "rejected");
  if (state !== "granted" || notRun !== undefined) return false;
  if (status === "in_progress") return rawOutput === undefined;
  if (status !== "completed" && status !== "failed") return false;
  const output = record(rawOutput);
  return rawOutput === undefined ? status === "failed" : output?.type === "MCP" && output.server_name === SERVER && output.tool_name === found.tool;
}

/** Looking up which tools exist. It never asks and calls nothing. The launch configures only Connector's own server. */
export function peerCatalog(update: Record<string, unknown>): boolean {
  const { query, variant = "SearchTool", ...rest } = record(update.rawInput) ?? {};
  return (
    nativeTool(update, "search_tool") &&
    typeof query === "string" &&
    query.length <= 1000 &&
    variant === "SearchTool" &&
    !Object.keys(rest).length &&
    (update.title === "search_tool" || update.title === "Search tools " + query)
  );
}
