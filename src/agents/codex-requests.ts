// Codex's PermissionRequest hook: the same request and reply as Claude Code's
// (tool_name, tool_input, session_id, cwd, transcript_path; the reply is
// hookSpecificOutput.decision), with Codex's own tools. Codex has no
// "always allow" rules to offer, so a card has Allow and Deny only. Rules
// follow agent-hud-open's agents/src/hooks/request.rs and
// platform/src/hooks/reviewer.rs.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { parseClaudeRequest, type ParsedRequest } from "./claude-requests.ts";

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const cap = (s: string, n = 2048) => (s.length > n ? s.slice(0, n) + "…" : s);

/** Other names Codex (and the agents it borrowed from) gives the same tools. */
const TOOL_KINDS: Record<string, string> = {
  run_command: "Bash",
  run_shell_command: "Bash",
  exec: "Bash",
  exec_command: "Bash",
  shell: "Bash",
  bash: "Bash",
  ApplyPatch: "apply_patch",
  edit: "Edit",
  write_file: "Write",
  read_file: "Read",
  web_fetch: "WebFetch",
  web_search: "WebSearch",
};

/** A command Codex may send as an argument list. */
const commandOf = (input: any): string | undefined =>
  Array.isArray(input?.command) ? input.command.map(String).join(" ") : str(input?.command);

/** What `request_permissions` asks for, a line each: network, and each folder with its access. */
function requestedPermissions(p: any): string | undefined {
  const lines: string[] = [];
  if (p?.network?.enabled === true) lines.push("network: on");
  const files = p?.file_system ?? {};
  for (const access of ["read", "write"]) for (const path of Array.isArray(files[access]) ? files[access] : []) if (typeof path === "string") lines.push(`${access}: ${path}`);
  for (const e of Array.isArray(files.entries) ? files.entries : []) {
    const path = typeof e?.path === "string" ? e.path : typeof e?.path?.path === "string" ? e.path.path : JSON.stringify(e?.path);
    lines.push(`${e?.access ?? "access"}: ${path}`);
  }
  return lines.length ? lines.join("\n") : undefined;
}

export function parseCodexRequest(payload: any): ParsedRequest | undefined {
  const raw = str(payload?.tool_name) ?? "";
  const tool = TOOL_KINDS[raw] ?? raw;
  const input = payload?.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
  const command = commandOf(input);
  // Read as Claude Code's, with the tool's common name and a text command.
  const parsed = parseClaudeRequest({ ...payload, tool_name: tool || "Tool", tool_input: command && tool === "Bash" ? { ...input, command } : input, permission_suggestions: [] });
  if (!parsed) return undefined;
  if (tool === "apply_patch") {
    parsed.summary = str(input.description) ?? "Apply file changes";
    parsed.detail = command ?? str(input.patch) ?? str(input.input) ? cap(command ?? str(input.patch) ?? str(input.input)!) : parsed.detail;
  } else if (tool === "request_permissions") {
    parsed.summary = str(input.reason) ?? "Extra permissions";
    parsed.detail = requestedPermissions(input.permissions) ?? parsed.detail;
  }
  parsed.turnId = str(payload?.turn_id);
  parsed.callId = str(payload?.tool_use_id) ?? str(payload?.call_id) ?? str(payload?.tool_call_id);
  // Questions and plans are Claude Code's: in Codex every card is a permission.
  parsed.kind = "permission";
  parsed.questions = [];
  parsed.plan = undefined;
  parsed.alwaysRule = undefined;
  return parsed;
}

/**
 * Whether this exact turn's approvals go to the user. Codex runs the hook
 * even when another reviewer decides, so a card is held only when the turn's
 * context in its session log says `approvals_reviewer: "user"`. Read from the
 * log's end, at most 64 MB, newest first.
 */
export function codexReviewerIsUser(payload: any): boolean {
  const turn = str(payload?.turn_id);
  const path = str(payload?.transcript_path);
  if (!turn || !path) return false;
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const block = 256 * 1024;
    let end = size;
    let carry = "";
    while (end > 0 && size - end < 64 * 1024 * 1024) {
      const start = Math.max(0, end - block);
      const buf = Buffer.alloc(end - start);
      readSync(fd, buf, 0, buf.length, start);
      const lines = (buf.toString("utf8") + carry).split("\n");
      carry = start > 0 ? lines.shift()! : "";
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.includes('"turn_context"') || !line.includes(turn)) continue;
        try {
          const record = JSON.parse(line);
          if (record?.type === "turn_context" && record?.payload?.turn_id === turn) return record.payload.approvals_reviewer === "user";
        } catch {}
      }
      end = start;
    }
    if (carry) {
      try {
        const record = JSON.parse(carry);
        if (record?.type === "turn_context" && record?.payload?.turn_id === turn) return record.payload.approvals_reviewer === "user";
      } catch {}
    }
  } catch {
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return false;
}

/**
 * Whether a waiting Codex request was answered in Codex itself: its tool call
 * has a result in the session log (matched by call id when the hook named
 * one), or its turn ended. Reads the log's last megabyte; a cache on size and
 * modified time keeps unchanged logs from being read again.
 */
const settledCache = new Map<string, { stamp: string; settled: boolean }>();
export function codexSettled(r: { id: string; transcriptPath?: string; turnId?: string; callId?: string; createdAt: number }): boolean {
  if (!r.transcriptPath || (!r.turnId && !r.callId)) return false;
  let fd: number | undefined;
  try {
    fd = openSync(r.transcriptPath, "r");
    const st = fstatSync(fd);
    const stamp = `${st.size}:${st.mtimeMs}`;
    const known = settledCache.get(r.id);
    if (known?.stamp === stamp) return known.settled;
    const length = Math.min(st.size, 1024 * 1024);
    const buf = Buffer.alloc(length);
    readSync(fd, buf, 0, length, st.size - length);
    let settled = false;
    for (const line of buf.toString("utf8").split("
")) {
      if (!line.includes(r.callId ?? r.turnId!)) continue;
      let rec: any;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const at = Date.parse(rec?.timestamp ?? "");
      if (!(at >= r.createdAt - 1000)) continue;
      const p = rec?.payload ?? {};
      const output = rec?.type === "response_item" && (p.type === "function_call_output" || p.type === "custom_tool_call_output") && p.call_id === r.callId;
      const ended = rec?.type === "event_msg" && (p.type === "task_complete" || p.type === "turn_aborted") && p.turn_id === r.turnId;
      if ((r.callId && output) || ended) {
        settled = true;
        break;
      }
    }
    settledCache.set(r.id, { stamp, settled });
    if (settledCache.size > 200) settledCache.delete(settledCache.keys().next().value!);
    return settled;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
