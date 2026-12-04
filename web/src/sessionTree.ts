// Sessions as a forest: each subordinate session (a harness's sub-agent) under
// the session that owns it, to any depth. Built from the engine's parentKey
// alone, so it holds for every agent. Plain data, no React, tested from Node.
//
// A session whose owner isn't in the list (not loaded, hidden by the engine,
// unknown) is a root. So is every session on a cycle of owners (a broken log):
// no session is ever lost or shown twice.

/**
 * The name a session row shows: the user's own name for it in this sidebar, else the engine's title (a name given
 * in the agent beats a harness-generated one, like a sub-agent's nickname: the ledger's title ranks), else none.
 */
export const sessionName = (s: { title: string | null }, userName?: string) => userName ?? s.title ?? "Untitled session";

export interface TreeItem {
  key: string;
  parentKey?: string | null;
}

export interface SessionTree<T extends TreeItem> {
  /** Sessions with no owner in the list, in the list's order. */
  roots: T[];
  /** Each owner's subordinate sessions, in the list's order. */
  children: Map<string, T[]>;
  /** Each placed session's owner. */
  parentOf: Map<string, string>;
}

export function sessionTree<T extends TreeItem>(sessions: readonly T[]): SessionTree<T> {
  const byKey = new Map<string, T>();
  for (const s of sessions) if (!byKey.has(s.key)) byKey.set(s.key, s);
  const link = (s: T) => (s.parentKey && s.parentKey !== s.key && byKey.has(s.parentKey) ? s.parentKey : null);
  // Sessions on a cycle are cut loose; a chain that leads into a cycle stays attached to it.
  const onCycle = new Set<string>();
  const settled = new Set<string>();
  for (const start of byKey.keys()) {
    const path: string[] = [];
    const at = new Map<string, number>();
    let key: string | null = start;
    while (key !== null && !settled.has(key)) {
      if (at.has(key)) {
        for (const k of path.slice(at.get(key))) onCycle.add(k);
        break;
      }
      at.set(key, path.length);
      path.push(key);
      key = link(byKey.get(key)!);
    }
    for (const k of path) settled.add(k);
  }
  const roots: T[] = [];
  const children = new Map<string, T[]>();
  const parentOf = new Map<string, string>();
  for (const s of byKey.values()) {
    const parent = onCycle.has(s.key) ? null : link(s);
    if (parent === null) roots.push(s);
    else {
      parentOf.set(s.key, parent);
      children.set(parent, [...(children.get(parent) ?? []), s]);
    }
  }
  return { roots, children, parentOf };
}

/** `key`'s owners, nearest first. */
export function ancestorsOf(tree: SessionTree<TreeItem>, key: string): string[] {
  const out: string[] = [];
  for (let at = tree.parentOf.get(key); at !== undefined && !out.includes(at); at = tree.parentOf.get(at)) out.push(at);
  return out;
}

/**
 * The tree cut down to the sessions `keep` passes, and the owners of any that do: an owner that's filtered out
 * still shows while one of its subordinate sessions is shown (it gives that session its place).
 */
export function pruneTree<T extends TreeItem>(tree: SessionTree<T>, keep: (s: T) => boolean): SessionTree<T> {
  const memo = new Map<string, boolean>();
  const shows = (s: T): boolean => {
    const known = memo.get(s.key);
    if (known !== undefined) return known;
    memo.set(s.key, false); // the tree has no cycles; this only guards against a bad input
    const v = keep(s) || (tree.children.get(s.key) ?? []).some(shows);
    memo.set(s.key, v);
    return v;
  };
  const children = new Map<string, T[]>();
  const parentOf = new Map<string, string>();
  for (const [parent, list] of tree.children) {
    const kept = list.filter(shows);
    if (kept.length) children.set(parent, kept);
    for (const s of kept) parentOf.set(s.key, parent);
  }
  return { roots: tree.roots.filter(shows), children, parentOf };
}

/** The tree without the sessions `gone` picks, and everything under them. */
export function withoutSubtrees<T extends TreeItem>(tree: SessionTree<T>, gone: (s: T) => boolean): SessionTree<T> {
  const children = new Map<string, T[]>();
  const parentOf = new Map<string, string>();
  const walk = (list: T[]): T[] =>
    list.filter((s) => {
      if (gone(s)) return false;
      const kept = walk(tree.children.get(s.key) ?? []);
      if (kept.length) children.set(s.key, kept);
      for (const c of kept) parentOf.set(c.key, s.key);
      return true;
    });
  return { roots: walk(tree.roots), children, parentOf };
}

/** Whether any session under `key`, at any depth, passes `test`. */
export function someUnder<T extends TreeItem>(tree: SessionTree<T>, key: string, test: (s: T) => boolean): boolean {
  return (tree.children.get(key) ?? []).some((c) => test(c) || someUnder(tree, c.key, test));
}

