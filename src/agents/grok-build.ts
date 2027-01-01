// Externally launched Grok Build sessions: the Cursor/Grok host daemon keeps one
// folder per session under ~/.grok/agent-host-daemon/sessions/<id>/, with
// meta.json rewritten whole (often with no trailing newline). Conversation
// text, when the host has written it, is jsonl under
// projects/<encoded workspace>/agent-transcripts/<id>/<id>.jsonl.
//
// Live sessions keep their conversation in session.sqlite as encrypted blobs.
// Those files are never opened: discovery reads meta.json, and a conversation
// is shown only from a transcript the host has already written in the clear.
//
// Finding a session here is not identity, messaging authority or Team permission.
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { config } from "../config.ts";
import type { Db } from "../db.ts";
import { findFiles } from "../files.ts";
import { titleFrom, type Agent, type ConversationItem, type Line } from "./types.ts";

const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const META = "meta.json";

export const grokBuildRoot = (home = config.grokHome) => join(home, "agent-host-daemon");
export const grokBuildSessions = (home = config.grokHome) => join(grokBuildRoot(home), "sessions");
export const grokBuildProjects = (home = config.grokHome) => join(grokBuildRoot(home), "projects");

/** New ledger ids are lowercase. Keep the original key for an already organized session. */
export function grokBuildId(sessionId: string): string | undefined {
  return ID.test(sessionId) ? sessionId.toLowerCase() : undefined;
}

/** Older drafts could index both spellings. Keep the first key and its owner references. */
export function grokBuildAliases(db: Db) {
  const aliases = new Map<string, string>();
  const rows = db.prepare("SELECT session_id FROM sessions WHERE key GLOB 'grok-build:*' ORDER BY rowid");
  for (const row of rows.all()) {
    const id = String(row.session_id);
    if (!aliases.has(id.toLowerCase())) aliases.set(id.toLowerCase(), id);
  }
  return aliases;
}

