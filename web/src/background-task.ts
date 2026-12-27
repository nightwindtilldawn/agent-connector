// The words the Team page has for something a session ran in the background, made from the neutral facts its client's
// record gave (`BackgroundEvent`). The line in the conversation has a name a person gave or would give: what only a
// machine reads (markup, ids, folders) is left out of it, and stands in the record's own text, a press away.
import type { BackgroundEvent } from "../../src/api-types.ts";

export interface BackgroundLine {
  /** What happened, and no more than the record says: that a command ended is never told as what it was run for. */
  title: string;
  /** What the session called it, or null where nothing readable is left of that. */
  label: string | null;
  tone: "success" | "danger" | "warning" | "neutral";
  /** The same in a sentence or two, with the exit code where there is one. */
  says: string;
}

const LABEL_CHARS = 90;

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** Ids that say what they are of ("toolu_01Ab…", "Task ids: x9, y4"), and long runs of hexadecimal digits. */
const IDS =
  /\b(?:toolu|task|agent|call|msg|run)_[A-Za-z0-9]{6,}\b|\b(?:task|tool|tool-use|agent|session)[ -]?ids?: *[\w-]+(?:, *[\w-]+)*|\b(?=[0-9a-f]*\d)[0-9a-f]{12,}\b/gi;
/**
 * A full path. Of one in a temporary folder nothing is worth reading; of any other, its last name is. "/api/v1" is an
 * address, not a path. A folder's name can hold spaces: the user's own always, any other where a backslash follows it,
 * unless a file's name or another path ends before that ("C:\a\b.txt and D:\c").
 */
const PATHS = new RegExp(
  [
    String.raw`(?:\b[A-Za-z]:[\\/]|\\\\|(?<![\w.])(?:~|\/(?:tmp|var|home|Users|private|mnt|root|opt|[a-z]))\/)`,
    String.raw`(?:(?<=[\\/](?:Users|home)[\\/])[^\\/"'<>|\n]{1,64}[\\/]`,
    String.raw`|[^\\/\s"'<>|]*[\\/]`,
    String.raw`|(?:(?!\.\w{1,8}\s|\s(?:[A-Za-z]:|[\\/~%$.]))[^\\/"'<>|:\n])+\\)*`,
    String.raw`[^\\/\s"'<>|]*`,
  ].join(""),
  "g",
);
/** A temporary folder by its name, or by the variable that holds it ("%TEMP%", "$env:TEMP", "$TMPDIR"). */
const TEMPORARY = /(?:[\\/%$]|\$\{|env:)(?:te?mp(?:dir)?|scratchpad)(?:[\\/%}]|$)|^(?:te?mp|scratchpad)[\\/]/i;
const HIDDEN = "a temporary file";

/** A name as it can stand in a line of the page. */
export function readable(name: string): string | null {
  const text = name
    .slice(0, 1000)
    .replace(/<[^<>]*>/g, " ")
    .replace(PATHS, (path) => (TEMPORARY.test(path) ? HIDDEN : (path.split(/[\\/]/).filter(Boolean).at(-1) ?? "")))
    // One that is written from here ("../Temp/x"), from a variable, or that a space cut short.
    .replace(/[^\s"'<>|]+/g, (word) => (TEMPORARY.test(word) ? HIDDEN : word))
    .replace(UUID, "")
    .replace(IDS, "")
    .replace(/\(\s*\)|\[\s*\]/g, "")
    .replace(/\s+/g, " ")
    .replace(/^[\s:;,.·-]+|[\s:;,·-]+$/g, "");
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  return text.length > LABEL_CHARS ? `${text.slice(0, LABEL_CHARS - 1).trimEnd()}…` : text;
}

const LINES: Record<BackgroundEvent["outcome"], Pick<BackgroundLine, "title" | "tone">> = {
  completed: { title: "Background task completed", tone: "success" },
  failed: { title: "Background task failed", tone: "danger" },
  stopped: { title: "Background task stopped", tone: "warning" },
  unknown: { title: "Background task update", tone: "neutral" },
};

function told(e: BackgroundEvent): string {
  const code = e.exitCode === undefined ? null : `exit code ${e.exitCode}`;
  if (e.outcome === "completed") return `${code ? `The command finished with ${code}.` : "It finished."} That says it ended, not what it found.`;
  if (e.outcome === "failed") return code ? `The command ended with ${code}.` : "It ended with an error.";
  if (e.outcome === "stopped") return "It was stopped before it finished.";
  return "The notification doesn't say how it ended, or that it did.";
}

export function backgroundLine(e: BackgroundEvent): BackgroundLine {
  // Without a name of its own the client's line stands for it.
  const label = e.label ? readable(e.label) : e.summary ? readable(e.summary) : null;
  return { ...LINES[e.outcome], label, says: told(e) };
}

/** What a search of the conversation looks through: the words that are shown, and not the record's markup. */
export function backgroundWords(e: BackgroundEvent): string {
  const { title, label, says } = backgroundLine(e);
  return [title, label, e.label, says].filter(Boolean).join(" ");
}
