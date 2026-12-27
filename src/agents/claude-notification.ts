// What Claude Code writes into a session's log when something it ran in the background ends or reports: a user record
// whose text is a <task-notification> block. This reads that block into the neutral facts a conversation view shows.
//
// It is never asked whether a text IS such a notification: only the record's own origin marker says that (claude.ts),
// so the same text typed or pasted by a person stays theirs. What it can't tell for certain it calls unknown, and
// unknown is never shown as something that worked. The record's text goes to the page beside these facts, unchanged.
import type { BackgroundEvent } from "./types.ts";

const OPEN = "<task-notification>";
const CLOSE = "</task-notification>";
/** After these the block holds what the task itself wrote, which can say anything: no fact is read from there on. */
const ITS_OWN_WORDS = /<(?:result|event|note|usage)>/;
const LABEL_CHARS = 300;

const ENTITIES: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&amp;": "&" };
const plain = (text: string) => text.replace(/&(?:lt|gt|quot|#39|apos|amp);/g, (e) => ENTITIES[e]);

/** What stands in the one element of this name. Nothing where there is none, or more than one, or it isn't closed. */
function only(head: string, name: string): string | undefined {
  const parts = head.split(`<${name}>`);
  if (parts.length !== 2) return undefined;
  const end = parts[1].indexOf(`</${name}>`);
  return end < 0 ? undefined : plain(parts[1].slice(0, end)).trim() || undefined;
}

/**
 * The summary's own form: what kind of thing it was, its name in quotation marks, and how that went. The name is the
 * agent's own choice and can hold quotation marks and any words, so it ends at the last one.
 */
const NAMED = /^[^"]{0,60}"([\s\S]*)"[ :]*([\s\S]*)$/;
const EXIT = /\(?\b(?:with )?exit code (-?\d{1,10})\)?\.?$/;

export function backgroundEvent(text: string): BackgroundEvent {
  const unknown: BackgroundEvent = { outcome: "unknown" };
  const block = text.trim();
  if (!block.startsWith(OPEN) || !block.includes(CLOSE)) return unknown;
  const body = block.slice(OPEN.length, block.lastIndexOf(CLOSE));
  const [head] = body.split(ITS_OWN_WORDS, 1);
  // A second block in one record: which of them the rest belongs to isn't known.
  if (head.includes(OPEN) || head.includes(CLOSE)) return unknown;

  const summary = only(head, "summary");
  const status = only(head.split("<summary>", 1)[0], "status");
  const [, named, went = ""] = (summary && NAMED.exec(summary)) || [];
  // The ids of this very task are for the machine, also where its name repeats them.
  const name = [only(head, "task-id"), only(head, "tool-use-id")].reduce((text, id) => (id && id.length > 5 ? text?.replaceAll(id, "") : text), named);
  const code = EXIT.exec(went);
  const exitCode = code ? Number(code[1]) : undefined;
  const facts = {
    ...(name?.trim() && { label: name.trim().slice(0, LABEL_CHARS) }),
    ...(summary && { summary }),
    ...(exitCode !== undefined && { exitCode }),
  };
  return { outcome: outcomeOf(status, !head.includes("<summary>"), went, exitCode), ...facts };
}

/** `silent`: there is no summary at all. One that is there and can't be read, or says something else, is not silence. */
function outcomeOf(status: string | undefined, silent: boolean, went: string, exitCode: number | undefined): BackgroundEvent["outcome"] {
  if (status === "killed" || status === "stopped") return "stopped";
  if (status === "failed") return "failed";
  if (status !== "completed") return "unknown";
  if (exitCode !== undefined && exitCode !== 0) return "failed";
  // "completed" is also written for an agent that only waits for work of its own: its words have to say that it ended.
  return silent || /^(?:completed|finished)(?: \(exit code 0\))?\.?$/.test(went) ? "completed" : "unknown";
}
