import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import type { SessionView } from "../api-types.ts";
import type { ConversationItem } from "./types.ts";

export const antigravityDb = () => join(process.env.ANTIGRAVITY_HOME ?? join(homedir(), ".gemini", "antigravity"), "conversation_summaries.db");

function readIndex<T>(path: string, fallback: T, read: (db: DatabaseSync) => T): T {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    return read(db);
  } catch {
    // The index may be missing, busy, or from a different Desktop version.
    return fallback;
  } finally {
    db?.close();
  }
}

function workspace(value: unknown): string | null {
  try {
    const [uri] = JSON.parse(String(value));
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

export function antigravitySessions(limit: number, id?: string, path = antigravityDb()): SessionView[] {
  return readIndex<SessionView[]>(path, [], (db) => {
    const rows = db
      .prepare(`SELECT conversation_id, title, preview, workspace_uris, last_modified_time FROM conversation_summaries
      ${id === undefined ? "" : "WHERE conversation_id = ?"} ORDER BY last_modified_time DESC LIMIT ?`)
      .all(...(id === undefined ? [] : [id]), limit);
    return rows.map((row) => {
      const sessionId = String(row.conversation_id);
      const updated = Date.parse(
        String(row.last_modified_time)
          .replace(" ", "T")
          .replace(/(\.\d{3})\d+/, "$1"),
      );
      return {
        sessionId,
        key: `antigravity:${sessionId}`,
        agent: "antigravity",
        title:
          String(row.title || row.preview || "")
            .trim()
            .slice(0, 160) || null,
        cwd: workspace(row.workspace_uris),
        client: "Antigravity Desktop",
        startedAt: null,
        updatedAt: Number.isFinite(updated) ? updated : null,
        state: "closed",
        reachable: false,
        model: null,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, calls: 0, total: 0 },
      };
    });
  });
}

function messages(body: unknown, offsets: unknown, role: "user" | "assistant", chunk: number) {
  if (typeof body !== "string" || !body) return [];
  const bytes = Buffer.from(body);
  let pairs: unknown;
  try {
    pairs = JSON.parse(offsets instanceof Uint8Array ? Buffer.from(offsets).toString() : String(offsets));
  } catch {
    return [];
  }
  if (!Array.isArray(pairs)) return [];
  let previous = -1;
  for (const pair of pairs) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !pair.every(Number.isSafeInteger) ||
      pair[0] < 0 ||
      pair[1] < 0 ||
      pair[1] < previous ||
      pair[1] > bytes.length
    )
      return [];
    previous = pair[1];
  }
  return pairs.flatMap(([step, start], i) => {
    const text = bytes
      .subarray(start, pairs[i + 1]?.[1] ?? bytes.length)
      .toString("utf8")
      .trim();
    return text ? [{ step, item: { role, text, id: `${chunk}:${step}:${role}` } }] : [];
  });
}

