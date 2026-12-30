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

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/** The session folder's meta.json, when the id is a session id. */
export function grokBuildMetaPath(sessionId: string, home = config.grokHome): string | undefined {
  return ID.test(sessionId) ? join(grokBuildSessions(home), sessionId, META) : undefined;
}

export function grokBuildMeta(sessionId: string, home = config.grokHome): any {
  const path = grokBuildMetaPath(sessionId, home);
  return path ? readJson(path) : undefined;
}

/** One workspace path, or none when the host named several or none that can be used. */
export function grokBuildCwd(meta: any): string | undefined {
  const paths = meta?.workspacePaths;
  if (!Array.isArray(paths) || paths.length !== 1) return undefined;
  const cwd = paths[0];
  return typeof cwd === "string" && cwd && isAbsolute(cwd) ? cwd : undefined;
}

/** The transcript the host wrote in the clear, if it has written one. */
export function grokBuildTranscript(sessionId: string, home = config.grokHome): string | undefined {
  if (!ID.test(sessionId)) return undefined;
  const root = grokBuildProjects(home);
  let projects: string[];
  try {
    projects = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch {
    return undefined;
  }
  const name = `${sessionId}.jsonl`;
  for (const project of projects) {
    const path = join(root, project, "agent-transcripts", sessionId, name);
    if (statOrNull(path)?.isFile()) return path;
  }
  return undefined;
}

function clip(text: string, max = 1500) {
  return text.length > max ? text.slice(0, max) + `\n… (${text.length - max} more characters)` : text;
}

function texts(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((part) => part?.type === "text" && typeof part.text === "string")
    .map((part) => part.text)
    .join("\n");
}

function tools(content: unknown): Array<{ name: string; input?: string }> {
  if (!Array.isArray(content)) return [];
  return content
    .filter((part) => part?.type === "tool_use" && typeof part.name === "string")
    .map((part) => ({ name: part.name, input: part.input === undefined ? undefined : JSON.stringify(part.input, null, 2) }));
}

/** Conversation rows from one transcript line. */
export function grokBuildItems(value: any, offset: number): ConversationItem[] {
  const role = value?.role;
  if (role !== "user" && role !== "assistant") return [];
  const content = value?.message?.content;
  const out: ConversationItem[] = [];
  const text = texts(content).trim();
  if (text) out.push({ id: `o${offset}:${role}`, role, text: clip(text) });
  if (role === "assistant") for (const [i, tool] of tools(content).entries()) out.push({ id: `o${offset}:tool:${i}`, role: "assistant", tool });
  return out;
}

export function grokBuildConversation(sessionId: string, limit: number, home = config.grokHome): ConversationItem[] {
  const path = grokBuildTranscript(sessionId, home);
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

  discover(sessions) {
    return findFiles(grokBuildSessions(), (name) => name === META, 2, sessions).filter((path) => ID.test(basename(dirname(path))));
  },

  parseLine(v, line, sink) {
    if (v?.schemaVersion !== 1 || typeof v.sessionId !== "string" || !ID.test(v.sessionId)) return;
    const folder = basename(dirname(line.path));
    if (folder.toLowerCase() !== v.sessionId.toLowerCase()) return;
    const cwd = grokBuildCwd(v);
    const created = typeof v.createdAtMs === "number" ? v.createdAtMs : undefined;
    const updated = typeof v.updatedAtMs === "number" ? v.updatedAtMs : created;
    sink.session({
      sessionId: v.sessionId,
      file: line.path,
      client: "Grok Build",
      ...(cwd && { cwd }),
      ...((created ?? updated) !== undefined && { at: created ?? updated }),
    });
    if (updated !== undefined && updated !== created) sink.session({ sessionId: v.sessionId, at: updated });
    const title = typeof v.title === "string" ? titleFrom(v.title) : undefined;
    if (title) sink.session({ sessionId: v.sessionId, title: { text: title, rank: 1 } });
  },

  items(v, offset) {
    return grokBuildItems(v, offset);
  },
};
