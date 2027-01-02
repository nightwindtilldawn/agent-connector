// What a standard ACP client says about a tool, and what each session type may do with it.
// Only fields the protocol defines decide anything. Provider details are shown to the owner, never trusted.
import { createHash } from "node:crypto";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, type BigIntStats } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { object } from "../../acp-pipe.ts";
import type { NativeConversation } from "../../native-session.ts";
import { managedTeamTools } from "./managed-tools.ts";
import { canonical, peerTools } from "./grok-peer-frames.ts";
import { definitePath, LARGEST_READ, workspaceRead } from "./grok-read.ts";

/** One tool as announced, updated and requested so far. */
export interface AcpTool {
  kind: string;
  title: string;
  rawInput?: unknown;
  content?: unknown;
  locations?: unknown;
  /** Whether anything said about it so far carried a command, also when a later version left the command out. */
  commanded?: boolean;
  state: "announced" | "requested" | "granted" | "denied" | "done";
}

export type Verdict =
  | { action: "allow"; name: string; input: string }
  | { action: "ask"; name: string; summary: string; detail: string; files: string[]; call?: ConnectorCall }
  | { action: "decline"; reason: string };

/** One call to Connector's own tools. `shape` is the same for the same tool and arguments. */
export interface ConnectorCall {
  tool: string;
  shape: string;
}
export const connectorCall = (tool: string, args: unknown): ConnectorCall => ({ tool, shape: canonical([tool, args]) });

/** The fields that may name each part of a call, without case and separators. Other fields describe and decide nothing. */
const SERVER_FIELDS = ["server", "servername", "mcpserver", "mcpservername"];
const TOOL_FIELDS = ["tool", "toolname", "mcptool", "mcptoolname", "name"];
const ARGUMENT_FIELDS = ["arguments", "args", "input", "parameters", "params", "toolinput", "toolargs", "toolarguments"];
const COMMAND_FIELDS = ["command", "commandline", "cmd", "script"];
const bare = (name: string) => name.toLowerCase().replace(/[_-]/g, "");
const valuesOf = (input: Record<string, unknown>, names: readonly string[]) =>
  Object.entries(input).flatMap(([key, value]) => (names.includes(bare(key)) ? [value] : []));

/** The one command a request declares, or undefined when it declares none or several. A list is joined as its shell would read it. */
export function declaredCommand({ title, rawInput }: AcpTool): string | undefined {
  if (rawInput === undefined) return title;
  const input = object(rawInput);
  const found = input ? valuesOf(input, COMMAND_FIELDS) : [];
  if (!input || found.length !== 1) return;
  const words = [found[0], ...valuesOf(input, ["args", "arguments"])].flat();
  return words.every((word) => typeof word === "string") ? words.join(" ") : undefined;
}

/**
 * The Connector call a client says it wants to make: one server field, one tool field and one field of arguments, or
 * the arguments alone under the tool's full name. What is really sent must match it (acp-session.ts).
 */
export function namedCall({ title, rawInput }: AcpTool, server: string, allowed: readonly string[] = peerTools): ConnectorCall | undefined {
  const input = object(rawInput);
  if (!input) return;
  const full = allowed.find((name) => ["__", "_", "/", ".", ":"].some((mark) => [server + mark + name, "mcp" + mark + server + mark + name].includes(title)));
  const servers = valuesOf(input, SERVER_FIELDS),
    tools = valuesOf(input, TOOL_FIELDS),
    given = valuesOf(input, ARGUMENT_FIELDS);
  // The arguments alone declare nothing else.
  if (!servers.length && !tools.length && !given.length) return full ? connectorCall(full, input) : undefined;
  const tool = allowed.find((name) => name === tools[0]);
  const nested = Object.values(input).filter((value) => value !== null && typeof value === "object");
  if (servers.length !== 1 || servers[0] !== server || tools.length !== 1 || !tool || (full && full !== tool)) return;
  if (given.length !== 1 || !object(given[0]) || nested.length !== 1) return;
  return connectorCall(tool, given[0]);
}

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

