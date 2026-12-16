// Synthetic experiment only. Compare three candidate lists through the same P0 packet renderer.
import { contextSelector } from "../../src/knowledge/context-selectors.ts";
import { CONTEXT_LIMITS, contextTerms } from "../../src/knowledge/task-reads.ts";
import { prepareEvidence, type EvidenceManifest, type EvidenceTask, type PreparedEvidence } from "../shared-memory-p0/evidence.ts";
import { assemble, type PacketRequest } from "../shared-memory-p0/packet.ts";

type Input = Omit<PacketRequest, "selector" | "nominations">;
type Rendered = ReturnType<typeof assemble>;
type Outcome =
  | { state: "selected"; reason: "matched" }
  | { state: "ambiguous"; reason: "short-multiple" }
  | { state: "abstain"; reason: "unsupported" | "term-limit" | "no-match" | "not-packed" | "lost-qualifier" };
export type RetrievalComparison = { state: "ineligible" } | (Outcome & { ids: string[]; substring: Rendered; bm25: Rendered; candidate: Rendered });

interface Filter {
  exact: boolean;
  short: boolean;
  matches: (body: string, start?: number, end?: number) => boolean;
}

// A narrow, explicit conjunctive query grammar. Never discard exclusions, unrecognised
// punctuation or a late qualifier to force a hit. No natural-language inference.
function qualifiers(query: string): Filter | "unsupported" | "term-limit" {
  const parts = [...new Set(query.trim().split(/\s+/u))];
  if (parts.length > CONTEXT_LIMITS.terms) return "term-limit";
  const han: string[] = [],
    names: string[] = [],
    words: string[] = [];
  for (const part of parts) {
    if (/^\p{Script=Han}+$/u.test(part) && [...part].length >= 2) han.push(part);
    else if (/^[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)*$/.test(part)) {
      if (/[_0-9]|[a-z][A-Z]|[A-Z][A-Z]/.test(part)) names.push(part);
      else words.push(part.toLowerCase());
    } else return "unsupported";
  }
  const exact = han.length + names.length > 0;
  return {
    exact,
    short: exact && parts.length === 1 && [...parts[0]].length <= 3,
    matches(body, start, end) {
      const points = start === undefined ? undefined : [...body];
      const lo = points ? points.slice(0, start).join("").length : 0;
      const hi = points ? points.slice(0, end).join("").length : body.length;
      const excerpt = body.slice(lo, hi);
      if (!han.every((part) => excerpt.includes(part))) return false;
      if (!names.length && !words.length) return true;
      // Use the original token boundaries. A cut through E700 must never create a new E70.
      const tokens = new Set<string>(),
        folded = new Set<string>();
      for (const m of body.matchAll(/[\p{ID_Continue}$]+/gu)) {
        if (m.index >= lo && m.index + m[0].length <= hi) {
          tokens.add(m[0]);
          folded.add(m[0].toLowerCase());
        }
      }
      return names.every((part) => tokens.has(part)) && words.every((part) => folded.has(part));
    },
  };
}

// A non-matching counterparty belongs with the seed. Require one intact qualifying
// seed per delivered component, even when the renderer shortened the quote.
function anchored(view: PreparedEvidence, ids: readonly string[], result: Rendered, filter: Filter) {
  const seeds = new Set(ids);
  const covered = new Set<string>();
  for (const entry of result.packet.entries) {
    if (!seeds.has(entry.revision)) continue;
    const group = view.group(entry.revision);
    const source = group.members.find((member) => member.row.revision === entry.revision);
    if (source && filter.matches(source.row.body, entry.start, entry.end)) {
      for (const member of group.members) covered.add(member.row.revision);
    }
  }
  return result.packet.entries.every((entry) => covered.has(entry.revision));
}

export function compareRetrieval(manifest: EvidenceManifest, task: EvidenceTask, input: Input): RetrievalComparison {
  const { query, delivery, unit, enrollment, taskRevision, budget } = input;
  if (query.length > CONTEXT_LIMITS.query || !query.trim()) return { state: "ineligible" };
  const terms = contextTerms(query);
  if (!terms.length) return { state: "ineligible" };
  const base = { unit, enrollment, taskRevision, query, delivery, budget };
  const selector = "fts5-bm25-v1";
  const substring = assemble(manifest, task, { ...base, selector: "substring-v1" });
  const bm25 = assemble(manifest, task, { ...base, selector });
  const controls = { substring, bm25 };
  const render = (nominations: string[]) => assemble(manifest, task, { ...base, selector, nominations });
  const abstain = (outcome: Outcome, ids: string[] = []) => ({ ...controls, ...outcome, ids, candidate: render([]) });
  const filter = qualifiers(query);
  if (typeof filter === "string") return abstain({ state: "abstain", reason: filter });

  const view = prepareEvidence(manifest, task);
  const window = view.visible.slice(0, CONTEXT_LIMITS.scan);
  const ranked = contextSelector(selector)!
    .rank(window, terms)
    .map((hit) => hit.revision);
  // BM25 order for exact-qualified lexical hits, then literal-only matches in ledger order.
  const union = new Map((filter.exact ? [...ranked, ...window] : ranked).map((row) => [row.revision, row]));
  const ids = [...union.values()].filter((row) => filter.matches(row.body)).map((row) => row.revision);
  if (!ids.length) return abstain({ state: "abstain", reason: "no-match" });
  if (filter.short && ids.length > 1) {
    const component = new Set(view.group(ids[0]).members.map((m) => m.row.revision));
    // An adjudicated pair projects to the same singleton for both seeds, including the suppressed one.
    const sameGroup = (id: string) => {
      if (component.has(id)) return true;
      const resolved = view.group(id).members;
      return component.size === 1 && resolved.length === 1 && component.has(resolved[0].row.revision);
    };
    if (!ids.every(sameGroup)) return abstain({ state: "ambiguous", reason: "short-multiple" }, ids);
  }
  const candidate = render(ids);
  if (!candidate.packet.entries.length) return { ...controls, ids, candidate, state: "abstain", reason: "not-packed" };
  if (!anchored(view, ids, candidate, filter)) return abstain({ state: "abstain", reason: "lost-qualifier" }, ids);
  return { ...controls, ids, candidate, state: "selected", reason: "matched" };
}
