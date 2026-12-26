import { shortIds } from "./short-ids.ts";

/**
 * Give lookalike rows a small, non-shrinking cue alongside the ellipsized title.
 * Pass the whole set before filtering or sorting. Prefer a distinguishing word
 * (including a case number in the middle of a long title) over an opaque id.
 */
export function sessionTails(
  keys: Iterable<string>,
  name: (key: string) => string,
  sessionId: (key: string) => string = (key) => key.slice(key.indexOf(":") + 1),
): Map<string, string> {
  const groups = new Map<string, string[]>();
  const names = new Map<string, string>();
  for (const key of keys) {
    const title = name(key).trim().replace(/\s+/g, " ");
    names.set(key, title);
    const prefix = title.slice(0, 10);
    const group = groups.get(prefix);
    if (group) group.push(key);
    else groups.set(prefix, [key]);
  }
  const tails = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const words = group.map((key) => names.get(key)!.split(/[\s/\\·•]+/u));
    const first = words[0];
    const point = first.findIndex((word, i) => words.some((row) => row[i] !== word));
    // If several titles share the same word there or one ends early, try the
    // last word before adding ids. Use the same rule whichever row comes first.
    const candidates = point < 0 ? [] : [words.map((row) => row[point])];
    candidates.push(words.map((row) => row.at(-1)!));
    const parts = candidates.find((set) => set.every(Boolean) && new Set(set).size === group.length);
    if (parts) {
      // Preserve the word in place. For long paths or identifiers, keep a short span
      // around the first differing character, so even a narrow row has space for the difference.
      const letters = parts.map((word) => [...word]);
      const difference = letters[0].findIndex((ch, i) => letters.some((row) => row[i] !== ch));
      // One name can be a prefix of another. Retain context on either side of that boundary.
      const from = Math.max(0, (difference < 0 ? letters[0].length : difference) - 2);
      const cues = letters.map((row) => (row.length <= 12 ? row.join("") : row.slice(from, from + 8).join("")));
      if (cues.every(Boolean) && new Set(cues).size === group.length) {
        for (const [i, key] of group.entries()) tails.set(key, cues[i]);
        continue;
      }
    }
    // Preserve the familiar #xxxx for identical titles. If providers share
    // an id, include the provider instead of inventing a display identity.
    const ids = group.map(sessionId);
    const distinct = new Set(ids).size;
    const shared = new Set<string>();
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) shared.add(id);
      seen.add(id);
    }
    let length = 4;
    while (length <= 10 && new Set(ids.map((id) => id.slice(-length))).size < distinct) length += 2;
    const short = length > 10 ? shortIds(group) : null;
    group.forEach((key, i) => {
      const provider = shared.has(ids[i]) ? key.slice(0, key.indexOf(":")) + " " : "";
      tails.set(key, provider + "#" + (short ? short(key) : ids[i].slice(-length)));
    });
  }
  return tails;
}