export interface Diff {
  path: string;
  before: string | null;
  after: string;
}
/** Every change in the request, or undefined when one of them can't be shown in full. */
export function diffsIn(content: unknown): Diff[] | undefined {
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

/**
 * One name for each file of a workspace however it is written. Whether case matters is a property of each folder, so a
 * name that is in it is looked up in its other case. Until a folder holds such a name, spellings stay apart: the same
 * two paths can get one name later, once a file shows that they are one.
 */
export function fileKeys(workspace: string) {
  const caseless = new Map<string, boolean>();
  function ignoresCase(folder: string) {
    const known = caseless.get(folder);
    if (known !== undefined) return known;
    try {
      const names = readdirSync(folder);
      const name = names.find((n) => n.toLowerCase() !== n.toUpperCase());
      if (name === undefined) return;
      const other = name === name.toLowerCase() ? name.toUpperCase() : name.toLowerCase();
      const same = !names.includes(other) && existsSync(join(folder, other));
      // A name that went away in between shows nothing.
      if (!same && !existsSync(join(folder, name))) return;
      caseless.set(folder, same);
      return same;
    } catch {
      return;
    }
  }
  return (path: string) => {
    const file = resolve(workspace, path);
    // A drive or workspace folder written in another case is still the same one.
    const inside = relative(workspace, file);
    if (!inside) return workspace;
    if (inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside)) return file;
    let at = workspace;
    for (const part of inside.split(sep)) at = join(at, ignoresCase(at) ? part.toLowerCase() : part);
    return at;
  };
}
type Key = ReturnType<typeof fileKeys>;

/** The kinds that act on the files they name. */
const ON_FILES = ["read", "edit", "delete", "move"];
/** Whether `path` is one of these files. */
const among = (files: readonly string[], path: string, key: Key) => files.some((file) => key(file) === key(path));
/** Whether `path` is one of these files or a folder that holds one of them. */
const covered = (files: readonly string[], path: string, key: Key) => among(files, path, key) || files.some((file) => key(file).startsWith(key(path) + sep));

/**
 * The files a request acts on: what the owner is shown, what is checked and what later reports may name. Undefined when
 * they can't be told. An edit acts on the files whose change it shows, so another file it names is a contradiction.
 */
function affected(tool: AcpTool, changes: readonly Diff[], key: Key): string[] | undefined {
  const named = targets(tool);
  const changed = changes.map((change) => change.path);
  if (!named || (changes.length && valuesOf(object(tool.rawInput) ?? {}, COMMAND_FIELDS).length)) return;
  if (!changes.length || tool.kind === "delete" || tool.kind === "move") return [...changed, ...named];
  return named.every((path) => covered(changed, path, key)) ? changed : undefined;
}

/** The arguments that say which file is read, and which part of it. They are compared without case and separators. */
const FILE_FIELDS = ["path", "file", "filename", "filepath", "absolutepath", "absolutefilepath", "relativepath", "targetfile", "uri", "fileuri"];
const RANGE_FIELDS = ["offset", "limit", "line", "startline", "endline", "linestart", "lineend"];

/** A full Windows path behind a slash, the prefix for long paths or a folder. */
const FULL_PATH_BEHIND = /^(?:[\\/]|[\\/]{2}\?[\\/]|[a-z]:[\\/](?:[^:]*[\\/])?)([a-z]:[\\/][^:]*)$/i;
/**
 * A path as usual, where a report only writes it another way: as a `file:` address, as what is left of one without its
 * `file://` (`/C:/…`), with the prefix for long paths (`\\?\C:\…`), or put behind a folder by a client that took it for a
 * relative one. No Windows name holds a colon, so none of these can be another file. An address that can't be turned
 * into a path names no file.
 */
function plainPath(path: string) {
  try {
    if (/^file:/i.test(path)) return fileURLToPath(path);
  } catch {
    return path;
  }
  return (sep === "\\" && FULL_PATH_BEHIND.exec(path)?.[1]) || path;
}

