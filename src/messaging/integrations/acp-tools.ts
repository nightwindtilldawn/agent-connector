// What a standard ACP client says about a tool, and what each session type may do with it.
// Only fields the protocol defines decide anything. Provider details are shown to the owner, never trusted.
import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { object } from "../../acp-pipe.ts";
import type { NativeConversation } from "../../native-session.ts";
import { workspaceRead } from "./grok-read.ts";

/** One tool as announced, updated and requested so far. */
export interface AcpTool {
  kind: string;
  title: string;
  rawInput?: unknown;
  content?: unknown;
  locations?: unknown;
  state: "announced" | "requested" | "granted" | "denied" | "done";
}

export type Verdict =
  | { action: "allow"; name: string; input: string }
  | { action: "ask"; name: string; summary: string; detail: string; files: string[] }
  | { action: "decline"; reason: string };

/** The longest request the owner is asked to read on one card. */
const LONGEST_DETAIL = 64_000;
const LONGEST_TITLE = 256;

/** Control and formatting characters can hide or reorder what a card says. Show them instead. */
export function visible(text: string) {
  return text.replace(/\r\n/g, "\n").replace(/[^\P{C}\n\t]/gu, (c) => "\\u{" + c.codePointAt(0)!.toString(16) + "}");
}

/** Named fields as lines, for a card. */
export function described(raw: unknown): string {
  const fields = object(raw);
  if (!fields) return raw === undefined ? "" : typeof raw === "string" ? raw : JSON.stringify(raw, null, 2);
  return Object.entries(fields)
    .map(([key, value]) => key + ": " + (typeof value === "string" ? value : JSON.stringify(value, null, 2)))
    .join("\n");
}

interface Diff {
  path: string;
  before: string | null;
  after: string;
}
/** Every change in the request, or undefined when one of them can't be shown in full. */
function diffsIn(content: unknown): Diff[] | undefined {
  const found: Diff[] = [];
  for (const item of Array.isArray(content) ? content.map(object) : []) {
    if (item?.type !== "diff") continue;
    const { path, oldText, newText } = item;
    if (typeof path !== "string" || typeof newText !== "string" || (oldText !== undefined && oldText !== null && typeof oldText !== "string")) return;
    found.push({ path, before: oldText ?? null, after: newText });
  }
  return found;
}
const prefixed = (mark: string, text: string) =>
  text
    .split("\n")
    .map((line) => mark + line)
    .join("\n");
const shown = ({ path, before, after }: Diff) =>
  path + (before === null ? "  (new file)" : "") + "\n" + (before ? prefixed("- ", visible(before)) + "\n" : "") + prefixed("+ ", visible(after));

/** Paths the client gives for this call, from the protocol's own field and from arguments named like a path. */
function targets(tool: AcpTool): string[] | undefined {
  const paths: string[] = [];
  if (tool.locations !== undefined) {
    if (!Array.isArray(tool.locations)) return;
    for (const location of tool.locations) {
      const path = object(location)?.path;
      if (typeof path !== "string" || !path) return;
      paths.push(path);
    }
  }
  const visit = (value: unknown, key: string, depth: number): boolean => {
    if (depth > 4) return false;
    if (typeof value === "string") {
      if (/path|file|dir|folder|uri|root/i.test(key)) paths.push(value);
      return true;
    }
    if (Array.isArray(value)) return value.every((v) => visit(v, key, depth + 1));
    return Object.entries(object(value) ?? {}).every(([k, v]) => visit(v, k, depth + 1));
  };
  return visit(tool.rawInput, "", 0) && paths.length <= 64 ? paths : undefined;
}

/** A read that stays on ordinary files inside the workspace. */
export function ordinaryRead(tool: AcpTool, workspace: string) {
  const paths = targets(tool);
  return paths?.length && paths.every((path) => workspaceRead(workspace, path)) ? [...new Set(paths.map((path) => resolve(workspace, path)))] : undefined;
}

/** Changes when a file on a waiting card changes, so an approval covers what the owner saw. */
export function fileStamp(files: readonly string[]) {
  return JSON.stringify(
    files.map((file) => {
      try {
        const s = lstatSync(file, { bigint: true });
        return [file, String(s.ino), String(s.mtimeNs), String(s.size)];
      } catch {
        return [file];
      }
    }),
  );
}

const NAMES: Record<string, string> = { edit: "Edit", delete: "Delete", move: "Move", execute: "Command", search: "Search", fetch: "Web request" };
const declined = (reason: string): Verdict => ({ action: "decline", reason });

/** What to do with a permission request. `server` is the name of Connector's own MCP server. */
export function judge(tool: AcpTool, conversation: NativeConversation, workspace: string, server: string): Verdict {
  const changes = diffsIn(tool.content);
  if (!changes) return declined("The request did not show the whole change.");
  const kind = changes.length ? "edit" : tool.kind;
  if (kind === "read") {
    const files = ordinaryRead(tool, workspace);
    return files
      ? { action: "allow", name: "Read", input: JSON.stringify({ path: files.join(", ") }) }
      : declined("Only ordinary files up to 1 MB inside this workspace can be read. Links, hidden files and files that look like secrets are excluded.");
  }
  if (kind === "switch_mode") return declined("The session keeps asking before every action.");
  const coding = conversation === "coding";
  const peer = conversation === "collaboration" && !Object.hasOwn(NAMES, kind) && JSON.stringify([tool.title, tool.rawInput]).includes(server);
  if (!coding && !peer) return declined("This session type cannot edit files, run commands or use this tool.");
  let files: string[] = [];
  if (kind === "edit" || kind === "delete" || kind === "move") {
    const paths = kind === "edit" ? changes.map((change) => change.path) : targets(tool);
    if (!paths?.length) return declined("The request did not show what it would change.");
    if (!paths.every((path) => workspaceRead(workspace, path)))
      return declined(
        "Only ordinary files up to 1 MB inside this workspace can be changed. Links, hidden files and files that look like secrets are excluded.",
      );
    files = paths.map((path) => resolve(workspace, path));
  }
  const detail = (changes.length ? changes.map(shown).join("\n\n") : visible(described(tool.rawInput ?? tool.content))).trim();
  if (!detail || !tool.title.trim()) return declined("The request did not say what it would do.");
  if (detail.length > LONGEST_DETAIL) return declined("The request is too long to review on a card.");
  const title = visible(tool.title);
  return {
    action: "ask",
    name: peer ? "Agent Connector" : (NAMES[kind] ?? "Tool"),
    summary: title.length > LONGEST_TITLE ? title.slice(0, LONGEST_TITLE) + "…" : title,
    // A long title can carry the end of a command. The card then has it in full.
    detail: title.length > LONGEST_TITLE ? title + "\n\n" + detail : detail,
    files,
  };
}

/** Whether a tool that reports success without having asked did something the owner had to approve. */
export function ranUnasked(tool: AcpTool, workspace: string) {
  if (tool.kind === "think") return false;
  return !((tool.kind === "read" || tool.kind === "search") && ordinaryRead(tool, workspace));
}
