// Claude Code's PermissionRequest hook: how its payload becomes a request card
// and how a decision becomes the hook's reply. Rules follow agent-hud-open's
// src/crates/agents/src/hooks/request.rs and request/decision.rs.

export type RequestKind = "permission" | "question" | "plan";

export interface Question {
  question: string;
  header?: string;
  options: Array<{ label: string; description?: string }>;
  multiSelect: boolean;
}

export interface ParsedRequest {
  kind: RequestKind;
  sessionId: string;
  cwd?: string;
  toolName: string;
  summary: string;
  detail?: string;
  questions: Question[];
  plan?: string;
  /** The rule "Always allow" would add, as Claude Code writes it, e.g. Bash(npm test:*). */
  alwaysRule?: string;
  input: Record<string, any>;
  suggestions: any[];
  /** The session's transcript, where an answer given in the terminal shows up. */
  transcriptPath?: string;
  /** Codex: the turn, and the tool call when the hook names it, for noticing an answer given in Codex. */
  turnId?: string;
  callId?: string;
}

export type Decision =
  | { kind: "allow" }
  | { kind: "deny"; message?: string }
  | { kind: "always" }
  | { kind: "approve_plan"; acceptEdits?: boolean }
  | { kind: "keep_planning"; message?: string }
  | { kind: "answer"; answers: Record<string, { selected?: string[]; custom?: string }> };

const DENIED = "The user denied this tool call in Agent Connector.";

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const base = (p: string) => p.split(/[\\/]/).pop() ?? p;
const cap = (s: string, n = 2048) => (s.length > n ? s.slice(0, n) + "…" : s);