/** A location whose path is empty and that says nothing else names no file. */
const blank = (location: unknown) => object(location)?.path === "" && Object.keys(location as object).every((name) => name === "path" || name === "line");
/** What a report says about its tool, without blank locations. Named arguments may be repeated as JSON text. */
function stated(tool: AcpTool, { rawInput, locations }: Record<string, unknown>) {
  let given = rawInput ?? undefined;
  if (typeof given === "string" && typeof tool.rawInput !== "string")
    try {
      given = object(JSON.parse(given)) ?? given;
    } catch {
      // Any other text stays what it is, and matches no arguments.
    }
  return { rawInput: given, locations: Array.isArray(locations) ? locations.filter((l) => !blank(l)) : (locations ?? undefined) };
}

/**
 * Whether a report on a read names one of the allowed files. The request was checked against the disk. The file may have
 * grown or gone since, and that does not make this another read.
 */
const allowedFile = (files: readonly string[], path: string, key: Key) => definitePath(plainPath(path)) && among(files, path, key);

/**
 * Whether other arguments still describe the allowed read: a client may leave them out of its request or write them
 * another way once it has read. The report has to name an allowed file, in its arguments or as a location, and no other
 * path. Only the usual names for that file and a line range may differ. Anything else has to be in both, unchanged, or
 * the two can't be matched: the same file as `output_file` may mean another use of it.
 */
function sameRead(tool: AcpTool, report: ReturnType<typeof stated>, key: Key) {
  const reported = object(report.rawInput),
    asked = tool.rawInput === undefined ? {} : object(tool.rawInput),
    files = targets(tool),
    named = targets({ ...tool, ...report });
  if (!reported || !asked || !files || !named?.length || !named.every((path) => allowedFile(files, path, key))) return false;
  const mayDiffer = (name: string, value: unknown) => {
    const plain = bare(name);
    // `targets` has to have seen the name too. Otherwise nothing checked its file.
    return typeof value === "string" ? FILE_FIELDS.includes(plain) && PATH_FIELD.test(name) : RANGE_FIELDS.includes(plain) && Number.isSafeInteger(value);
  };
  return [...Object.entries(asked), ...Object.entries(reported)].every(
    ([name, value]) =>
      mayDiffer(name, value) || (Object.hasOwn(asked, name) && Object.hasOwn(reported, name) && canonical(asked[name]) === canonical(reported[name])),
  );
}

/**
 * Argument names that may be logged: those that decide something here and others that coding tools commonly use. A
 * client chooses its names too, so one that is not listed could carry a value.
 */
const LOGGED = new Set([
  ...[SERVER_FIELDS, TOOL_FIELDS, ARGUMENT_FIELDS, COMMAND_FIELDS, FILE_FIELDS, RANGE_FIELDS].flat(),
  ..."paths files folder directory dirpath searchpath root cwd source destination target outputfile outputpath".split(" "),
  ..."pattern query regex glob include exclude recursive depth encoding pages content text oldstring newstring replaceall overwrite".split(" "),
  ..."description explanation instruction reason summary title toolaction toolsummary waitforprevioustools timeout id variant".split(" "),
]);
const plainName = (name: string) => (name.length <= 32 && LOGGED.has(bare(name)) ? name : "(other)");
const KINDS = ["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"];
export const plainKind = (kind: string) => (KINDS.includes(kind) ? kind : "other");

/** The arguments that differ, by name. */
function differing(before: unknown, after: unknown): string[] {
  const was = before === undefined ? {} : object(before),
    now = object(after);
  if (!was || !now) return ["rawInput"];
  const names = [...new Set([...Object.keys(was), ...Object.keys(now)])].filter((name) => canonical(was[name]) !== canonical(now[name]));
  return names.length ? [...new Set(names.map((name) => "rawInput." + plainName(name)))].slice(0, 8) : ["rawInput"];
}

