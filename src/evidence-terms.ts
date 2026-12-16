// Owner search only. Match SQLite lower() without changing the offsets of non-ASCII text.
export const MAX_EVIDENCE_TERMS = 8;
export type EvidenceMatch = "phrase" | "all";
export function foldEvidence(text: string) {
  return text.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

export function evidenceTerms(query: string, match: EvidenceMatch): string[] {
  const trimmed = foldEvidence(query.trim());
  if (!trimmed) return [];
  return match === "phrase" ? [trimmed] : [...new Set(trimmed.split(/\s+/u))];
}