function summary(tool: string, input: any): string {
  switch (tool) {
    case "Bash":
      return str(input.description) ?? str(input.command) ?? tool;
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
    case "NotebookEdit": {
      const p = str(input.file_path) ?? str(input.notebook_path);
      return p ? `${tool} ${base(p)}` : tool;
    }
    case "Glob":
    case "Grep":
      return `${tool} ${str(input.pattern) ?? ""}`.trim();
    case "WebFetch":
      return str(input.url) ?? tool;
    case "WebSearch":
      return str(input.query) ?? tool;
    case "Task":
    case "Agent":
      return str(input.description) ?? tool;
    case "ExitPlanMode": {
      const first = String(input.plan ?? "")
        .split("\n")
        .map((l) => l.replace(/^[#\s]+/, "").trim())
        .find(Boolean);
      return first ?? "Plan";
    }
    case "AskUserQuestion":
      return "Claude has a question";
  }
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  return mcp ? `${mcp[1]} · ${mcp[2]}` : tool;
}

function detail(tool: string, input: any): string | undefined {
  if (tool === "AskUserQuestion" || tool === "ExitPlanMode") return undefined;
  const subject =
    tool === "Bash"
      ? str(input.command)
      : ["Read", "Write", "Edit", "MultiEdit", "NotebookEdit"].includes(tool)
        ? (str(input.file_path) ?? str(input.notebook_path))
        : tool === "WebFetch"
          ? str(input.url)
          : undefined;
  if (subject) {
    // Show what an edit changes under its path.
    if (tool === "Edit" && typeof input.new_string === "string") {
      return cap(
        `${subject}\n\n- ${String(input.old_string ?? "")
          .split("\n")
          .join("\n- ")}\n+ ${input.new_string.split("\n").join("\n+ ")}`,
      );
    }
    if (tool === "Write" && typeof input.content === "string") return cap(`${subject}\n\n${input.content}`);
    return cap(subject);
  }
  const keys = Object.keys(input ?? {}).sort();
  if (!keys.length) return undefined;
  return cap(keys.map((k) => `${k}: ${typeof input[k] === "string" ? input[k] : JSON.stringify(input[k])}`).join("\n"));
}

function questions(value: unknown): Question[] {
  if (!Array.isArray(value)) return [];
  const out: Question[] = [];
  for (const q of value) {
    const question = str(q?.question);
    const options = (Array.isArray(q?.options) ? q.options : [])
      .map((o: any) => ({ label: str(o?.label), description: str(o?.description) }))
      .filter((o: any) => o.label);
    if (!question || !options.length) return []; // one malformed question: treat as a plain permission
    out.push({ question, header: str(q.header), options, multiSelect: q.multiSelect === true });
  }
  return out;
}

/** The first "always allow" rule Claude Code offered, and how it reads. */
function alwaysSuggestion(suggestions: any[]): { suggestion: any; rule: string } | undefined {
  for (const s of suggestions) {
    if (s?.type !== "addRules" || s.behavior !== "allow" || !Array.isArray(s.rules) || !s.rules.length) continue;
    const rule = s.rules
      .map((r: any) => (r?.ruleContent ? `${r.toolName}(${r.ruleContent})` : String(r?.toolName ?? "")))
      .filter(Boolean)
      .join(", ");
    if (rule) return { suggestion: s, rule };
  }
  return undefined;
}

export function parseClaudeRequest(payload: any): ParsedRequest | undefined {
  const sessionId = str(payload?.session_id);
  if (!sessionId) return undefined;
  const toolName = str(payload.tool_name) ?? "Tool";
  const input = payload.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
  const suggestions = Array.isArray(payload.permission_suggestions) ? payload.permission_suggestions : [];
  const qs = toolName === "AskUserQuestion" ? questions(input.questions) : [];
  const plan = toolName === "ExitPlanMode" ? str(input.plan) : undefined;
  return {
    kind: qs.length ? "question" : plan ? "plan" : "permission",
    sessionId,
    cwd: str(payload.cwd),
    toolName,
    summary: cap(summary(toolName, input), 300),
    detail: detail(toolName, input),
    questions: qs,
    plan,
    alwaysRule: alwaysSuggestion(suggestions)?.rule,
    input,
    suggestions,
    transcriptPath: str(payload.transcript_path),
  };
}

/** The hook's stdout for a decision; undefined means print nothing (Claude Code asks in its terminal). */
export function claudeResponse(req: ParsedRequest, d: Decision): object | undefined {
  let decision: Record<string, unknown>;
  switch (d.kind) {
    case "allow":
      decision = { behavior: "allow" };
      break;
    case "deny": {
      const reply = d.message?.trim();
      decision = { behavior: "deny", ...(reply ? { message: `${DENIED} Their reply: ${reply}` } : {}) };
      break;
    }
    case "always": {
      const always = alwaysSuggestion(req.suggestions);
      if (!always) return undefined;
      decision = { behavior: "allow", updatedPermissions: [always.suggestion] };
      break;
    }
    case "approve_plan":
      if (req.kind !== "plan") return undefined;
      decision = {
        behavior: "allow",
        updatedInput: req.input,
        ...(d.acceptEdits ? { updatedPermissions: [{ type: "setMode", mode: "acceptEdits", destination: "session" }] } : {}),
      };
      break;
    case "keep_planning": {
      if (req.kind !== "plan") return undefined;
      const note = d.message?.trim();
      const reviewed = "The user reviewed this plan in Agent Connector and did not approve it.";
      decision = { behavior: "deny", message: note ? `${reviewed} Their feedback: ${note}` : `${reviewed} They want to keep planning.` };
      break;
    }
    case "answer": {
      if (req.kind !== "question") return undefined;
      const answers: Record<string, string> = {};
      for (const q of req.questions) {
        const a = d.answers?.[q.question];
        if (!a) continue;
        const words = [...(a.selected ?? []), ...(a.custom?.trim() ? [a.custom.trim()] : [])];
        if (words.length) answers[q.question] = words.join(", ");
      }
      decision = { behavior: "allow", updatedInput: { ...req.input, answers } };
      break;
    }
    default:
      return undefined;
  }
  return { hookSpecificOutput: { hookEventName: "PermissionRequest", decision } };
}
