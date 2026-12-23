// Codex: rollouts in ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl and
// ~/.codex/archived_sessions. Rules follow agent-hud-open's
// src/crates/agents/src/codex/{usage,transcript}.rs.
import { basename, join } from "node:path";
import { config } from "../config.ts";
import { PlanReader, planInputs, type PlanInput, type PlanAdapter } from "../run-plan.ts";
import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { findFiles, statOrNull } from "../files.ts";
import { questionReplyText } from "./codex-questions.ts";
import {
  lastTurnOpen,
  num,
  titleFrom,
  toMs,
  type Agent,
  type ConversationItem,
  type SessionRef,
  type SessionRole,
  type Tokens,
  type TurnMark,
} from "./types.ts";

const isRollout = (name: string) => name.startsWith("rollout-") && name.endsWith(".jsonl");

/** How context blocks open in rollouts that do not label their parts. */
const CONTEXT_OPENINGS = [
  "<environment_context>",
  "# AGENTS.md instructions",
  "<user_instructions>",
  "<turn_aborted>",
  "<external_codex_apps_open_page>",
  "<recommended_plugins>",
  "<skill>",
];

/** Whether a user message item is the person's own words, not context. */
export function userWords(payload: any): boolean {
  const kinds = payload?.internal_chat_message_metadata_passthrough?.content_item_kinds;
  if (Array.isArray(kinds) && kinds.length) return kinds.some((k) => typeof k === "string" && k.startsWith("user."));
  const text = (payload?.content ?? [])
    .filter((p: any) => p?.type === "input_text")
    .map((p: any) => String(p.text ?? ""))
    .join("")
    .trimStart();
  return !CONTEXT_OPENINGS.some((o) => text.startsWith(o));
}

function readTotals(u: any): Tokens {
  return {
    input: num(u?.input_tokens),
    output: num(u?.output_tokens),
    reasoning: num(u?.reasoning_output_tokens),
    cacheRead: num(u?.cached_input_tokens),
    cacheWrite: num(u?.cache_write_input_tokens),
  };
}

/**
 * A thread Codex spawned to work for another thread (source.subagent.thread_spawn in the rollout's header): its
 * owner, its role (the task from the last part of its agent path, and Codex's nickname for it), and a name from
 * them, task first ("Repo assessment · Lovelace"). Undefined for everything else: a conversation, a fork (which
 * names no spawner), Codex's own review and compaction threads, and the approval reviewer
 * (source.subagent.other "guardian"). A subagent marker in any other form is subordinate to an unknown owner, so
 * it never passes for a conversation.
 */
export function codexSpawn(meta: any): { parent: SessionRef | "unknown"; role: SessionRole; name?: string } | undefined {
  const sub = meta?.source && typeof meta.source === "object" ? meta.source.subagent : undefined;
  if (sub === undefined || sub === null || sub === "review" || sub === "compact") return undefined;
  if (typeof sub === "object" && sub.other === "guardian" && Object.keys(sub).length === 1) return undefined;
  const spawn = typeof sub === "object" ? sub.thread_spawn : undefined;
  if (!spawn || typeof spawn !== "object") return { parent: "unknown", role: {} };
  const id = spawn.parent_thread_id;
  const parent: SessionRef | "unknown" = typeof id === "string" && id ? { agent: "codex", sessionId: id } : "unknown";
  const nickname = typeof spawn.agent_nickname === "string" ? titleFrom(spawn.agent_nickname) : undefined;
  const segment = typeof spawn.agent_path === "string" ? (spawn.agent_path.split("/").filter(Boolean).at(-1) ?? "") : "";
  const words = titleFrom(segment.replace(/[_-]+/g, " "));
  const task = words && words[0].toUpperCase() + words.slice(1);
  const role: SessionRole = { ...(task && { task }), ...(nickname && { nickname }) };
  const name = titleFrom([task, nickname].filter(Boolean).join(" · "));
  return { parent, role, ...(name && { name }) };
}

const clip = (text: string, max = 1500) => (text.length > max ? text.slice(0, max) + `\n… (${text.length - max} more characters)` : text);

/**
 * Codex Desktop's running summary (codex_app's update_running_summary): one objective per stretch of work, named as
 * [doing, done, subject] or as two whole headings. Any other shape is one the app refuses.
 */
export function summaryHeading(labels: unknown): { active: string; done: string } | undefined {
  if (!Array.isArray(labels) || !labels.every((l) => typeof l === "string" && l.trim() && !/[\r\n]/.test(l))) return;
  const [doing, done, subject] = labels.map((l: string) => l.trim());
  if (labels.length === 3) return { active: doing + " " + subject, done: done + " " + subject };
  if (labels.length === 2) return { active: doing, done };
}