// Sidecar sends appear as SYSTEM_MESSAGE steps. Match their envelope to a
// message written by our sidecar before showing it as the user's words.
function sidecarRecords(id: string, dbPath: string, strict: boolean) {
  if (!/^[\w-]{1,128}$/.test(id)) return;
  const root = join(dirname(dbPath), "brain", id, ".system_generated");
  const files = readdirSync(join(root, "messages")).filter((file) => /^[\da-f-]{36}\.json$/i.test(file));
  const sent = new Map<string, { text: string; at: number; file: string }>();
  const duplicates = new Set<string>();
  for (const file of files) {
    try {
      const msg = JSON.parse(readFileSync(join(root, "messages", file), "utf8"));
      if (msg.sourceMetadata?.sidecar?.sidecarId !== "agent-connector-replies" || msg.recipient !== id || typeof msg.content !== "string") continue;
      const at = Date.parse(msg.timestamp);
      if (!Number.isFinite(at)) continue;
      const key = Math.floor(at / 1000) + ":" + msg.content;
      if (sent.has(key)) duplicates.add(key);
      sent.set(key, { text: msg.content, at, file });
    } catch (e) {
      if (strict) throw e;
    }
  }
  const steps = new Map<number, ConversationItem>();
  const matches: { file: string; step: number; at: number; text: string }[] = [];
  if (!strict && !sent.size) return;
  let last = -1;
  const seen = new Set<number>();
  const transcript = readFileSync(join(root, "logs", "transcript.jsonl"), "utf8");
  for (const line of transcript.split("\n")) {
    if (!line.trim() || (!strict && !line.includes("SYSTEM_MESSAGE"))) continue;
    try {
      const row = JSON.parse(line);
      if (!Number.isSafeInteger(row.step_index) || row.step_index < 0) continue;
      if (strict && seen.has(row.step_index)) throw Error("Ambiguous transcript step.");
      if (strict) seen.add(row.step_index);
      last = Math.max(last, row.step_index);
      if (row.source !== "SYSTEM" || row.type !== "SYSTEM_MESSAGE" || typeof row.content !== "string") continue;
      const envelope = /(?:^|\n)\[Message\] timestamp=(\S+) sender=system priority=\S+ content=([\s\S]*?)\r?\n<\/SYSTEM_MESSAGE>\s*$/.exec(row.content);
      if (!envelope) continue;
      const key = Math.floor(Date.parse(envelope[1]) / 1000) + ":" + envelope[2];
      const item = sent.get(key);
      if (!item) continue;
      steps.set(row.step_index, { text: item.text, at: item.at, role: "user", id: "sidecar-step:" + row.step_index });
      if (strict && !duplicates.has(key)) matches.push({ ...item, step: row.step_index });
    } catch (e) {
      if (strict) throw e;
    }
  }
  return { steps, files: new Set(files.map((file) => file.toLowerCase())), last, matches, sent };
}

function connectorSteps(id: string, dbPath: string) {
  try {
    return sidecarRecords(id, dbPath, false)?.steps ?? new Map<number, ConversationItem>();
  } catch {
    return new Map<number, ConversationItem>();
  }
}

// Capture before handoff. The transcript rounds timestamps to seconds, so a
// same-second collision cannot prove which message produced the step.
export function desktopEvidence(id: string, dbPath: string, text: string) {
  const snapshot = sidecarRecords(id, dbPath, true);
  if (!snapshot) return;
  const { files, last } = snapshot;
  const at = Date.now();
  return (messageId: string) => {
    const file = messageId + ".json";
    if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(messageId) || files.has(file.toLowerCase())) return;
    const after = sidecarRecords(id, dbPath, true);
    if (!after) return;
    const fresh = [...after.sent.values()].some((item) => item.file === file && item.at >= at && item.at <= Date.now() && item.text === text);
    if (!fresh) return;
    const matches = after.matches.filter((item) => item.file === file);
    return { step: matches.length === 1 && matches[0].step > last ? matches[0].step : undefined };
  };
}

export function desktopConfirmation(id: string, dbPath: string, text: string) {
  const evidence = desktopEvidence(id, dbPath, text);
  if (evidence) return (messageId: string) => evidence(messageId)?.step !== undefined;
}

export function antigravityConversation(id: string, limit: number, path = antigravityDb()): ConversationItem[] | null {
  return readIndex<ConversationItem[] | null>(path, null, (db) => {
    if (!db.prepare("SELECT 1 FROM conversation_summaries WHERE conversation_id = ?").get(id)) return null;
    const rows = db
      .prepare(
        "SELECT chunk_index,user_body,agent_body,user_step_byte_offsets,agent_step_byte_offsets FROM conversations_fts WHERE conversation_id = ? AND chunk_index >= 0 ORDER BY chunk_index",
      )
      .all(id);
    const indexed = rows.flatMap((r) => [
      ...messages(r.user_body, r.user_step_byte_offsets, "user", Number(r.chunk_index)),
      ...messages(r.agent_body, r.agent_step_byte_offsets, "assistant", Number(r.chunk_index)),
    ]);
    const sent = connectorSteps(id, path);
    for (const entry of indexed) if (entry.item.role === "user") sent.delete(entry.step);
    return [...indexed, ...Array.from(sent, ([step, item]) => ({ step, item }))]
      .sort((a, b) => a.step - b.step)
      .slice(-limit)
      .map((entry) => entry.item);
  });
}
