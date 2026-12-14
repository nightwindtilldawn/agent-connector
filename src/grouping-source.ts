// Data-only boundary. References last for one project draft. No tools, ledger, model configuration or write callbacks.
export interface Topic {
  ref: string;
  terms: string[];
  neighbors: string[];
  destination?: string;
}
export interface SuggestionInput {
  version: 1;
  draft: string;
  tasks: Topic[];
  subjects: { ref: string; held: string[]; reviewed: string[] }[];
}
export interface Candidate {
  ref: string;
  target: string | null;
  alternatives: string[];
  evidence: string[];
  score: number;
  reason: "direct" | "related" | "cluster" | "ambiguous" | "insufficient";
}
export interface Cluster {
  ref: string;
  name: string;
  tasks: string[];
}
export interface Suggestions {
  version: 1;
  draft: string;
  groups: Cluster[];
  rows: Candidate[];
}
export interface SuggestionSource {
  readonly version: string;
  suggest(input: Readonly<SuggestionInput>): Suggestions | Promise<Suggestions>;
}
export const MAX_ROWS = 200;
export const MAX_GROUPS = 20;
export function titleTerms(titles: string[]): string[][] {
  const counts = new Map<string, number>();
  const tokens = titles.map((title) =>
    [
      ...new Set(
        title
          .normalize("NFC")
          .toLowerCase()
          .split(/\s+/u)
          .filter((w) => /^\p{L}{3,32}$/u.test(w)),
      ),
    ].slice(0, 24),
  );
  for (const row of tokens) for (const t of row) counts.set(t, (counts.get(t) ?? 0) + 1);
  return tokens.map((row) => row.filter((t) => counts.get(t)! >= 2));
}
const unique = (items: string[]) => [...new Set(items)].sort();
const overlap = (a: Topic, b: Topic) => a.terms.filter((t) => b.terms.includes(t));
// Only directly connected tasks are neighbors. Neither a common term nor a session name creates a link.
export function clusterEvidence(input: SuggestionInput) {
  const tasks = new Map([...input.tasks].sort((a, b) => (a.ref < b.ref ? -1 : 1)).map((t) => [t.ref, t] as const));
  const groups: Cluster[] = [];
  const novel = new Map<string, string>();
  const seen = new Set<string>();
  // A new group needs connected, unplaced work with at least two shared terms and no competing placed neighbor.
  for (const t of tasks.values()) {
    if (t.destination || seen.has(t.ref) || groups.length === MAX_GROUPS) continue;
    const component = [t];
    seen.add(t.ref);
    let conflict = false;
    for (const u of component)
      for (const id of u.neighbors) {
        const v = tasks.get(id);
        if (!v || v.destination) {
          conflict = true;
          continue;
        }
        if (overlap(u, v).length < 2) continue;
        if (!seen.has(id)) {
          seen.add(id);
          component.push(v);
        }
      }
    if (conflict || component.length < 2 || component.length > 8) continue;
    const common = t.terms.filter((w) => component.every((u) => u.terms.includes(w)));
    if (common.length < 2) continue;
    const name = common.slice(0, 3).join(" ").slice(0, 80).trim();
    if (!name.isWellFormed() || name.length > 80) continue;
    const ref = "g" + groups.length;
    groups.push({ ref, name, tasks: component.map((u) => u.ref) });
    for (const u of component) novel.set(u.ref, ref);
  }
  return { groups, novel, tasks };
}
export function rank(input: SuggestionInput, threshold = 0.9, margin = 0.2, directOnly = false): Suggestions {
  const { groups, novel, tasks } = clusterEvidence(input);
  const rows = input.subjects.map(({ ref, held, reviewed }): Candidate => {
    const evidence = unique([...held, ...reviewed]);
    if (evidence.some((id) => !tasks.has(id))) return { ref, target: null, alternatives: [], evidence: [], score: 0, reason: "insufficient" };
    const scores = new Map<string, number>();
    const winners = new Set<string>();
    let missing = false,
      competing = false;
    for (const id of held) {
      const task = tasks.get(id)!;
      const direct = task.destination ?? novel.get(id);
      if (direct) {
        scores.set(direct, 1);
        winners.add(direct);
        continue;
      }
      const choices = new Map<string, number>();
      if (!directOnly)
        for (const key of task.neighbors) {
          const other = tasks.get(key);
          if (!other?.destination) continue;
          const shared = overlap(task, other).length;
          if (shared < 2) continue;
          const similarity = shared / Math.sqrt(task.terms.length * other.terms.length);
          choices.set(other.destination, Math.max(choices.get(other.destination) ?? 0, similarity));
        }
      const ordered = [...choices].sort((a, b) => b[1] - a[1]);
      if (!ordered.length) {
        missing = true;
        continue;
      }
      const [best, second] = ordered;
      if (second && best[1] - second[1] < margin) competing = true;
      if (best[1] < threshold) missing = true;
      winners.add(best[0]);
      for (const [k, v] of ordered) scores.set(k, Math.max(v, scores.get(k) ?? 0));
    }
    const alternatives = unique([...scores.keys(), ...reviewed.flatMap((id) => tasks.get(id)?.destination ?? novel.get(id) ?? [])]);
    // Never average away conflicting work. Reviews can veto a placement, never establish one.
    const ambiguous = competing || winners.size > 1 || (reviewed.length > 0 && alternatives.length > 1);
    if (reviewed.some((id) => !tasks.get(id)?.destination && !novel.has(id))) missing = true;
    const target = !ambiguous && !missing && held.length && evidence.length <= 8 ? ([...winners][0] ?? null) : null;
    return {
      ref,
      target,
      alternatives: target ? [target, ...alternatives.filter((k) => k !== target)].slice(0, 3) : alternatives.slice(0, 3),
      evidence: evidence.slice(0, 8),
      score: target ? (scores.get(target) ?? 0) : 0,
      reason: ambiguous
        ? "ambiguous"
        : !target
          ? "insufficient"
          : held.every((id) => novel.has(id))
            ? "cluster"
            : held.every((id) => tasks.get(id)?.destination === target)
              ? "direct"
              : "related",
    };
  });
  return { version: 1, draft: input.draft, groups, rows };
}
export function checkInput(input: SuggestionInput) {
  const tasks = new Map(input.tasks.map((t) => [t.ref, t]));
  if (
    input.version !== 1 ||
    tasks.size !== input.tasks.length ||
    new Set(input.subjects.map((s) => s.ref)).size !== input.subjects.length ||
    input.subjects.length > MAX_ROWS ||
    input.tasks.some((t) => t.neighbors.some((n) => n === t.ref || !tasks.get(n)?.neighbors.includes(t.ref))) ||
    input.subjects.some((s) => [...s.held, ...s.reviewed].some((id) => !tasks.has(id)))
  )
    throw Error("Inconsistent suggestion evidence");
}
export const localSource: SuggestionSource = {
  version: "direct/1",
  suggest: (input) => {
    checkInput(input);
    return rank(input, 1, 1, true);
  },
};

