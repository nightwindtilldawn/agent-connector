// What says which workstream a session belongs to (docs/adr/0008-session-organization.md, "Where a place comes from").
// Pure: facts in, an answer out. No text is judged here beyond exact references and shared words, and words alone never
// place anything: an agent decides what is related.
import { createHash } from "node:crypto";
import type { PlaceGround } from "./api-types.ts";
import { initiativeKey } from "./workstream-name.ts";

/** A task a session held, or that its run assigns it now. */
export interface TaskWork {
  task: string;
  /** The task's active workstream, or null. */
  stream: string | null;
  at: number;
}
export interface Evidence {
  /** Its name as the user or its client gave it. Never a title cut from a prompt. */
  name: string | null;
  worked: readonly TaskWork[];
  reviewed: readonly { task: string; stream: string | null }[];
  /** Pull requests and issues its name, its purpose and its plan name. */
  refs: readonly string[];
  /** Its own word on what it is for. */
  purpose: string | null;
  /** The one workstream of the others in its linked worktree, where nothing else is known of it. */
  beside: string | null;
}

type Row = { task: string; stream: string | null };
/** Evidence as a place keeps it: the same text for the same evidence, in whatever order it was read. */
export function evidenceText(e: Evidence): string {
  const tasks = (rows: readonly Row[]) => [...new Set(rows.map((r) => JSON.stringify([r.task, r.stream])))].sort();
  return JSON.stringify([e.name, tasks(e.worked), tasks(e.reviewed), [...new Set(e.refs)].sort(), e.purpose, e.beside]);
}
export function readEvidence(text: string): Evidence {
  const [name, worked, reviewed, refs, purpose, beside] = JSON.parse(text) as [string | null, string[], string[], string[], string | null, string | null];
  const rows = (kept: string[]) =>
    kept.map((r) => {
      const [task, stream] = JSON.parse(r) as [string, string | null];
      return { task, stream, at: 0 };
    });
  return { name, worked: rows(worked), reviewed: rows(reviewed), refs, purpose, beside };
}
export const evidenceDigest = (e: Evidence): string => createHash("sha256").update(evidenceText(e)).digest("hex");

/** A pull request or an issue: "#280", or its address. Two digits at least, so that "step #2" is none. */
const REFERENCE = /(?:^|[^\w&#/])#(\d{2,6})(?![\w-])|\/(?:pull|issues)\/(\d{1,6})(?!\d)|\bPRs?\s+#?(\d{1,6})\b/giu;
export function references(...texts: readonly (string | null | undefined)[]): string[] {
  const found = new Set<string>();
  for (const text of texts) for (const m of (text ?? "").matchAll(REFERENCE)) found.add(`#${Number(m[1] ?? m[2] ?? m[3])}`);
  return [...found];
}

/** How many of its latest tasks say where a session belongs: one errand elsewhere moves nothing, a second one does. */
const LATEST = 3;

/**
 * The workstream of most of the last three tasks a session worked on: with as many in two, the one it is in, else the
 * newest. `newest`: when it began the newest of them there.
 */
export function recordsPlace(worked: readonly TaskWork[], current: string | null): { stream: string; newest: number; tasks: string[] } | null {
  const each = new Map<string, TaskWork>();
  for (const w of worked) if (w.stream && (each.get(w.task)?.at ?? Number.NEGATIVE_INFINITY) < w.at) each.set(w.task, w);
  const latest = [...each.values()].sort((a, b) => b.at - a.at || (a.task < b.task ? -1 : 1)).slice(0, LATEST);
  if (!latest.length) return null;
  const count = (stream: string) => latest.filter((w) => w.stream === stream).length;
  const most = Math.max(...latest.map((w) => count(w.stream as string)));
  const tied = latest.filter((w) => count(w.stream as string) === most).map((w) => w.stream as string);
  const stream = current && tied.includes(current) ? current : tied[0];
  const there = latest.filter((w) => w.stream === stream);
  return { stream, newest: there[0].at, tasks: there.map((w) => w.task) };
}

/** The one workstream whose tasks, name or purpose cite what a session cites. Null where two do, or none. */
export function referencePlace(refs: readonly string[], cited: ReadonlyMap<string, ReadonlySet<string>>): { stream: string; refs: string[] } | null {
  const streams = new Set(refs.flatMap((r) => [...(cited.get(r) ?? [])]));
  if (streams.size !== 1) return null;
  const [stream] = streams;
  return { stream, refs: refs.filter((r) => cited.get(r)?.has(stream)) };
}

export const STRONG: Record<PlaceGround, boolean> = { records: true, session: true, lead: true, reference: false, worktree: false };

// ---- related workstreams ----

const COMMON = new Set(
  "the and for with from into this that its our new all add fix make work task tasks session sessions project workstream workstreams initiative feature update support improve implement implementation build better using use via".split(
    " ",
  ),
);
function words(...texts: readonly string[]): Set<string> {
  const found = texts.flatMap(
    (t) =>
      t
        .normalize("NFKC")
        .toLowerCase()
        .match(/[\p{L}\p{N}]+/gu) ?? [],
  );
  return new Set(found.filter((w) => w.length > 2 && !COMMON.has(w)).map((w) => (w.length > 4 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w)));
}
const shared = (a: Set<string>, b: Set<string>) => [...a].filter((w) => b.has(w));

export interface Described {
  id: string;
  /** Asked for by a session and not made yet: `id` is the suggestion's. */
  suggested?: true;
  name: string;
  purpose: string;
  refs: ReadonlySet<string>;
}
export interface Related {
  id: string;
  suggested?: true;
  /** Its name is the same but for case and spaces: no second one can be made. */
  sameName: boolean;
  words: string[];
  refs: string[];
  tasks: number;
}

/**
 * The workstreams a new one may be the same as, most alike first: for the agent to choose from, never to choose by.
 * `worked`: how many tasks the session that asks worked on in each.
 */
export function related(
  asked: { name: string; purpose: string; refs: readonly string[] },
  streams: readonly Described[],
  worked: ReadonlyMap<string, number>,
  limit = 5,
): Related[] {
  const key = initiativeKey(asked.name);
  const [name, all] = [words(asked.name), words(asked.name, asked.purpose)];
  return streams
    .map((s) => {
      const [itsName, itsAll] = [words(s.name), words(s.name, s.purpose)];
      const inName = shared(name, itsName);
      const inAll = shared(all, itsAll);
      const refs = asked.refs.filter((r) => s.refs.has(r));
      const sameName = !!key && initiativeKey(s.name) === key;
      const tasks = worked.get(s.id) ?? 0;
      const nameAlike = inName.length > 0 && inName.length >= Math.min(name.size, itsName.size) / 2;
      const alike = nameAlike || (inAll.length > 1 && inAll.length >= Math.min(all.size, itsAll.size) * 0.4);
      const score = (sameName ? 1000 : 0) + refs.length * 20 + tasks * 10 + inName.length * 5 + inAll.length;
      return {
        id: s.id,
        ...(s.suggested && { suggested: s.suggested }),
        sameName,
        words: inAll,
        refs,
        tasks,
        score,
        counts: sameName || refs.length > 0 || tasks > 0 || alike,
      };
    })
    .filter((s) => s.counts)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
    .slice(0, limit)
    .map(({ score: _score, counts: _counts, ...s }) => s);
}