/** How many sessions are under `key`, at every depth: the total of its sub-agent sessions, whatever their state. */
export function descendantCount<T extends TreeItem>(tree: SessionTree<T>, key: string): number {
  return (tree.children.get(key) ?? []).reduce((n, c) => n + 1 + descendantCount(tree, c.key), 0);
}

/** Sub-agents in the order they were started (then by key): a row keeps its place as updates arrive. */
export const byStart = (a: { key: string; startedAt?: number | null }, b: { key: string; startedAt?: number | null }) =>
  (a.startedAt ?? Number.MAX_SAFE_INTEGER) - (b.startedAt ?? Number.MAX_SAFE_INTEGER) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

export interface LabelSource {
  key: string;
  sessionId: string;
  title: string | null;
  role?: { task: string | null; nickname: string | null };
}

/** A row's words: the primary label, and what tells it apart (the harness's nickname for a sub-agent). */
export interface RowLabel {
  primary: string;
  secondary?: string;
  /** Set where rows side by side would read the same: the end of the session id, never cut short. */
  tag?: string;
}

/**
 * The user's own name for the session wins; else the session's title as the engine ranked it (a name given in the
 * agent stays). Only where that title is just the one made from the sub-agent's role ("Task · Nickname", or either
 * alone), or there's none, does the task lead. A sub-agent's nickname follows, unless it's already the label.
 */
export function rowLabel(s: LabelSource, userName?: string): RowLabel {
  const task = s.role?.task ?? undefined;
  const nickname = s.role?.nickname ?? undefined;
  const title = s.title?.replace(/\s+/g, " ").trim() || undefined;
  const made = [[task, nickname].filter(Boolean).join(" · "), task, nickname].filter(Boolean);
  const primary = userName ?? (task && (!title || made.includes(title)) ? task : sessionName(s));
  return nickname && nickname !== primary ? { primary, secondary: nickname } : { primary };
}

/**
 * Labels for sessions shown side by side (a bar's rows, or one owner's sub-agents). Where two read the same, each
 * gets the end of its session id, as long as it takes to tell them apart.
 */
export function distinctLabels<T extends LabelSource>(list: readonly T[], labelOf: (s: T) => RowLabel): Map<string, RowLabel> {
  const out = new Map(list.map((s) => [s.key, labelOf(s)]));
  const text = (l: RowLabel) => `${l.primary}\u0000${l.secondary ?? ""}`;
  const groups = new Map<string, T[]>();
  for (const s of list) groups.set(text(out.get(s.key)!), [...(groups.get(text(out.get(s.key)!)) ?? []), s]);
  for (const same of groups.values()) {
    if (same.length < 2) continue;
    const ids = same.map((s) => s.sessionId);
    let n = 4;
    while (n < Math.max(...ids.map((id) => id.length)) && new Set(ids.map((id) => id.slice(-n))).size < ids.length) n += 2;
    for (const s of same) {
      out.set(s.key, { ...out.get(s.key)!, tag: `#${s.sessionId.slice(-n)}` });
    }
  }
  return out;
}

/**
 * What a row may say about a session's state, from the engine's live state only (LiveState): running; waiting,
 * which is an approval or a question for the user; idle; closed. Anything else is unknown, said as such. The model
 * has no evidence of a failed, completed or stopped run, so none is shown.
 */
export type RowState = { kind: "running" | "attention" | "idle" | "closed"; label: string } | { kind: "unknown"; label: string };

export function rowState(state: unknown): RowState {
  switch (state) {
    case "running":
      return { kind: "running", label: "Running" };
    case "waiting":
      return { kind: "attention", label: "Needs your approval or answer" };
    case "idle":
      return { kind: "idle", label: "Idle" };
    case "closed":
      return { kind: "closed", label: "Closed" };
    default:
      return { kind: "unknown", label: "State unknown" };
  }
}

/**
 * After hiding what `gone` picks, the row to select instead of a hidden one: the next row shown, else the one before,
 * else none. `chain` is the selected session and its owners, nearest first: a session under a folded bar or owner
 * counts from the row it's shown under.
 */
export function nextShown<T extends { key: string }>(rows: readonly T[], chain: readonly string[], gone: (s: T) => boolean): string | null {
  const at = chain.map((k) => rows.findIndex((s) => s.key === k)).find((i) => i >= 0) ?? -1;
  const order = at < 0 ? rows : [...rows.slice(at), ...rows.slice(0, at).reverse()];
  return order.find((s) => !gone(s))?.key ?? null;
}

/** Rows and every session under them, depth first, with how deep each sits (for a list without disclosures). */
export function withDepth<T extends { key: string }>(rows: readonly T[], children: ReadonlyMap<string, readonly T[]>): { s: T; depth: number }[] {
  const out: { s: T; depth: number }[] = [];
  const walk = (s: T, depth: number) => {
    out.push({ s, depth });
    for (const c of children.get(s.key) ?? []) walk(c, depth + 1);
  };
  for (const s of rows) walk(s, 0);
  return out;
}