/** A completed running-summary call that the app accepted, from its native item event. */
function runningSummary(p: any) {
  const item = p?.type === "item_completed" ? p.item : undefined;
  if (item?.type !== "McpToolCall" || item.server !== "codex_app" || item.tool !== "update_running_summary") return;
  if (item.status !== "completed" || item.result?.isError !== false) return;
  return summaryHeading(item.arguments?.labels);
}

/** Running-summary headings have no transcript row of their own: their source view is made on demand. */
const SUMMARY_SOURCE = "codex-summary:";

function codexPlans(sessionId: string): PlanAdapter {
  const plan = new PlanReader();
  const pending = new Map<string, { source: string; rows: PlanInput[] }>();
  let startedAt: number | undefined;
  let own = false;
  return {
    plan,
    read(v, offset) {
      const p = v.payload;
      if (!p) return;
      if (v.type === "session_meta" && !own && p.id === sessionId) {
        own = true;
        startedAt = toMs(p.timestamp) ?? toMs(v.timestamp);
      }
      const at = toMs(v.timestamp);
      if (!own || (at ?? 0) < (startedAt ?? 0)) return;
      plan.advance(at);
      if (v.type === "event_msg" && p.type === "task_started") {
        const id = p.turn_id ?? "o" + offset;
        if (plan.run?.id !== id) pending.clear();
        plan.start(id, undefined, at);
      }
      if (!plan.active || !plan.run) return;
      if (v.type === "event_msg") {
        if (p.turn_id && p.turn_id !== plan.run.id) return;
        if (p.type === "plan_update") {
          const rows = planInputs(p.plan, "step");
          if (rows) {
            // When both forms are logged, the native notification and tool acknowledgement describe one revision.
            const matches = [...pending.values()].filter(
              (call) => call.rows.length === rows.length && call.rows.every((r, i) => r.text === rows[i].text && r.status === rows[i].status),
            );
            const source = matches.length === 1 ? matches[0].source : "native-plan:" + offset;
            plan.snapshot(source, rows, { via: "update_plan", at });
          }
        }
        // Batched with other calls in one exec: the item event is the call's own, with its own result.
        const heading = runningSummary(p);
        if (heading) plan.heading(SUMMARY_SOURCE + offset, heading, { via: "update_running_summary", at });
        if (p.type === "task_complete") plan.end("ended");
        if (p.type === "turn_aborted") plan.end("interrupted");
        if (p.type === "user_message" && !plan.run.objective && typeof p.message === "string") plan.run.objective = p.message;
        return;
      }
      if (v.type !== "response_item") return;
      if (!plan.run.objective && p.type === "message" && p.role === "user" && userWords(p))
        plan.run.objective = p.content
          ?.filter((c: any) => c?.type === "input_text")
          .map((c: any) => c.text)
          .join("\n");
      if (typeof p.call_id !== "string") return;
      if (p.type === "function_call" && (p.name === "update_plan" || p.name === "functions.update_plan") && (!p.namespace || p.namespace === "functions")) {
        let args;
        try {
          args = JSON.parse(p.arguments);
        } catch {
          return;
        }
        const rows = planInputs(args?.plan, "step");
        if (rows) pending.set(p.call_id, { source: p.id ?? "o" + offset, rows });
      }
      if (p.type === "function_call_output") {
        const call = pending.get(p.call_id);
        pending.delete(p.call_id);
        if (call && typeof p.output === "string" && /^Plan updated\.?$/i.test(p.output.trim()))
          plan.snapshot(call.source, call.rows, { via: "update_plan", at });
      }
    },
  };
}

