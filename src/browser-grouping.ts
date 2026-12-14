// A browser's own Workbench grouping, as the page keeps it in local storage (web/src/Workbench.tsx), read for an import
// into the engine's workstreams (src/workstreams.ts, docs/workbench-workstreams-and-board-transition.md). The browser
// and the engine read the same text with this one function, so neither trusts the other's reading of it. It is pure:
// it imports nothing, touches no storage, and never changes or repairs what it is given.
//
// The format. `tasks` maps a task's placement key, the exact JSON text of [project, id, createdAt] with a null project
// for a task that has none, to its workstream's label and its milestone. `sessions` maps a top session's key to the
// exact JSON text of [project, label], with '' for no project, or to '' for an explicit Unassigned. A key that isn't
// there says nothing. A workstream exists in this format only as a label something names: one that only sessions name
// is as valid as any other.
//
// What can't be read exactly is never guessed at. A source that isn't this format, is too large or says a whole section
// twice is refused whole, and is never read as an empty one. One entry that is malformed, or is written twice so that
// a reader would silently keep the last, is set aside as a problem for the owner to correct, and the rest stay useful.
// Keys and labels are only ever compared and kept in Maps and Sets, so `__proto__` or `constructor` is text like any other.

/** The local storage key, and the name of the format. */
export const BROWSER_GROUPING = "agent-connector.workspace.v1";
/** The label the page shows for a placement that names none. */
export const DEFAULT_GROUP = "Task plan";

export const GROUPING_LIMITS = {
  /** Characters in the stored text, and entries of both sections together. More is refused, never cut short. */
  source: 1_000_000,
  entries: 2_000,
  /** Characters in a label, a project id, a task id and a session key: the engine's own limits. */
  label: 80,
  project: 500,
  task: 64,
  session: 300,
};

/** A workstream as this format names one: its project ('' for none) and its label, exactly as written. */
export interface GroupName {
  project: string;
  name: string;
}

export interface GroupedTask {
  /** The placement key, exactly as the page wrote it. */
  key: string;
  project: string;
  id: string;
  createdAt: number;
  group: GroupName;
  milestone: string;
}

export interface GroupedSession {
  session: string;
  /** Null: the owner's explicit Unassigned. */
  group: GroupName | null;
}

/** An entry set aside, left in the browser as it is. `field` is a part of the source that isn't of this format. */
export interface GroupingProblem {
  kind: "task" | "session" | "field";
  key: string;
  /**
   * `key`: it isn't an exact task or session key. `label`: its workstream or milestone isn't one bounded line.
   * `target`: it isn't an exact [project, label]. `malformed`: another shape. `repeated`: it is written more than once.
   */
  reason: "key" | "label" | "target" | "malformed" | "repeated";
}

/** Everything the source says that can be read exactly, in an order that doesn't depend on how it was written. */
export interface BrowserGrouping {
  groups: GroupName[];
  tasks: GroupedTask[];
  sessions: GroupedSession[];
  problems: GroupingProblem[];
  /** One text for what is said above, problems left out: equal for two browsers that say the same. For a fingerprint. */
  canonical: string;
}

export type GroupingRead = { ok: true; grouping: BrowserGrouping } | { ok: false; reason: "absent" | "too-large" | "unreadable"; message: string };

/** A group as one text: what the page's own workstream ids are. */
export const groupKey = ({ project, name }: GroupName) => JSON.stringify([project, name]);

/** The longest text a key or a target can be: every character of a project and a label or an id, escaped. */
const TUPLE = 2 * (GROUPING_LIMITS.project + GROUPING_LIMITS.label + GROUPING_LIMITS.task);

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what's refused
const CONTROL = /[\u0000-\u001f\u007f]/;
/** Half of a surrogate pair on its own: storage would rewrite it, and the text would then name something else. */
const BROKEN = /\p{Cs}/u;

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const plain = (text: string, max: number) => text.length <= max && !CONTROL.test(text) && !BROKEN.test(text);
/** A label as the page writes one: trimmed already. One that isn't is never trimmed here into another's name. */
const isLabel = (text: string) => plain(text, GROUPING_LIMITS.label) && text === text.trim();
const isProject = (text: string) => !!text.trim() && plain(text, GROUPING_LIMITS.project);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** A list written as JSON text exactly as the page writes it, or null: another spelling of it is another key. */
function tuple(text: string): unknown[] | null {
  if (text.length > TUPLE) return null;
  try {
    const value: unknown = JSON.parse(text);
    return Array.isArray(value) && JSON.stringify(value) === text ? value : null;
  } catch {
    return null;
  }
}

/**
 * What valid JSON text says more than once: JSON.parse keeps the last of them and says nothing. `whole`: a section.
 * `entries`: an entry, or a field of one, as the text of [section, key]. Deeper levels are no part of the format.
 */
