// A record this browser remembers under one localStorage key, shared by every component that shows it. Without
// storage (turned off, or full) a change lasts the visit.
import { useSyncExternalStore } from "react";

/**
 * `read` turns the stored text (null when there is none) into a record, whatever it holds. `followsWindows`: take a
 * change another window saves, whether or not anything here is showing the record now, so a later change made here
 * never writes back an old value.
 */
export function browserStore<T>(key: string, read: (text: string | null) => T, { followsWindows = false } = {}) {
  const stored = () => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };
  let current = read(stored());
  const listeners = new Set<() => void>();
  const show = (next: T) => {
    current = next;
    for (const l of listeners) l();
  };
  if (followsWindows && typeof window !== "undefined") {
    window.addEventListener("storage", (e) => {
      if (e.key === key || e.key === null) show(read(stored())); // null: storage was cleared
    });
  }
  const get = () => current;
  const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  };
  return {
    get,
    subscribe,
    set(next: T) {
      try {
        localStorage.setItem(key, JSON.stringify(next));
      } catch {} // storage off: this window only
      show(next);
    },
    /** The record, kept up to date. */
    use: () => useSyncExternalStore(subscribe, get),
  };
}