export const codex: Agent = {
  planReader: codexPlans,
  id: "codex",
  name: "Codex",
  reportsOwnership: true,

  discover() {
    return [...findFiles(join(config.codexHome, "sessions"), isRollout), ...findFiles(join(config.codexHome, "archived_sessions"), isRollout)];
  },

  parseLine(v, line, sink) {
    const s = line.state;
    const payload = v.payload ?? {};
    const at = toMs(v.timestamp);

    // The first session_meta is the rollout's own; a fork repeats its parent's after it.
    if (v.type === "session_meta" && !s.sessionId && typeof payload.id === "string") {
      s.sessionId = payload.id;
      s.startedAt = toMs(payload.timestamp) ?? at;
      s.provider = payload.model_provider ?? "openai";
      const spawn = codexSpawn(payload);
      sink.session({
        sessionId: payload.id,
        file: line.path,
        cwd: payload.cwd,
        client: typeof payload.originator === "string" ? payload.originator : undefined,
        at: s.startedAt,
        // The header always says whether the thread is subordinate ("none": it isn't).
        parent: spawn?.parent ?? "none",
        ...(spawn && { role: spawn.role, ...(spawn.name && { title: { text: spawn.name, rank: 1 as const } }) }),
      });
    }
    if (!s.sessionId) return;
    // Lines older than the session itself were copied from the session it forked.
    const inherited = at !== undefined && s.startedAt !== undefined && at < s.startedAt;
    // Each line names the file: a rollout archived and restored is read on from where it was, past its header.
    if (!inherited && at !== undefined) sink.session({ sessionId: s.sessionId, file: line.path, at });

    if (v.type === "turn_context" && typeof payload.model === "string") s.model = payload.model;

    // What was copied stands before the session's first turn. After that a turn mark is its own, also when the
    // computer's clock was set back to before the session began.
    if (!inherited && v.type === "event_msg" && payload.type === "task_started") s.began = true;
    if ((!inherited || s.began) && v.type === "event_msg") {
      // Codex names each turn (turn_id): two tasks are two turns however close their starts, and an end is its own turn's.
      const turn = typeof payload.turn_id === "string" && payload.turn_id ? { turn: payload.turn_id as string } : {};
      if (payload.type === "task_started") sink.turn?.({ sessionId: s.sessionId, phase: "start", at, ...turn });
      // How a turn ends in a rollout. A completed task that carries an error failed (its codex_error_info names
      // the kind; "usage_limit_exceeded" is Codex's name for the plan's limit). An aborted turn gives its reason:
      // "interrupted" is someone stopping it. Any other reason says only that the turn ended.
      else if (payload.type === "task_complete")
        sink.turn?.({
          sessionId: s.sessionId,
          phase: "end",
          at,
          ended: !payload.error ? "finished" : payload.error.codex_error_info === "usage_limit_exceeded" ? "usage-limit" : "error",
          ...turn,
        });
      else if (payload.type === "turn_aborted")
        sink.turn?.({ sessionId: s.sessionId, phase: "end", at, ...(payload.reason === "interrupted" && { ended: "stopped" as const }), ...turn });
    }
    if (!inherited && v.type === "event_msg") {
      let words: string | undefined;
      if (payload.type === "user_message") words = payload.message;
      else if (payload.type === "item_completed" && payload.item?.type === "UserMessage") {
        words = (payload.item.content ?? []).find((p: any) => p?.type === "text")?.text;
      }
      const title = typeof words === "string" ? titleFrom(words) : undefined;
      if (title) sink.session({ sessionId: s.sessionId, title: { text: title, rank: 2 } });
    }

    if (v.type !== "event_msg" || payload.type !== "token_count") return;
    const info = payload.info;
    const total = info?.total_token_usage;
    if (typeof total?.input_tokens !== "number" || typeof total?.output_tokens !== "number") return;
    const next = readTotals(total);
    const prev: Tokens | undefined = s.prev;
    s.prev = next;
    const reset = prev && (next.input < prev.input || next.output < prev.output || next.cacheRead < prev.cacheRead);
    const delta: Tokens =
      prev && !reset
        ? {
            input: next.input - prev.input,
            output: next.output - prev.output,
            reasoning: Math.max(0, next.reasoning - prev.reasoning),
            cacheRead: Math.max(0, next.cacheRead - prev.cacheRead),
            cacheWrite: Math.max(0, next.cacheWrite - prev.cacheWrite),
          }
        : info?.last_token_usage
          ? readTotals(info.last_token_usage)
          : next;
    if ((delta.input === 0 && delta.output === 0) || inherited || at === undefined) return;

    const model = s.model ? (s.provider && s.provider !== "openai" ? `${s.model}#${s.provider}` : s.model) : "Unknown";
    sink.event(
      {
        // The file name survives a move to archived_sessions, so the key does too.
        key: `codex:${basename(line.path)}:${line.offset}`,
        sessionId: s.sessionId,
        model,
        at,
        // Codex's input includes the cached part; the ledger keeps them apart.
        input: Math.max(0, delta.input - delta.cacheRead - delta.cacheWrite),
        output: delta.output,
        reasoning: Math.min(delta.reasoning, delta.output),
        cacheRead: delta.cacheRead,
        cacheWrite: delta.cacheWrite,
      },
      "replace",
    );
  },

  items(v, offset, source) {
    // A notification without a matching tool row has a source view on demand.
    if (source === "native-plan:" + offset && v.type === "event_msg" && v.payload?.type === "plan_update" && planInputs(v.payload.plan, "step")) {
      return [
        {
          id: source,
          role: "tool",
          planEvent: true,
          at: toMs(v.timestamp),
          text: v.payload.plan.map((s: { step: string; status: string }) => s.step + " (" + s.status + ")").join("\n"),
        },
      ];
    }
    const heading = source === SUMMARY_SOURCE + offset && v.type === "event_msg" ? runningSummary(v.payload) : undefined;
    if (heading) return [{ id: source!, role: "tool", planEvent: true, at: toMs(v.timestamp), text: "Running summary: " + heading.active }];
    if (v.type !== "response_item") return [];
    const p = v.payload ?? {};
    const id = p.id ?? `o${offset}`;
    const at = toMs(v.timestamp);
    const rows: ConversationItem[] = [];
    switch (p.type) {
      case "message": {
        if (p.role !== "user" && p.role !== "assistant") break;
        if (p.role === "user" && !userWords(p)) break;
        const text = (p.content ?? [])
          .filter((c: any) => c?.type === "input_text" || c?.type === "output_text")
          .map((c: any) => c.text)
          .join("\n");
        // A question reply reads as the questions and their answers.
        const reply = p.role === "user" ? questionReplyText(text) : undefined;
        if (text.trim()) rows.push({ id, role: p.role, at, text: reply ?? text });
        break;
      }
      case "function_call":
      case "custom_tool_call":
        rows.push({ id, role: "assistant", at, tool: { name: String(p.name ?? "tool"), input: clip(String(p.arguments ?? p.input ?? "")) } });
        break;
      case "local_shell_call":
        rows.push({ id, role: "assistant", at, tool: { name: "shell", input: clip(JSON.stringify(p.action ?? {})) } });
        break;
      case "function_call_output":
      case "custom_tool_call_output": {
        const out = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
        rows.push({ id, role: "tool", at, text: clip(out) });
        break;
      }
    }
    return rows;
  },
};