function repeats(text: string): { whole: boolean; entries: Set<string> } {
  const entries = new Set<string>();
  const names: string[] = [];
  const seen: Set<string>[] = [];
  let whole = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "{" || c === "[") {
      depth++;
      if (depth <= 3) seen[depth] = new Set();
    } else if (c === "}" || c === "]") {
      depth--;
    } else if (c === '"') {
      const from = i;
      for (i++; text[i] !== '"'; i++) if (text[i] === "\\") i++;
      if (depth > 3) continue;
      let next = i + 1;
      while (next < text.length && " \t\r\n".includes(text[next])) next++;
      if (text[next] !== ":") continue;
      const name = JSON.parse(text.slice(from, i + 1)) as string;
      names[depth] = name;
      if (!seen[depth].has(name)) seen[depth].add(name);
      else if (depth === 1) whole = true;
      else entries.add(JSON.stringify([names[1], names[2]]));
    }
  }
  return { whole, entries };
}

function groupedTask(key: string, value: unknown): GroupedTask | GroupingProblem["reason"] {
  const named = tuple(key);
  if (named?.length !== 3) return "key";
  const [project, id, createdAt] = named;
  if (project !== null && (typeof project !== "string" || !isProject(project))) return "key";
  if (typeof id !== "string" || !id || !plain(id, GROUPING_LIMITS.task) || !Number.isSafeInteger(createdAt)) return "key";
  if (!isObject(value) || Object.keys(value).some((field) => field !== "stream" && field !== "milestone")) return "malformed";
  const { stream, milestone } = value;
  if (typeof stream !== "string" || typeof milestone !== "string") return "malformed";
  if (!isLabel(stream) || !isLabel(milestone)) return "label";
  // The page shows a placement with an empty label in the project's default plan, as one that names it.
  return { key, project: project ?? "", id, createdAt: createdAt as number, group: { project: project ?? "", name: stream || DEFAULT_GROUP }, milestone };
}

function groupedSession(session: string, value: unknown): GroupedSession | GroupingProblem["reason"] {
  const at = session.indexOf(":");
  if (at <= 0 || at === session.length - 1 || !plain(session, GROUPING_LIMITS.session)) return "key";
  if (typeof value !== "string") return "malformed";
  if (value === "") return { session, group: null };
  const named = tuple(value);
  if (named?.length !== 2) return "target";
  const [project, name] = named;
  if (typeof project !== "string" || (project !== "" && !isProject(project)) || typeof name !== "string") return "target";
  if (!name || !isLabel(name)) return "label";
  return { session, group: { project, name } };
}

/** Reads a browser's grouping from the text it stored, or says why it can't be read at all. It never throws. */
export function readBrowserGrouping(raw: unknown): GroupingRead {
  if (typeof raw !== "string") return { ok: false, reason: "absent", message: "There is no saved grouping to import." };
  const tooLarge = { ok: false, reason: "too-large", message: "The saved grouping is too large to import." } as const;
  const unreadable = { ok: false, reason: "unreadable", message: "The saved grouping can't be read. It was left as it is." } as const;
  if (raw.length > GROUPING_LIMITS.source) return tooLarge;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return unreadable;
  }
  if (!isObject(parsed)) return unreadable;
  const stored: Record<string, unknown> = parsed;
  const problems: GroupingProblem[] = [];
  /** A section's own entries. One of another shape is a problem, and the other section stays useful. */
  const section = (name: "tasks" | "sessions"): Array<[string, unknown]> | null => {
    const value = Object.hasOwn(stored, name) ? stored[name] : undefined;
    if (isObject(value)) return Object.entries(value);
    problems.push({ kind: "field", key: name, reason: "malformed" });
    return null;
  };
  const [tasksIn, sessionsIn] = [section("tasks"), section("sessions")];
  if (!tasksIn && !sessionsIn) return unreadable;
  if ((tasksIn?.length ?? 0) + (sessionsIn?.length ?? 0) > GROUPING_LIMITS.entries) return tooLarge;
  const twice = repeats(raw);
  if (twice.whole) return unreadable;
  for (const key of Object.keys(stored)) if (key !== "tasks" && key !== "sessions") problems.push({ kind: "field", key, reason: "malformed" });

  const tasks: GroupedTask[] = [];
  const sessions: GroupedSession[] = [];
  for (const [key, value] of tasksIn ?? []) {
    const read = twice.entries.has(JSON.stringify(["tasks", key])) ? "repeated" : groupedTask(key, value);
    if (typeof read === "string") problems.push({ kind: "task", key, reason: read });
    else tasks.push(read);
  }
  for (const [key, value] of sessionsIn ?? []) {
    const read = twice.entries.has(JSON.stringify(["sessions", key])) ? "repeated" : groupedSession(key, value);
    if (typeof read === "string") problems.push({ kind: "session", key, reason: read });
    else sessions.push(read);
  }
  tasks.sort((a, b) => byText(a.key, b.key));
  sessions.sort((a, b) => byText(a.session, b.session));
  problems.sort((a, b) => byText(a.kind, b.kind) || byText(a.key, b.key));
  const named = new Map<string, GroupName>();
  for (const { group } of [...tasks, ...sessions]) if (group) named.set(groupKey(group), group);
  const groups = [...named].sort(([a], [b]) => byText(a, b)).map(([, group]) => group);
  const canonical = JSON.stringify([
    BROWSER_GROUPING,
    tasks.map((t) => [t.project, t.id, t.createdAt, t.group.name, t.milestone]),
    sessions.map((s) => [s.session, s.group && [s.group.project, s.group.name]]),
  ]);
  return { ok: true, grouping: { groups, tasks, sessions, problems, canonical } };
}