/** Ways to write a path, in the only words that are logged about one. The first that fits counts. */
const PATH_FORMS: [RegExp, string][] = [
  [/^$/, "an empty path"],
  [/^file:/i, "a file address"],
  [/^[a-z][a-z\d+.-]+:\/\//i, "another address"],
  [/^[\\/]+[a-z]:/i, "a slash before the drive"],
  [/^[\\/]{2}/, "a network or device path"],
  [/^.+:.*:/s, "a second colon"],
  [/^[a-z]:[\\/]/i, "a full path"],
  [/^[a-z]:/i, "a drive without a slash"],
  [/^[\\/~]/, "a path without a drive"],
  [/^/, "a relative path"],
];

/** How a report writes the files that don't match, to recognize a form that isn't known yet. Nothing of a path is given. */
function unmatched(named: string[] | undefined, files: readonly string[], matches: (path: string) => boolean, key: Key) {
  if (!named) return ["nothing that can be read as a path"];
  const last = (path: string) => path.split(/[\\/]/).pop()!.toLowerCase();
  const about = (path: string) =>
    files.some((file) => last(file) === last(path)) ? "the same file name" : covered(files, path, key) ? "its folder" : "another name";
  const forms = named.filter((path) => !matches(path)).map((path) => PATH_FORMS.find(([form]) => form.test(path))![1] + " (" + about(path) + ")");
  return [...new Set(forms)].slice(0, 4);
}

/** What a report contradicts: names of fields and, where its files don't match, how it writes them. Never what is in them. */
export interface Contradiction {
  fields: string[];
  written: string[];
}

/** What in a report changes what the tool was approved or shown to do, or undefined when nothing does. Results may be added. */
export function contradiction(tool: AcpTool, update: Record<string, unknown>, workspace: string): Contradiction | undefined {
  const report = stated(tool, update);
  const { rawInput, locations } = report;
  const approved = diffsIn(tool.content),
    reported = diffsIn(update.content);
  if (!approved || !reported) return { fields: ["content"], written: [] };
  const keys = fileKeys(workspace);
  const key: Key = (path) => keys(plainPath(path));
  const files = affected(tool, approved, key);
  // A read is of single files: a folder does not say which one. A change may also name the folder it was made in.
  const matches = (path: string) => !!files && (tool.kind === "read" ? allowedFile : covered)(files, path, key);
  const written = () => unmatched(targets({ ...tool, ...report }), files ?? [], matches, key);
  const read = tool.kind === "read" && !approved.length && !reported.length;
  const repeated = rawInput === undefined || canonical(rawInput) === canonical(tool.rawInput);
  // Without arguments on the card, a change stands for them.
  if (!repeated && (tool.rawInput !== undefined || !approved.length)) {
    if (!read || !sameRead(tool, report, key))
      return {
        fields: [
          ...differing(tool.rawInput, rawInput),
          ...(locations === undefined || canonical(locations) === canonical(tool.locations) ? [] : ["locations"]),
        ],
        written: read ? written() : [],
      };
  }
  if (reported.some((r) => !approved.some((a) => key(a.path) === key(r.path) && a.after === r.after))) return { fields: ["content"], written: [] };
  // A command or a search may name files it came across.
  if (!approved.length && !ON_FILES.includes(tool.kind)) return;
  const now = affected({ ...tool, ...report }, [], key);
  if (valuesOf(object(rawInput) ?? {}, COMMAND_FIELDS).length > 0) return { fields: ["rawInput"], written: [] };
  // Arguments that only repeat the allowed ones are not what differs.
  if (!files || !now?.every(matches))
    return { fields: [...(repeated && locations !== undefined ? [] : ["rawInput"]), ...(locations === undefined ? [] : ["locations"])], written: written() };
}

/** An argument that is named like a path. */
const PATH_FIELD = /path|file|dir|folder|uri|root/i;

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
      if (PATH_FIELD.test(key) || (tool.kind === "move" && /^(from|to|src|dst|dest|source|destination|target|old|new)$/i.test(key))) paths.push(value);
      return true;
    }
    if (Array.isArray(value)) return value.every((v) => visit(v, key, depth + 1));
    return Object.entries(object(value) ?? {}).every(([k, v]) => visit(v, k, depth + 1));
  };
  return visit(tool.rawInput, "", 0) && paths.length <= 64 ? paths : undefined;
}

