// Claude Code: transcripts in ~/.claude/projects/<project>/<session>.jsonl,
// subagents in ~/.claude/projects/<project>/<session>/subagents/*.jsonl.
// Rules follow agent-hud-open's src/crates/agents/src/claude/{usage,transcript}.rs.
import { basename, join, sep } from "node:path";
import { config } from "../config.ts";
import { PlanReader, planInputs, type PlanAdapter } from "../run-plan.ts";
import { findFiles } from "../files.ts";
import { backgroundEvent } from "./claude-notification.ts";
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

// A sourced quote is a prompt, even when it reproduces the entire notice. Older unsourced notices are ambiguous.
const interrupted = (v: any) =>
  (firstText(v.message?.content) ?? "").startsWith("[Request interrupted") &&
  (typeof v.interruptedMessageId === "string" || (v.origin === undefined && v.promptSource === undefined));
/**
 * A background task's result: a turn Claude Code starts itself to continue the same work, whether or not the
 * record is marked as metadata (the plan reader below reads it the same way).
 */
const continuation = (v: any) => v.type === "user" && v.origin?.kind === "task-notification";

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

/** Claude Code's own commands and their output, kept as lines of the user: no prompt, and nothing the model is given to go on with. */
const localCommand = (v: any) => /^<(command-name|local-command-)/.test(firstText(v.message?.content) ?? "");

/**
 * The model's final answer, while nothing in the log follows it. Only Claude Code in a terminal writes how long a turn
 * took (turn_duration), and so that it is over. Its desktop app and `claude -p` don't (2.1.358): there the answer is the
 * last word of the turn. It is none once the turn goes on after it: with a call, a call's result, or words the client
 * itself gives the model, such as what a stop hook asks for.
 */
interface Answered {
  sessionId: string;
  at: number;
}
function lastWord(v: any, state: Record<string, any>, sessionId: string, at: number | undefined) {
  if (v.type === "assistant") {
    // (A reply of the client's own, which no model gave, says nothing of the turn. A failed request ends it below.)
    if (v.message?.model === "<synthetic>" && v.isApiErrorMessage !== true) return;
    if (v.message?.stop_reason === "end_turn" && v.isApiErrorMessage !== true && at !== undefined) state.answered = { sessionId, at } satisfies Answered;
    else delete state.answered;
  } else if ((v.type === "user" && !v.isCompactSummary && !localCommand(v)) || (v.type === "system" && v.subtype === "turn_duration")) delete state.answered;
}

function isSubagentFile(path: string) {
  return path.includes(`${sep}subagents${sep}`) || path.includes("/subagents/");
}

function clip(text: string, max = 1500) {
  return text.length > max ? text.slice(0, max) + `\n… (${text.length - max} more characters)` : text;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((p) => (typeof p?.text === "string" ? p.text : "")).join("\n");
  return value == null ? "" : JSON.stringify(value, null, 1);
}

/** TaskCreate's own acknowledgement, the only record of the new task's id when results arrive batched. */
const TASK_CREATED = /^Task #([\w-]{1,40}) created successfully/;

/** Task tools can target a shared list. Only apply updates to tasks observed in this run. */
function claudePlans(sessionId: string): PlanAdapter {
  const plan = new PlanReader();
  const calls = new Map<string, { name: string; input: any; source: string; at?: number }>();
  return {
    plan,
    read(v, offset) {
      const at = toMs(v.timestamp);
      plan.advance(at);
      if (v.sessionId !== sessionId || v.isSidechain || requestCopy(v) || v.isCompactSummary) return;
      const id = v.uuid ?? "o" + offset;
      // A background task's result is a turn Claude Code starts itself to continue the same work, whether or not
      // the record is marked as metadata.
      if (v.type === "user" && v.origin?.kind === "task-notification" && plan.run && !interrupted(v)) plan.resume();
      else if (v.isMeta && v.origin?.kind !== "peer") return;
      else if (v.type === "user" && claudePrompt(v) && !interrupted(v)) {
        plan.start(id, promptWords(v), at);
        if (plan.run) plan.run.peerObjective = v.origin?.kind === "peer";
        calls.clear();
      }
      if (v.type === "system" && v.subtype === "turn_duration") plan.end("ended");
      if (v.type === "user" && interrupted(v)) plan.end("interrupted");
      const content = v.message?.content;
      if (!plan.active || !Array.isArray(content)) return;
      for (const [index, part] of content.entries()) {
        if (
          v.type === "assistant" &&
          part?.type === "tool_use" &&
          typeof part.id === "string" &&
          ["TaskCreate", "TaskUpdate", "TodoWrite"].includes(part.name)
        ) {
          calls.set(part.id, { name: part.name, input: part.input, source: id + ":" + index, at });
        }
        if (v.type !== "user" || part?.type !== "tool_result") continue;
        const call = calls.get(part.tool_use_id);
        calls.delete(part.tool_use_id);
        if (!call || part.is_error || !call.input) continue;
        const { name, input, source } = call;
        const report = { via: name, at: at ?? call.at };
        // The envelope's structured result belongs to a single tool result.
        const result = content.filter((p: any) => p?.type === "tool_result").length === 1 ? v.toolUseResult : undefined;
        if (name === "TodoWrite") {
          const rows = planInputs(result?.newTodos ?? input.todos, "content");
          if (rows) plan.snapshot(source, rows, report);
        } else if (name === "TaskCreate") {
          const created = result ? undefined : TASK_CREATED.exec(firstText(part.content) ?? "");
          const task = result?.task ?? (created && { id: created[1], subject: input.subject, description: input.description });
          if (typeof task?.id !== "string" || typeof task.subject !== "string" || !task.subject.trim() || plan.steps.some((s) => s.id === task.id)) continue;
          plan.revise(
            source,
            [
              ...plan.steps,
              { id: task.id, text: task.subject, description: typeof task.description === "string" ? task.description : undefined, status: "pending", source },
            ],
            report,
          );
        } else if (result?.success === true && result.taskId === input.taskId) {
          const old = plan.steps.find((s) => s.id === result.taskId);
          if (!old || !Array.isArray(result.updatedFields)) continue;
          const fields = result.updatedFields;
          const status = fields.includes("status") ? (result.statusChange?.to ?? input.status) : old.status;
          if (status === "deleted") {
            plan.revise(
              source,
              plan.steps.filter((s) => s !== old),
              report,
            );
            continue;
          }
          const text = fields.includes("subject") ? input.subject : old.text;
          const description = fields.includes("description") ? input.description : old.description;
          if (!planInputs([{ text, status }], "text") || (description !== undefined && typeof description !== "string")) continue;
          if (text !== old.text || description !== old.description || status !== old.status)
            plan.revise(
              source,
              plan.steps.map((s) => (s === old ? { ...s, text, description, status, source } : s)),
              report,
            );
        }
      }
    },
  };
}