/**
 * Threads Codex Desktop copied in from other agents (its "import sessions"
 * feature: Claude Code conversations rewritten as rollouts), by thread id.
 * They carry no Codex calls of their own until the user continues them.
 */
let imports: { mtime: number; ids: Set<string> } | null = null;
export function codexImportedThreads(home = config.codexHome): Set<string> {
  const path = join(home, "external_agent_session_imports.json");
  const mtime = statOrNull(path)?.mtimeMs ?? 0;
  if (imports?.mtime === mtime) return imports.ids;
  const ids = new Set<string>();
  try {
    for (const r of JSON.parse(readFileSync(path, "utf8"))?.records ?? []) {
      if (typeof r?.imported_thread_id === "string") ids.add(r.imported_thread_id);
    }
  } catch {} // being rewritten: read again when its time changes
  imports = { mtime, ids };
  return ids;
}

/**
 * Whether a rollout's last turn is still going: task_started with no
 * task_complete or turn_aborted after it, but for one of another turn
 * (runsOn). Null when the end of the file names no turn at all (an old Codex).
 * Read from the file's end, again only when it changed: by size as well as
 * time, since Windows doesn't move the modified time of a file Codex keeps
 * open while it appends.
 */
const turns = new Map<string, { stamp: string; size: number; open: boolean | null }>();
const TURN_SCAN_CHUNK = 256 * 1024;
const TURN_SCAN_MAX = 16 * 1024 * 1024;
const TURN_EVENT = /"type":"event_msg","payload":\{"type":"(task_started|task_complete|turn_aborted)"/g;
/** Codex writes the turn's id among an event's first keys, before anything long. (Never text: quotes in it are escaped.) */
const TURN_ID = /^[^\n]{0,512}?"turn_id":"([^"]+)"/;

/**
 * Whether the last turn runs on although the last turn event is an end: Codex can write the abort of one turn after
 * the next has begun, and names the turn it is of (lastTurnOpen). Read back to the last turn's start, and further
 * only where the end isn't its own.
 */
