// Claude Code: transcripts in ~/.claude/projects/<project>/<session>.jsonl,
// subagents in ~/.claude/projects/<project>/<session>/subagents/*.jsonl.
// Rules follow agent-hud-open's src/crates/agents/src/claude/{usage,transcript}.rs.
import { basename, join, sep } from "node:path";
import { config } from "../config.ts";
import { findFiles } from "../files.ts";
import { num, titleFrom, toMs, type Agent, type ConversationItem } from "./types.ts";

/** A copy of what Claude Code sent to the model: never a prompt or a call. */
const requestCopy = (v: any) => typeof v.type === "string" && v.type.startsWith("api-request");

function firstText(content: any): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.find((p) => p?.type === "text")?.text;
  return undefined;
}

/** Whether a line is words the user typed (not a tool result, command or note). */
export function claudePrompt(v: any): boolean {
  if (requestCopy(v)) return false;
  const role = v.message?.role ?? v.type;
  const content = v.message?.content;
  const parts: any[] = Array.isArray(content) ? content : [];
  const text = firstText(content);
  return (
    role === "user" &&
    (v.isMeta !== true || v.origin?.kind === "peer") &&
    v.isCompactSummary !== true &&
    !parts.some((p) => p?.type === "tool_result") &&
    !(typeof text === "string" && (text.startsWith("<command-name>") || text.startsWith("<local-command-")))
  );
}

const interrupted = (v: any) => (firstText(v.message?.content) ?? "").startsWith("[Request interrupted");

/** The words a prompt shows, with notes the client adds for the model left out. */
function promptWords(v: any): string | undefined {
  if (v.origin?.kind === "peer" && typeof v.origin.body === "string") return v.origin.body;
  const content = v.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const texts = content.filter((p) => p?.type === "text").map((p) => String(p.text ?? ""));
  const own = texts.filter((t) => !/^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/.test(t));
  return (own.length ? own : texts).join("\n") || undefined;
}

function isSubagentFile(path: string) {
  return path.includes(`${sep}subagents${sep}`) || path.includes("/subagents/");
}

function clip(text: string, max = 4000) {
  return text.length > max ? text.slice(0, max) + `\n… (${text.length - max} more characters)` : text;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n");
  return value == null ? "" : JSON.stringify(value, null, 1);
}

export const claude: Agent = {
  id: "claude",
  name: "Claude Code",

  discover() {
    return findFiles(join(config.claudeHome, "projects"), (n) => n.endsWith(".jsonl"));
  },

  parseLine(v, line, sink) {
    if (requestCopy(v)) return;
    const sub = isSubagentFile(line.path) || v.isSidechain === true;
    // A subagent's lines carry its parent's session id, so its calls count there.
    const sessionId: string | undefined =
      v.sessionId ?? line.state.sessionId ?? (sub ? undefined : basename(line.path, ".jsonl"));
    if (!sessionId) return;
    line.state.sessionId = sessionId;
    const at = toMs(v.timestamp);

    sink.session({
      sessionId,
      file: sub ? undefined : line.path,
      cwd: typeof v.cwd === "string" ? v.cwd : undefined,
      client: typeof v.entrypoint === "string" && v.entrypoint ? v.entrypoint : undefined,
      at,
    });

    // Claude Code's own order: a name given to the session, its generated
    // title, then the first prompt.
    if (v.type === "custom-title" && v.customTitle) sink.session({ sessionId, title: { text: v.customTitle, rank: 0 } });
    else if (v.type === "ai-title" && v.aiTitle) sink.session({ sessionId, title: { text: v.aiTitle, rank: 1 } });
    else if (!sub && claudePrompt(v) && !interrupted(v)) {
      sink.turn?.({ sessionId, phase: "start", at });
      const words = promptWords(v);
      const title = words && titleFrom(words);
      if (title) sink.session({ sessionId, title: { text: title, rank: 2 } });
    }

    if (!sub && v.type === "system" && v.subtype === "turn_duration") sink.turn?.({ sessionId, phase: "end", at });

    if (v.type !== "assistant") return;
    const message = v.message ?? {};
    const usage = message.usage;
    if (!usage || typeof usage !== "object") return;
    const model = typeof message.model === "string" && message.model !== "<synthetic>" ? message.model : "";
    // One response is written over several lines under one message id.
    const key = message.id ? `claude:m:${message.id}` : v.requestId ? `claude:r:${v.requestId}` : `claude:o:${line.path}:${line.offset}`;
    const output = num(usage.output_tokens);
    const event = {
      key,
      sessionId,
      model: model || "Unknown",
      at: at ?? Date.now(),
      input: num(usage.input_tokens),
      output,
      reasoning: Math.min(num(usage.output_tokens_details?.thinking_tokens), output),
      cacheRead: num(usage.cache_read_input_tokens),
      cacheWrite: num(usage.cache_creation_input_tokens),
    };
    if (event.input + event.output + event.cacheRead + event.cacheWrite === 0) return;
    sink.event(event, "max");
  },

  items(v, offset) {
    if (requestCopy(v) || !v.message || typeof v.message !== "object") return [];
    if (v.isMeta === true && v.origin?.kind !== "peer") return [];
    if (v.isCompactSummary === true) return [];
    const at = toMs(v.timestamp);
    const id = v.uuid ?? `o${offset}`;
    const content = v.message.content;
    const rows: ConversationItem[] = [];

    if (v.message.role === "user" || v.type === "user") {
      const text = firstText(content) ?? "";
      const command = /^<command-name>([^<]*)<\/command-name>/.exec(text);
      if (command) return [{ id, role: "user", at, text: command[1] }];
      if (text.startsWith("<local-command-")) return [];
      if (claudePrompt(v)) {
        const words = interrupted(v) ? "(interrupted)" : promptWords(v);
        if (words) rows.push({ id, role: "user", at, text: clip(words) });
        return rows;
      }
      if (Array.isArray(content)) {
        content.forEach((part, i) => {
          if (part?.type === "tool_result") {
            rows.push({ id: `${id}:${i}`, role: "tool", at, text: clip(stringify(part.content), 1500) });
          }
        });
      }
      return rows;
    }

    if (!Array.isArray(content)) {
      return typeof content === "string" && content ? [{ id, role: "assistant", at, text: clip(content) }] : [];
    }
    content.forEach((part, i) => {
      if (part?.type === "text" && part.text?.trim()) {
        rows.push({ id: `${id}:${i}`, role: "assistant", at, text: clip(part.text) });
      } else if (part?.type === "tool_use") {
        rows.push({
          id: `${id}:${i}`,
          role: "assistant",
          at,
          tool: { name: String(part.name ?? "tool"), input: clip(JSON.stringify(part.input ?? {}), 1500) },
        });
      }
    });
    return rows;
  },
};