export const claude: Agent = {
  planReader: claudePlans,
  id: "claude",
  identifiedResponse: (key) => /^claude:[mr]:./.test(key),
  name: "Claude Code",

  discover(sessions) {
    return findFiles(join(config.claudeHome, "projects"), (n) => n.endsWith(".jsonl"), undefined, sessions);
  },

  parseLine(v, line, sink) {
    if (requestCopy(v)) return;
    const sub = isSubagentFile(line.path) || v.isSidechain === true;
    // A subagent's lines carry its parent's session id, so its calls count there.
    const sessionId: string | undefined = v.sessionId ?? line.state.sessionId ?? (sub ? undefined : basename(line.path, ".jsonl"));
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
    else if (!sub && (claudePrompt(v) || continuation(v))) {
      // A line that reads like Claude Code's stop notice. Its words never say who wrote it: a prompt can quote them.
      // The client's own notice names the message it cut short (interruptedMessageId): the user stopped the turn
      // there, and no duration follows. A line the client marks as sent by someone (origin, promptSource) is a
      // prompt like any other. With neither, it can't be told from an older client's notice, so it is no mark.
      // Its promptId is not passed on as the turn's id. It names a prompt: a turn that ended and one that follows can
      // carry the same one, and prompts that arrive together have each their own and are answered in one turn.
      const notice = interrupted(v);
      if (notice && typeof v.interruptedMessageId === "string") sink.turn?.({ sessionId, phase: "end", at, ended: "stopped" });
      else if (!notice) {
        // The turn before it, whose end the client never wrote: it was over with its answer.
        const last: Answered | undefined = line.state.answered;
        if (last?.sessionId === sessionId && at !== undefined && last.at <= at) sink.turn?.({ sessionId, phase: "end", at: last.at, ended: "finished" });
        sink.turn?.({ sessionId, phase: "start", at });
        const words = claudePrompt(v) ? promptWords(v) : undefined;
        const title = words && titleFrom(words);
        if (title) sink.session({ sessionId, title: { text: title, rank: 2 } });
      }
    }

    // How a turn ends in Claude Code's log. Its duration is written when the turn is over. A request that failed
    // for good is written as a reply of Claude Code's own, marked as an API error, and the turn is over there
    // (a duration may or may not follow): "rate_limit" is the plan's limit, as src/agents/claude-practical.ts reads it.
    if (!sub && v.type === "system" && v.subtype === "turn_duration") sink.turn?.({ sessionId, phase: "end", at, ended: "finished" });
    else if (!sub && v.type === "assistant" && v.isApiErrorMessage === true)
      sink.turn?.({ sessionId, phase: "end", at, ended: v.error === "rate_limit" ? "usage-limit" : "error" });
    if (!sub) lastWord(v, line.state, sessionId, at);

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

  lastAnswer: (state) => state.answered,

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
        const background = continuation(v) && words && !interrupted(v) ? { background: backgroundEvent(words) } : {};
        if (words) rows.push({ id, role: "user", at, text: words, ...background });
        return rows;
      }
      if (Array.isArray(content)) {
        content.forEach((part, i) => {
          if (part?.type === "tool_result") {
            rows.push({ id: `${id}:${i}`, role: "tool", at, text: clip(stringify(part.content)) });
          }
        });
      }
      return rows;
    }

    if (!Array.isArray(content)) {
      return typeof content === "string" && content ? [{ id, role: "assistant", at, text: content }] : [];
    }
    content.forEach((part, i) => {
      if (part?.type === "text" && part.text?.trim()) {
        rows.push({ id: `${id}:${i}`, role: "assistant", at, text: part.text });
      } else if (part?.type === "tool_use") {
        rows.push({
          id: `${id}:${i}`,
          role: "assistant",
          at,
          tool: { name: String(part.name ?? "tool"), input: clip(JSON.stringify(part.input ?? {})) },
        });
      }
    });
    return rows;
  },
};