function runsOn(fd: number, size: number): boolean {
  let marks: Array<Pick<TurnMark, "phase" | "turn">> = [];
  const floor = Math.max(0, size - TURN_SCAN_MAX);
  for (let end = size; end > floor; end -= TURN_SCAN_CHUNK) {
    const start = Math.max(floor, end - TURN_SCAN_CHUNK);
    const buf = Buffer.alloc(Math.min(size, end + 1024) - start); // overlap, so an event across two chunks is read whole
    readSync(fd, buf, 0, buf.length, start);
    const text = buf.toString("latin1"); // a character a byte: an event in the overlap was read with the chunk after
    const events = [...text.matchAll(TURN_EVENT)].filter((m) => start + m.index < end);
    marks = [
      ...events.map((m) => {
        const after = m.index + m[0].length;
        return { phase: m[1] === "task_started" ? ("start" as const) : ("end" as const), turn: TURN_ID.exec(text.slice(after, after + 1024))?.[1] };
      }),
      ...marks,
    ];
    if (marks.some((m) => m.turn === undefined)) return false;
    const last = marks.findLast((m) => m.phase === "start");
    if (last && marks.some((m) => m.phase === "end" && m.turn === last.turn)) break;
  }
  return lastTurnOpen(marks);
}

export function codexTurnOpen(file: string): boolean | null {
  const stat = statOrNull(file);
  if (!stat) return null;
  const stamp = `${stat.size}:${stat.mtimeMs}`;
  const known = turns.get(file);
  if (known?.stamp === stamp) return known.open;
  // Only what was appended since a reading that found an event, and a little before it: the file may have ended in the
  // middle of an event then. Otherwise backwards, chunk by chunk, up to a bound: a long turn can write far more than
  // one chunk after its task_started.
  const from = known && known.open !== null && known.size <= stat.size ? Math.max(0, known.size - 1024) : 0;
  const floor = Math.max(from, stat.size - TURN_SCAN_MAX);
  let open: boolean | null = null;
  try {
    const fd = openSync(file, "r");
    try {
      for (let end = stat.size; end > floor && open === null; end -= TURN_SCAN_CHUNK) {
        const start = Math.max(floor, end - TURN_SCAN_CHUNK);
        const stop = Math.min(stat.size, end + 1024); // overlap, so an event across two chunks is read whole
        const buf = Buffer.alloc(stop - start);
        readSync(fd, buf, 0, buf.length, start);
        const kinds = [...buf.toString("utf8").matchAll(TURN_EVENT)];
        const last = kinds.at(-1)?.[1];
        if (last) open = last === "task_started" || runsOn(fd, stat.size);
      }
    } finally {
      closeSync(fd);
    }
    if (open === null && from > 0) open = known!.open; // nothing new since: the turn is as it was
  } catch {} // unreadable for now: the state stays unknown
  turns.set(file, { stamp, size: stat.size, open });
  return open;
}

/**
 * Whether a rollout is Codex's approval reviewer ("guardian"): a thread Codex
 * starts on its own to judge a planned action in another thread, not a
 * conversation the user has. Its header says so (thread_source
 * "guardian_review", source.subagent.other "guardian"). Read once per file.
 */
const reviewers = new Map<string, boolean>();

/** Whether a rollout is one the person archived in Codex (Codex moves it to archived_sessions). */
export function codexIsArchived(file: string | null | undefined): boolean {
  return !!file && /[\\/]archived_sessions[\\/]/.test(file);
}

export function codexIsReviewer(file: string | null | undefined): boolean {
  if (!file) return false;
  const known = reviewers.get(file);
  if (known !== undefined) return known;
  let reviewer = false;
  let fd: number | undefined;
  try {
    fd = openSync(file, "r");
    const buf = Buffer.alloc(64 * 1024);
    const n = readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, n).toString("utf8");
    const first = text.slice(0, text.indexOf("\n") >= 0 ? text.indexOf("\n") : text.length);
    // The header can be long (base instructions): look at its own fields when it's whole, else by name.
    try {
      const meta = JSON.parse(first)?.payload ?? {};
      reviewer = meta.thread_source === "guardian_review" || meta.source?.subagent?.other === "guardian";
    } catch {
      reviewer = /"thread_source":"guardian_review"/.test(text) || /"subagent":\{"other":"guardian"\}/.test(text);
    }
  } catch {
    return false; // unreadable now: ask again next time
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  reviewers.set(file, reviewer);
  return reviewer;
}

/**
 * Whether a Codex thread is hidden from the person, and so from messaging (docs/stage-7-design.md §7.3): Codex's
 * approval reviewer threads (not conversations), threads archived in Codex, and copies Codex imported from other
 * agents until they're used in Codex (`used`: the thread has model calls of its own). Their tokens still count.
 */
export function codexThreadHidden(thread: string, file: string | null | undefined, used: boolean, imported: Set<string> = codexImportedThreads()): boolean {
  return codexIsReviewer(file) || codexIsArchived(file) || (imported.has(thread) && !used);
}