/**
 * Whether arguments carry a command, at any depth. Text or a list in place of named arguments could be one, and so
 * could anything nested too deeply to check.
 */
export function carriesCommand(rawInput: unknown) {
  const visit = (value: unknown, depth: number): boolean => {
    if (depth > 4) return true;
    if (Array.isArray(value)) return value.some((v) => visit(v, depth + 1));
    const input = object(value);
    return !!input && (valuesOf(input, COMMAND_FIELDS).length > 0 || Object.values(input).some((v) => visit(v, depth + 1)));
  };
  return rawInput !== undefined && rawInput !== null && (!object(rawInput) || visit(rawInput, 0));
}

/** A read that stays on ordinary files inside the workspace and never named a command. */
export function ordinaryRead(tool: AcpTool, workspace: string) {
  if (tool.commanded || carriesCommand(tool.rawInput)) return;
  const paths = targets(tool);
  return paths?.length && paths.every((path) => workspaceRead(workspace, path)) ? [...new Set(paths.map((path) => resolve(workspace, path)))] : undefined;
}

// A fast rewrite can preserve both byte length and timestamp. Compare the contents too.
// Read only eligible workspace files, through a checked handle, and retain only an in-memory digest.
// A missing file can be created. An unreadable or changing file cannot support an approval.
export function fileStamp(workspace: string, files: readonly string[]): string | undefined {
  const stamps: string[][] = [];
  try {
    for (const file of files) {
      if (!workspaceRead(workspace, file)) return;
      const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!before) {
        stamps.push([file]);
        continue;
      }
      if (!before.isFile() || before.nlink !== 1n || !before.ino || before.size > BigInt(LARGEST_READ)) return;
      const same = (s: BigIntStats) =>
        s.isFile() && s.nlink === 1n && s.dev === before.dev && s.ino === before.ino && s.size === before.size && s.mtimeNs === before.mtimeNs;
      const fd = openSync(file, "r");
      try {
        if (!same(fstatSync(fd, { bigint: true })) || !workspaceRead(workspace, file)) return;
        const content = createHash("sha256");
        const buffer = Buffer.allocUnsafe(Math.min(65536, Number(before.size)));
        for (let left = Number(before.size); left > 0; ) {
          const count = readSync(fd, buffer, 0, Math.min(buffer.length, left), null);
          if (!count) return;
          content.update(buffer.subarray(0, count));
          left -= count;
        }
        if (!same(fstatSync(fd, { bigint: true })) || !same(lstatSync(file, { bigint: true })) || !workspaceRead(workspace, file)) return;
        stamps.push([file, String(before.dev), String(before.ino), String(before.mtimeNs), String(before.size), content.digest("hex")]);
      } finally {
        closeSync(fd);
      }
    }
    return JSON.stringify(stamps);
  } catch {
    return;
  }
}

/** What a request with a change says besides it. The texts and the path that the change already shows are left out. */
function unshown(rawInput: unknown, changes: readonly Diff[], key: Key) {
  const input = object(rawInput);
  if (!input) return rawInput;
  const rest = Object.entries(input).filter(([name, value]) => {
    if (typeof value !== "string") return true;
    if (/path|file/i.test(name)) return !changes.some((change) => key(change.path) === key(value));
    return !(
      /old|new|text|content|string|before|after|replace|search|code/i.test(name) && changes.some((c) => c.after.includes(value) || c.before?.includes(value))
    );
  });
  return rest.length ? Object.fromEntries(rest) : undefined;
}

