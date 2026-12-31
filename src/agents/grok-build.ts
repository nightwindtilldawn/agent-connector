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
import { readdirSync, readFileSync, lstatSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { config } from "../config.ts";
import { findFiles } from "../files.ts";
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
        tool: { name: part.name, input: part.input === undefined ? undefined : JSON.stringify(part.input, null, 2) },
      });
    }
  }
  return out;
}

// A display can skip a damaged record. A connection must account for every
// nonempty line and every block, with no clipping or normalization.
export function grokBuildReplay(sessionId: string, cwd: string, home = config.grokHome) {
  try {
    const path = transcript(sessionId, cwd, home);
    if (!path) return;
    const file = ordinary(path);
    if (!file?.isFile() || file.nlink !== 1 || file.size > 1024 * 1024) return;
    const bytes = readFileSync(path);
    if (bytes.length !== file.size) return;
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const rows: Array<readonly [string, string]> = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      const { role, message } = JSON.parse(line);
      if (role !== "user" && role !== "assistant") return;
      const parts = typeof message?.content === "string" ? [{ type: "text", text: message.content }] : message?.content;
      if (!Array.isArray(parts) || !parts.length) return;
      for (const part of parts) {
        if (part?.type !== "text" || typeof part.text !== "string" || !part.text.trim() || part.text.length > 1500 || rows.length >= 100) return;
        rows.push([role, part.text]);
      }
    }
    if (rows.length) return { text, rows };
  } catch {
    return;
  }
}

export function grokBuildConversation(sessionId: string, limit: number, home = config.grokHome, expectedCwd?: string | null): ConversationItem[] | null {
  const meta = grokBuildValidMeta(sessionId, home);
  if (!meta) return null;
  if (limit <= 0) return [];
  const cwd = grokBuildCwd(meta);
  if (!cwd || (expectedCwd !== undefined && expectedCwd !== cwd)) return [];
  const path = transcript(sessionId, cwd, home);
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
};
