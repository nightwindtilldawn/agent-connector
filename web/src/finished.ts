// Finished turns (Stage 5): a session the strip saw working that stopped
// without waiting on you (Claude Code went idle, a Codex or DeepSeek turn
// closed, Grok went idle) is listed as finished until you look at it: open it
// in the workbench (the conversation in front, the window focused), click its
// row in the strip, dismiss it, or clear them all. Working again takes it off
// (it's back under Working), and so does a day passing.
//
// Only the strip notices, by comparing each session's state with the one it
// saw last; the first look records states without listing anything, so
// starting the app never lists old sessions. Nothing is noticed while the app
// isn't running.
//
// Kept in this browser's storage for the engine's address, like the strip's
// preferences: the strip writes, the workbench clears, and each hears the
// other through the storage event. Plain functions plus a small store; the
// functions are tested with plain Node.
import { useSyncExternalStore } from "react";
import { projectName, type Session } from "./api.ts";

/** When each session finished: key → ms since epoch. */
export type Finished = Record<string, number>;

/** A finished session nobody looked at is dropped after this long. */
export const FINISHED_KEEP_MS = 24 * 60 * 60 * 1000;

/**
 * What finished between two looks: a session that was running and now is
 * idle or closed. One that's running again is taken off; waiting is neither
 * (the waiting list has it). Old entries expire.
 */
export function noteFinished(previous: Map<string, Session["state"]>, sessions: Session[], finished: Finished, now = Date.now()): Finished {
  const next: Finished = {};
  for (const [key, at] of Object.entries(finished)) if (now - at < FINISHED_KEEP_MS) next[key] = at;
  for (const s of sessions) {
    if (s.state === "running") delete next[s.key];
    else if (previous.get(s.key) === "running" && (s.state === "idle" || s.state === "closed")) next[s.key] = now;
  }
  return next;
}

export interface FinishedRow {
  key: string;
  agent: string;
  title: string;
  folder: string | null;
  at: number;
}

/** The strip's rows: newest first, leaving out sessions listed elsewhere (waiting) or no longer known. */
export function finishedRows(sessions: Session[], finished: Finished, listedElsewhere: Iterable<string> = []): FinishedRow[] {
  const skip = new Set(listedElsewhere);
  const byKey = new Map(sessions.map((s) => [s.key, s]));
  const rows: FinishedRow[] = [];
  for (const [key, at] of Object.entries(finished)) {
    const s = byKey.get(key);
    if (!s || skip.has(key) || s.state === "running") continue;
    const folder = s.cwd ? projectName(s.cwd) : null;
    const title = s.title?.trim() || folder || "New session";
    rows.push({ key, agent: s.agent, title, folder: folder && folder !== title ? folder : null, at });
  }
  return rows.sort((a, b) => b.at - a.at || (a.key < b.key ? -1 : 1));
}

/** Stored text to a record: anything that isn't a key with a time is dropped. */
export function readFinished(text: string | null): Finished {
  let v: unknown = null;
  try {
    v = JSON.parse(text ?? "null");
  } catch {} // not JSON: nothing finished
  const out: Finished = {};
  if (v && typeof v === "object" && !Array.isArray(v)) {
    for (const [k, at] of Object.entries(v)) if (typeof at === "number" && Number.isFinite(at)) out[k] = at;
  }
  return out;
}

// ---- The store, shared by the strip and the workbench ----

const KEY = "agent-connector.finished";
const listeners = new Set<() => void>();
const stored = () => {
  try {
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
};
let current: Finished = typeof localStorage === "undefined" ? {} : readFinished(stored());
const notify = () => {
  for (const l of listeners) l();
};
if (typeof window !== "undefined") {
  window.addEventListener("storage", (e) => {
    if (e.key !== KEY && e.key !== null) return;
    current = readFinished(stored());
    notify();
  });
}

function save(next: Finished) {
  const same = Object.keys(next).length === Object.keys(current).length && Object.entries(next).every(([k, at]) => current[k] === at);
  if (same) return;
  current = next;
  try {
    localStorage.setItem(KEY, JSON.stringify(current));
  } catch {} // storage off: this window only
  notify();
}

export const getFinished = () => current;
export const setFinished = (next: Finished) => save(next);

/** Seen: takes these sessions off the list. */
export function clearFinished(keys: Iterable<string>) {
  const next = { ...current };
  for (const k of keys) delete next[k];
  save(next);
}

export function useFinished(): Finished {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => current,
  );
}