/** The host's project folder name for one workspace path. */
export function grokBuildProjectKey(cwd: string): string {
  return cwd
    .replace(/:/g, "")
    .replace(/[\\/.]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

// Host encoding is lossy. Never infer workspace identity from a project directory alone.
// Keep one exact path per encoded name, or null once more than one path has claimed it.
const fold = (name: string) => (process.platform === "win32" ? name.toLowerCase() : name);
// The transcript volume can be case-insensitive even when the workspace volume is not.
const projectName = (cwd: string) => grokBuildProjectKey(cwd).toLowerCase();

function rememberDocument(line: Line, id: string, paths: unknown) {
  const bindings = new Map<string, string | null>(line.state.projects);
  const remember = (name: string, cwd: string | null) => {
    bindings.set(name, bindings.has(name) && bindings.get(name) !== cwd ? null : cwd);
  };
  const observe = (path: unknown) => {
    if (typeof path === "string" && isAbsolute(path)) remember(projectName(path), fold(resolve(path)));
  };
  // Include the last indexed file even when the host changes folder spelling and back.
  const prior = line.priorDocuments?.(id) ?? [];
  line.state.sessionId = prior[0]?.session_id ?? id;
  for (const row of prior) {
    for (const [name, cwd] of JSON.parse(row.state ?? "{}").projects ?? []) remember(name, cwd);
    observe(row.cwd);
  }
  if (Array.isArray(paths)) paths.forEach(observe);
  line.state.projects = [...bindings];
  return line.state.sessionId as string;
}

export function boundWorkspace(state: string | null, id: string, cwd: string | null) {
  if (!cwd || !state) return null;
  const record = JSON.parse(state);
  return record.sessionId === id && new Map(record.projects).get(projectName(cwd)) === fold(resolve(cwd)) ? cwd : null;
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return undefined;
  }
}

function ordinary(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function namedFolder(root: string, sessionId: string): string | undefined {
  const id = grokBuildId(sessionId);
  if (!id) return undefined;
  for (const name of [sessionId, id]) {
    const path = join(root, name);
    if (ordinary(path)?.isDirectory()) return path;
  }
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.toLowerCase() === id) return join(root, entry.name);
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/** The session folder, when the id is a session id and the host has that folder. */
export function grokBuildSessionFolder(sessionId: string, home = config.grokHome): string | undefined {
  return namedFolder(grokBuildSessions(home), sessionId);
}

/** Discovery metadata: schema 1, and a session id that matches the folder and the requested id. */
export function grokBuildValidMeta(sessionId: string, home = config.grokHome): any {
  const id = grokBuildId(sessionId);
  const folder = grokBuildSessionFolder(sessionId, home);
  if (!id || !folder) return undefined;
  const path = join(folder, META);
  const file = ordinary(path);
  if (!file?.isFile() || file.size > 4 * 1024 * 1024) return undefined;
  const meta = readJson(path);
  if (meta?.schemaVersion !== 1 || typeof meta.sessionId !== "string" || !ID.test(meta.sessionId)) return undefined;
  if (basename(folder).toLowerCase() !== meta.sessionId.toLowerCase() || meta.sessionId.toLowerCase() !== id) return undefined;
  return meta;
}

/** One workspace path, or none when the host named several or none that can be used. */
export function grokBuildCwd(meta: any): string | undefined {
  const paths = meta?.workspacePaths;
  if (!Array.isArray(paths) || paths.length !== 1) return undefined;
  const cwd = paths[0];
  return typeof cwd === "string" && cwd && isAbsolute(cwd) ? cwd : undefined;
}

/** Resolve only the indexed workspace. Ignore other projects even if their transcript id matches. */
function transcript(sessionId: string, cwd: string, home: string): string | undefined {
  const project = grokBuildProjectKey(cwd);
  if (!project) return undefined;
  const root = join(grokBuildProjects(home), project);
  const transcripts = join(root, "agent-transcripts");
  if (!ordinary(root)?.isDirectory() || !ordinary(transcripts)?.isDirectory()) return undefined;
  const folder = namedFolder(transcripts, sessionId);
  if (!folder) return undefined;
  for (const name of [basename(folder), sessionId.toLowerCase()]) {
    const path = join(folder, name + ".jsonl");
    if (ordinary(path)?.isFile()) return path;
  }
  return undefined;
}

function clip(text: string, max = 1500) {
  return text.length > max ? text.slice(0, max) + `\n… (${text.length - max} more characters)` : text;
}

/** Conversation rows from one transcript line, in the source block order. */
export function grokBuildItems(value: any, offset: number): ConversationItem[] {
  const role = value?.role;
  if (role !== "user" && role !== "assistant") return [];
  const content = value?.message?.content;
  if (typeof content === "string") {
    const text = content.trim();
    return text ? [{ id: `o${offset}:0`, role, text: clip(text) }] : [];
  }
  if (!Array.isArray(content)) return [];
  const out: ConversationItem[] = [];
  for (const [i, part] of content.entries()) {
    if (part?.type === "text" && typeof part.text === "string") {
      const text = part.text.trim();
      if (text) out.push({ id: `o${offset}:${i}`, role, text: clip(text) });
    } else if (role === "assistant" && part?.type === "tool_use" && typeof part.name === "string") {
      out.push({
        id: `o${offset}:${i}`,
        role: "assistant",
        tool: { name: clip(part.name), input: part.input === undefined ? undefined : clip(JSON.stringify(part.input)) },
      });
    }
  }
  return out;
}

/** Bound synchronous work and retain byte-based ids even as the tail moves. */
function recentItems(path: string, limit: number) {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    // One extra byte distinguishes a complete first row from a clipped one.
    const buffer = Buffer.alloc(Math.min(size, 4 * 1024 * 1024 + 1));
    const base = size - buffer.length;
    if (readSync(fd, buffer, 0, buffer.length, base) !== buffer.length) return [];
    const items: ConversationItem[] = [];
    let end = buffer.length;
    while (end > 0 && items.length < limit) {
      const newline = buffer.lastIndexOf(10, end - 1);
      if (newline < 0 && base > 0) break;
      const start = newline + 1;
      const line = buffer.toString("utf8", start, end).trim();
      end = newline;
      if (!line) continue;
      try {
        const parts = grokBuildItems(JSON.parse(line), base + start);
        for (let i = parts.length - 1; i >= 0 && items.length < limit; i--) items.push(parts[i]);
      } catch {
        // A partial write or broken line does not invalidate earlier records.
      }
    }
    return items.reverse();
  } finally {
    closeSync(fd);
  }
}

export function grokBuildConversation(sessionId: string, limit: number, expectedCwd: string | null, home = config.grokHome): ConversationItem[] | null {
  const meta = grokBuildValidMeta(sessionId, home);
  if (!meta) return null;
  if (limit <= 0) return [];
  const cwd = grokBuildCwd(meta);
  if (!cwd || expectedCwd !== cwd) return [];
  const path = transcript(sessionId, cwd, home);
  if (!path) return [];
  try {
    return recentItems(path, limit);
  } catch {
    return [];
  }
}

export const grokBuild: Agent = {
  id: "grok-build",
  name: "Grok Build",
  document: true,
  watchOnly: (path) => basename(path).toLowerCase().endsWith(".jsonl"),

  discover(sessions) {
    const metas = findFiles(grokBuildSessions(), (name) => name === META, 1, sessions).filter((path) => ID.test(basename(dirname(path))));
    const transcripts = findFiles(grokBuildProjects(), (name) => name.toLowerCase().endsWith(".jsonl"), 3, sessions).filter((path) => {
      const folder = basename(dirname(path));
      const parent = dirname(dirname(path));
      if (basename(parent) !== "agent-transcripts" || dirname(dirname(parent)) !== grokBuildProjects()) return false;
      return ID.test(folder) && basename(path).toLowerCase() === `${folder.toLowerCase()}.jsonl`;
    });
    return [...metas, ...transcripts];
  },

  parseLine(v, line, sink) {
    if (basename(line.path) !== META) return;
    if (v?.schemaVersion !== 1 || typeof v.sessionId !== "string" || !ID.test(v.sessionId)) return;
    const folder = basename(dirname(line.path));
    if (folder.toLowerCase() !== v.sessionId.toLowerCase()) return;
    const sessionId = rememberDocument(line, folder.toLowerCase(), v.workspacePaths);
    const cwd = grokBuildCwd(v);
    const created = typeof v.createdAtMs === "number" ? v.createdAtMs : undefined;
    const updated = typeof v.updatedAtMs === "number" ? v.updatedAtMs : created;
    sink.session({
      sessionId,
      file: line.path,
      client: "Grok Build",
      cwd: cwd ?? null,
      ...((created ?? updated) !== undefined && { at: created ?? updated }),
    });
    if (updated !== undefined && updated !== created) sink.session({ sessionId, at: updated });
    const title = typeof v.title === "string" ? titleFrom(v.title) : undefined;
    if (title) sink.session({ sessionId, title: { text: title, rank: 1 } });
  },
};