const NAMES: Record<string, string> = { edit: "Edit", delete: "Delete", move: "Move", execute: "Command", search: "Search", fetch: "Web request" };
const declined = (reason: string): Verdict => ({ action: "decline", reason });

/** What to do with a permission request. `server` is the name of Connector's own MCP server. */
export function judge(tool: AcpTool, conversation: NativeConversation, workspace: string, server: string): Verdict {
  const changes = diffsIn(tool.content);
  if (!changes) return declined("The request did not show the whole change.");
  // A client that names no known action may still show a change. Any other action can't carry one: the card would hide it.
  const kind = changes.length && !Object.hasOwn(NAMES, tool.kind) && !["read", "think", "switch_mode"].includes(tool.kind) ? "edit" : tool.kind;
  if (changes.length && !["edit", "delete", "move"].includes(kind)) return declined("The request mixed a text change with another action.");
  const key = fileKeys(workspace);
  if ((kind === "read" || kind === "search") && (tool.commanded || carriesCommand(tool.rawInput)))
    return declined(`The request was for a ${kind}, but it also carried a command.`);
  if (kind === "read") {
    const files = ordinaryRead(tool, workspace);
    return files
      ? { action: "allow", name: "Read", input: JSON.stringify({ path: files.join(", ") }) }
      : declined("Only ordinary files up to 1 MB inside this workspace can be read. Links, hidden files and files that look like secrets are excluded.");
  }
  if (kind === "switch_mode") return declined("The session keeps asking before every action.");
  const team = conversation === "team";
  const coding = conversation === "coding" || team;
  const call =
    (team || conversation === "collaboration") && !Object.hasOwn(NAMES, kind) ? namedCall(tool, server, team ? managedTeamTools : peerTools) : undefined;
  if ((!coding || (team && !Object.hasOwn(NAMES, kind))) && !call) return declined("This session type cannot edit files, run commands or use this tool.");
  let files: string[] = [];
  if (kind === "edit" || kind === "delete" || kind === "move") {
    const paths = affected(tool, changes, key);
    if (!paths?.length || (kind === "edit" && !changes.length)) return declined("The request did not show all it would change.");
    if (!paths.every((path) => workspaceRead(workspace, path)))
      return declined(
        "Only ordinary files up to 1 MB inside this workspace can be changed. Links, hidden files and files that look like secrets are excluded.",
      );
    files = [...new Map(paths.map((path) => [key(path), resolve(workspace, path)])).values()];
    if (kind === "move" && files.length < 2) return declined("The request did not show both where a file is and where it would go.");
  }
  // Every file a deletion or a move names, every change, and whatever else the request says.
  const detail = [
    kind === "delete" || kind === "move" ? files.map(visible).join("\n") : "",
    ...changes.map(shown),
    visible(
      call ? JSON.stringify(tool.rawInput, null, 2) : described(changes.length ? unshown(tool.rawInput, changes, key) : (tool.rawInput ?? tool.content)),
    ).trim(),
  ]
    .filter(Boolean)
    .join("\n\n");
  if (!detail || !tool.title.trim()) return declined("The request did not say what it would do.");
  if (detail.length > LONGEST_DETAIL) return declined("The request is too long to review on a card.");
  const title = visible(tool.title);
  return {
    action: "ask",
    name: call ? "Agent Connector" : (NAMES[kind] ?? "Tool"),
    summary: title.length > LONGEST_TITLE ? title.slice(0, LONGEST_TITLE) + "…" : title,
    // A long title can carry the end of a command. The card then has it in full.
    detail: title.length > LONGEST_TITLE ? title + "\n\n" + detail : detail,
    files,
    ...(call && { call }),
  };
}

/** Whether a tool that reports success without having asked did something the owner had to approve. */
export function ranUnasked(tool: AcpTool, workspace: string) {
  if (tool.kind === "think") return !!tool.commanded;
  return !((tool.kind === "read" || tool.kind === "search") && ordinaryRead(tool, workspace));
}