// Fail closed on malformed, unsupported or ungrounded output. Return only allowlisted fields.
export function validateDraft(input: SuggestionInput, response: Suggestions, local = false): Suggestions {
  checkInput(input);
  const bad = () => {
    throw Error("Invalid organization suggestions");
  };
  const exact = (x: object, keys: string) => Object.keys(x).sort().join(",") === keys;
  if (
    !response ||
    !exact(response, "draft,groups,rows,version") ||
    response.version !== 1 ||
    response.draft !== input.draft ||
    !Array.isArray(response.rows) ||
    !Array.isArray(response.groups) ||
    response.rows.length > MAX_ROWS ||
    response.groups.length > MAX_GROUPS ||
    new TextEncoder().encode(JSON.stringify(response)).length > 262144
  )
    bad();
  const tasks = new Map(input.tasks.map((t) => [t.ref, t]));
  const subjects = new Map(input.subjects.map((t) => [t.ref, t]));
  const created = new Map<string, string>();
  const refs = new Set(input.tasks.flatMap((t) => t.destination ?? []));
  for (const g of response.groups) {
    if (
      !exact(g, "name,ref,tasks") ||
      typeof g.ref !== "string" ||
      !/^g\d{1,3}$/.test(g.ref) ||
      refs.has(g.ref) ||
      typeof g.name !== "string" ||
      !g.name.trim() ||
      !g.name.isWellFormed() ||
      g.name.length > 80 ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(g.name) ||
      !Array.isArray(g.tasks) ||
      g.tasks.length < 2 ||
      g.tasks.length > 8
    )
      bad();
    refs.add(g.ref);
    for (const t of g.tasks) {
      if (created.has(t) || !tasks.has(t) || tasks.get(t)?.destination) bad();
      created.set(t, g.ref);
    }
    const shared = tasks.get(g.tasks[0])!.terms.filter((w) => g.tasks.every((id) => tasks.get(id)?.terms.includes(w)));
    if (
      shared.length < 2 ||
      g.name !== shared.slice(0, 3).join(" ").slice(0, 80).trim() ||
      g.tasks.some((id) => tasks.get(id)!.neighbors.some((n) => !tasks.has(n) || tasks.get(n)?.destination))
    )
      bad();
    const connected = new Set([g.tasks[0]]);
    for (const t of connected) for (const n of tasks.get(t)!.neighbors) if (g.tasks.includes(n)) connected.add(n);
    if (connected.size !== g.tasks.length) bad();
  }
  for (const row of response.rows) {
    const s = subjects.get(row.ref);
    if (
      !s ||
      !exact(row, "alternatives,evidence,reason,ref,score,target") ||
      !Number.isFinite(row.score) ||
      row.score < 0 ||
      row.score > 1 ||
      !Array.isArray(row.evidence) ||
      !Array.isArray(row.alternatives) ||
      row.evidence.length > 8 ||
      row.alternatives.length > 3 ||
      !["direct", "cluster", "related", "ambiguous", "insufficient"].includes(row.reason)
    )
      return bad();
    subjects.delete(row.ref);
    const known = unique([...s.held, ...s.reviewed]);
    if (JSON.stringify(row.evidence) !== JSON.stringify(known.slice(0, 8))) bad();
    const destinations = new Set(known.flatMap((id) => tasks.get(id)?.destination ?? created.get(id) ?? []));
    const supports = (id: string, k: string) => {
      const t = tasks.get(id)!;
      if (t.destination || created.has(id)) return (t.destination ?? created.get(id)) === k;
      return t.neighbors.some((n) => tasks.get(n)?.destination === k);
    };
    if (row.alternatives.some((k) => !refs.has(k) || !known.some((id) => supports(id, k)))) bad();
    const why =
      row.target === null
        ? null
        : s.held.every((id) => created.has(id))
          ? "cluster"
          : s.held.every((id) => tasks.get(id)?.destination === row.target)
            ? "direct"
            : "related";
    if (row.target === null && row.reason !== "insufficient" && row.reason !== "ambiguous") bad();
    if (
      row.target !== null &&
      (why !== row.reason ||
        !row.alternatives.includes(row.target) ||
        known.length > 8 ||
        !s.held.length ||
        [...destinations].some((k) => k !== row.target) ||
        !s.held.every((id) => supports(id, row.target!)))
    )
      bad();
  }
  if (subjects.size) bad();
  if (local && JSON.stringify(response) !== JSON.stringify(rank(input, 1, 1, true))) bad();
  return response;
}
