import type { KnowledgeRevision, MemorySnapshot, MemoryScope, ProjectMemoryGraph } from "../../src/api-types.ts";

export type MemoryRow = {
  key: string;
  id: string;
  kind: "Owner record" | "Shared copy" | "Contribution" | "Observation" | "Revision";
  text: string;
  at: number;
  author?: string;
  reason?: string | null;
  shared?: boolean;
  collection?: boolean;
  citation?: string;
  status?: string;
  predecessor?: string | null;
};

export function revisionRow(r: KnowledgeRevision, historical = false): MemoryRow {
  return {
    key: r.item,
    id: r.id,
    kind: historical ? "Revision" : "Owner record",
    text: r.body,
    reason: r.grounds,
    shared: r.sharedWithSessions,
    collection: !!r.sharedCollection,
    at: r.observedAt,
    predecessor: r.predecessor,
  };
}

type SourceRows = { [K in MemoryScope]: { scope: K; rows: ProjectMemoryGraph[K]["rows"] } }[MemoryScope];
export function memoryRows(page: SourceRows): MemoryRow[] {
  switch (page.scope) {
    case "records":
      return page.rows.map((r) => revisionRow(r));
    case "observations":
      return page.rows.map((r) => ({
        key: r.id,
        id: r.id,
        kind: "Observation",
        text: r.excerpt ?? "Source text unavailable",
        author: r.author,
        at: r.proposedAt,
        citation: r.revision,
        status: r.status === "dismissed" ? "Dismissed" : r.excerpt === null ? "Source unavailable" : r.current ? "Current source" : "Earlier source",
      }));
    case "shared":
      return page.rows.map((r) => ({
        key: r.revision,
        id: r.revision,
        kind: r.kind === "owner" ? "Shared copy" : "Contribution",
        text: r.body,
        at: r.observedAt,
        author: r.author,
        reason: r.kind === "contribution" ? r.grounds : null,
        shared: true,
      }));
  }
}

export function brief(body: string, limit = 64) {
  const text = body.replace(/\s+/g, " ").trim();
  const letters = Array.from(text);
  return letters.length > limit ? letters.slice(0, limit).join("") + "…" : text;
}

export function stamp(at: number) {
  return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

export type Link = { citationId?: string; name: string; text: string; detail?: string; row?: MemoryRow };
/** Relationships come only from identifiers in the ledger. No keyword links or inferred verdicts. */
export function connections(page: MemorySnapshot, row: MemoryRow, versions: MemoryRow[]): Link[] {
  const links: Link[] = [];
  if (row.reason) links.push({ name: row.kind === "Contribution" ? "Reported grounds" : "Correction reason", text: row.reason });
  if (row.author) links.push({ name: row.kind === "Observation" ? "Reporting task" : "Reported by", text: row.author });
  if (page.scope === "shared") return links;
  if (row.kind === "Observation") {
    const candidate = page.scope === "observations" ? page.rows.find((r) => r.id === row.id) : undefined;
    const source = candidate?.excerpt == null ? undefined : versions.find((r) => r.id === row.citation && r.key === candidate.item);
    links.push({ name: "Cited revision", text: source?.text ?? "Source outside these revisions or unavailable", detail: row.citation, row: source });
  } else {
    const previous = versions.find((r) => r.id === row.predecessor);
    const next = versions.find((r) => r.predecessor === row.id);
    if (previous) links.push({ name: previous.shared ? "Revises shared copy" : "Revises", text: previous.text, row: previous });
    if (next) links.push({ name: next.shared ? "Revised by shared copy" : "Revised by", text: next.text, row: next });
    if (row.shared) links.push({ name: "Shared copy", text: "Authorized sessions can read this exact revision." });
    const pinned = versions.find((r) => r.shared && r.id !== row.id);
    if (pinned && pinned !== previous && pinned !== next) links.push({ name: "Shared revision", text: pinned.text, row: pinned });
    const observations = page.scope === "records" ? page.citations.rows : page.rows;
    for (const c of observations)
      if (c.item === row.key && c.revision === row.id && c.excerpt !== null) {
        links.push({
          citationId: c.id,
          name: c.status === "dismissed" ? "Dismissed observation" : "Cited by observation",
          text: c.excerpt,
          detail: c.author + " · " + stamp(c.proposedAt),
        });
      }
  }
  return links;
}
