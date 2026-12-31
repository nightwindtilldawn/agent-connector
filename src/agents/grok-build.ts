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
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { config } from "../config.ts";
import { findFiles, statOrNull } from "../files.ts";
import { titleFrom, type Agent, type ConversationItem } from "./types.ts";

const ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const META = "meta.json";

export const grokBuildRoot = (home = config.grokHome) => join(home, "agent-host-daemon");
export const grokBuildSessions = (home = config.grokHome) => join(grokBuildRoot(home), "sessions");
export const grokBuildProjects = (home = config.grokHome) => join(grokBuildRoot(home), "projects");

/** Ledger ids are lowercase. Folder names on disk keep the host's spelling. */
export function grokBuildId(sessionId: string): string | undefined {
  return ID.test(sessionId) ? sessionId.toLowerCase() : undefined;
}

/** The host's project folder name for one workspace path. */
export function grokBuildProjectKey(cwd: string): string {
  return cwd
    .replace(/:/g, "")
    .replace(/[\\/.]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

function namedFolder(root: string, sessionId: string): string | undefined {
  const id = grokBuildId(sessionId);
  if (!id) return undefined;
  for (const name of [sessionId, id]) {
    const path = join(root, name);
    if (statOrNull(path)?.isDirectory()) return path;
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

/** The session folder's meta.json, when the id is a session id. */
export function grokBuildMetaPath(sessionId: string, home = config.grokHome): string | undefined {
  const folder = grokBuildSessionFolder(sessionId, home);
  if (folder) return join(folder, META);
  const id = grokBuildId(sessionId);
  return id ? join(grokBuildSessions(home), id, META) : undefined;
}

export function grokBuildMeta(sessionId: string, home = config.grokHome): any {
  const path = grokBuildMetaPath(sessionId, home);
  return path ? readJson(path) : undefined;
}

/** Discovery metadata: schema 1, and a session id that matches the folder and the requested id. */
export function grokBuildValidMeta(sessionId: string, home = config.grokHome): any {
  const id = grokBuildId(sessionId);
  const folder = grokBuildSessionFolder(sessionId, home);
  if (!id || !folder) return undefined;
  const meta = readJson(join(folder, META));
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

function transcriptsFor(sessionId: string, home: string): string[] {
  const id = grokBuildId(sessionId);
  if (!id) return [];
  const root = grokBuildProjects(home);
  let projects: string[];
  try {
    projects = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return [];
  }
  const found: string[] = [];
  for (const project of projects) {
    const folder = namedFolder(join(root, project, "agent-transcripts"), id);
    if (!folder) continue;
    const path = join(folder, `${basename(folder)}.jsonl`);
    if (statOrNull(path)?.isFile()) found.push(path);
    else {
      const lower = join(folder, `${id}.jsonl`);
      if (statOrNull(lower)?.isFile()) found.push(lower);
    }
  }
  return found;
}

/** The transcript for this session in its verified workspace, if provenance is unambiguous. */
export function grokBuildTranscript(sessionId: string, home = config.grokHome, expectedCwd?: string | null): string | undefined {
  const meta = grokBuildValidMeta(sessionId, home);
  const cwd = grokBuildCwd(meta);
  if (!cwd) return undefined;
  if (expectedCwd !== undefined && expectedCwd !== cwd) return undefined;
  const project = grokBuildProjectKey(cwd);
  const matches = transcriptsFor(sessionId, home).filter((path) => basename(dirname(dirname(dirname(path)))) === project);
  return matches.length === 1 ? matches[0] : undefined;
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
        tool: { name: part.name, input: part.input === undefined ? undefined : JSON.stringify(part.input, null, 2) },
      });
    }
  }
  return out;
}

export function grokBuildConversation(sessionId: string, limit: number, home = config.grokHome, expectedCwd?: string | null): ConversationItem[] | null {
  const meta = grokBuildValidMeta(sessionId, home);
  if (!meta) return null;
  if (limit <= 0) return [];
  const cwd = grokBuildCwd(meta);
  if (expectedCwd !== undefined && (!cwd || expectedCwd !== cwd)) return [];
  const path = grokBuildTranscript(sessionId, home, expectedCwd);
  if (!path) return [];
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  const items: ConversationItem[] = [];
  let offset = 0;
  for (const line of text.split("\n")) {
    const at = offset;
    offset += Buffer.byteLength(line, "utf8") + 1;
    if (!line.trim()) continue;
    try {
      items.push(...grokBuildItems(JSON.parse(line), at));
    } catch {
      // a broken line
    }
  }
  return items.slice(-limit);
}

export const grokBuild: Agent = {
  id: "grok-build",
  name: "Grok Build",
  document: true,
  documentFile: (path) => basename(path) === META,
  notifyOnWrite: (path) => basename(path).toLowerCase().endsWith(".jsonl"),

  discover(sessions) {
    const metas = findFiles(grokBuildSessions(), (name) => name === META, 2, sessions).filter((path) => ID.test(basename(dirname(path))));
    const transcripts = findFiles(grokBuildProjects(), (name) => name.toLowerCase().endsWith(".jsonl"), 4, sessions).filter((path) => {
      const folder = basename(dirname(path));
      return ID.test(folder) && basename(path).toLowerCase() === `${folder.toLowerCase()}.jsonl`;
    });
    return [...metas, ...transcripts];
  },

  parseLine(v, line, sink) {
    if (basename(line.path) !== META) return;
    if (v?.schemaVersion !== 1 || typeof v.sessionId !== "string" || !ID.test(v.sessionId)) return;
    const folder = basename(dirname(line.path));
    if (folder.toLowerCase() !== v.sessionId.toLowerCase()) return;
    const sessionId = folder.toLowerCase();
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

  items(v, offset) {
    return grokBuildItems(v, offset);
  },
};
