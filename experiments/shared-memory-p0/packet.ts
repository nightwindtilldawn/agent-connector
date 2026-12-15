// A separate synthetic renderer. Deliberately not registered as a selector or an MCP tool.
import { createHash } from "node:crypto";
import { contextSelector } from "../../src/knowledge/context-selectors.ts";
import { CONTEXT_LIMITS, contextRef, contextTerms, type ContextEntry } from "../../src/knowledge/task-reads.ts";
import { contextText, type ContextDelivery } from "../../src/tool-text.ts";
import { prepareEvidence, type EvidenceManifest, type EvidenceTask, type EvidenceMember, type EvidenceGroup, type Claim } from "./evidence.ts";

export interface PacketRequest {
  unit: string;
  enrollment: string;
  taskRevision: string;
  query: string;
  delivery: ContextDelivery;
  selector: string;
  budget: number;
  // Diagnostic arm only. These are fixed by the independent selector before any runs.
  nominations?: readonly string[];
}

interface Entry extends ContextEntry {
  assessment: (EvidenceMember["claims"][number] & { sourceSpans?: Claim["required"] })[] | "unverified";
}
interface Packet {
  schema: "synthetic-p0/1";
  authorizedEnrollment: string;
  entries: Entry[];
  unresolved: [string, string][];
  caution?: string;
}

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
export const hasSlots = (used: number, needed: number) => used + needed <= CONTEXT_LIMITS.entries;
const size = (packet: Packet, delivery: ContextDelivery) => Buffer.byteLength(contextText(packet, delivery));
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;

// Each whole revision was checked as a unit, including claims outside this quote.
// Pick the cheapest actual serialization covering ALL spans. Consider full text too:
// omitting offsets can make it cheaper than the shortest truncated window.
function minimum(member: EvidenceMember, ref: string): Entry {
  const { row, required, claims } = member;
  const { source, revision, observedAt, digest, body } = row;
  const full: Entry = {
    ref,
    source,
    revision,
    observedAt,
    digest,
    status: "current",
    provenance: "owner-submission",
    assessment: !claims.length
      ? "unverified"
      : claims.length === 1
        ? claims
        : claims.map((c) => ({ ...c, sourceSpans: row.claims!.find((item) => item.id === c.id)!.required })),
    quote: body,
    truncated: false,
  };
  if (!required.length) return full;
  const points = [...body];
  let left = points.length,
    right = 0;
  for (const [start, end] of required) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > points.length)
      throw new Error("Invalid required span");
    left = Math.min(left, start);
    right = Math.max(right, end);
  }
  const width = Math.max(CONTEXT_LIMITS.minQuote, right - left);
  let best = full;
  // Nested entries have four additional spaces per line. Cut entries add two lines.
  // Measure in the actual wrapper instead of depending on indentation constants.
  const cost = (entry: Entry) => Buffer.byteLength(JSON.stringify({ entries: [entry] }, null, 2));
  let bytes = cost(full);
  for (let start = Math.max(0, right - width); start <= left && start + width <= points.length; start++) {
    const end = start + width;
    const cut = { ...full, quote: points.slice(start, end).join(""), truncated: true, start, end };
    const value = cost(cut);
    if (value < bytes) {
      best = cut;
      bytes = value;
    }
  }
  return best;
}

export function assemble(manifest: EvidenceManifest, task: EvidenceTask, request: PacketRequest) {
  const { unit, enrollment, selector, query, delivery, budget, taskRevision, nominations } = request;
  const ranker = contextSelector(selector);
  const terms = contextTerms(query);
  if (
    !uuid.test(unit) ||
    !uuid.test(enrollment) ||
    !taskRevision.trim() ||
    query.length > CONTEXT_LIMITS.query ||
    !ranker ||
    !terms.length ||
    !["tool", "push"].includes(delivery) ||
    !Number.isSafeInteger(budget) ||
    budget < CONTEXT_LIMITS.minBudget ||
    budget > CONTEXT_LIMITS.maxBudget
  )
    throw new Error("Invalid synthetic request");
  let packet: Packet = { schema: "synthetic-p0/1", authorizedEnrollment: enrollment, entries: [], unresolved: [] };
  if (size(packet, delivery) > budget) throw new Error("Envelope exceeds budget");
  const projected = prepareEvidence(manifest, task);
  const seeds = nominations ?? ranker.rank(projected.visible.slice(0, CONTEXT_LIMITS.scan), terms).map((r) => r.revision.revision);
  if (nominations) {
    const visible = new Set(projected.visible.map((row) => row.revision));
    if (new Set(seeds).size !== seeds.length || seeds.some((id) => !visible.has(id))) throw new Error("Invalid frozen selection");
  }
  // Internal diagnostics only, never sent to a client.
  const skipped: Record<Exclude<EvidenceGroup["state"], "ready"> | "capacity", number> = { unknown: 0, inapplicable: 0, incomplete: 0, capacity: 0 };
  const processed = new Set<string>();
  const originals = new Map<string, string>();
  for (const seed of seeds) {
    if (processed.has(seed)) continue;
    processed.add(seed);
    const group = projected.group(seed);
    if (group.state !== "ready") {
      skipped[group.state]++;
      continue;
    }
    // The evidence module returns the entire connected component, including out-of-window rows.
    if (group.members.some((m) => originals.has(m.row.revision))) continue;
    for (const m of group.members) processed.add(m.row.revision);
    if (!hasSlots(packet.entries.length, group.members.length)) {
      skipped.capacity++;
      continue;
    }
    const entries = group.members.map((m, i) => minimum(m, contextRef(unit, packet.entries.length + i + 1)));
    const unresolved = [...packet.unresolved, ...group.conflicts];
    const next: Packet = {
      ...packet,
      entries: [...packet.entries, ...entries],
      unresolved,
      ...(unresolved.length ? { caution: "Unresolved claim pairs. Verify before acting. Neither side is settled." } : {}),
    };
    if (size(next, delivery) > budget) {
      skipped.capacity++;
      continue;
    }
    packet = next;
    for (const m of group.members) originals.set(m.row.revision, m.row.body);
    if (!hasSlots(packet.entries.length, 1)) break;
  }
  // Expand only to entire, already checked revisions. Never spend another group's minimum.
  for (const [i, entry] of packet.entries.entries()) {
    if (!entry.truncated) continue;
    const { start: _start, end: _end, ...fields } = entry;
    packet.entries[i] = { ...fields, quote: originals.get(entry.revision)!, truncated: false };
    if (size(packet, delivery) > budget) packet.entries[i] = entry;
  }
  const text = contextText(packet, delivery);
  const bytes = Buffer.byteLength(text);
  if (bytes > budget) throw new Error("Invalid packet size");
  // A change to visible provenance can leave all displayed bytes identical.
  const proof = digest(
    JSON.stringify([projected.proof, packet.schema, unit, enrollment, taskRevision, query, selector, delivery, budget, nominations ?? null, text]),
  );
  return { packet, text, bytes, proof, skipped, seedCount: seeds.length };
}
