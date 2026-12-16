// Offline synthetic comparison only. No change to query terms, rankers or P0 packing.
import { contextSelector } from "../../src/knowledge/context-selectors.ts";
import { CONTEXT_LIMITS, contextTerms } from "../../src/knowledge/task-reads.ts";
import { prepareEvidence, type EvidenceManifest, type EvidenceRevision, type EvidenceTask } from "../shared-memory-p0/evidence.ts";
import { assemble, type PacketRequest } from "../shared-memory-p0/packet.ts";

// Rows must already be current and visible, newest first. Sample by position alone.
export function stratified<T>(rows: readonly T[]) {
  const limit = CONTEXT_LIMITS.scan;
  if (rows.length <= limit) return rows.slice();
  const recent = Math.floor(limit / 2);
  const count = limit - recent;
  const older = rows.length - recent;
  const sample = rows.slice(0, recent);
  let start = recent;
  for (let i = 1; i <= count; i++) {
    const end = recent + Math.floor((i * older) / count);
    sample.push(rows[Math.floor((start + end) / 2)]);
    start = end;
  }
  return sample;
}

export function compareWindows(manifest: EvidenceManifest, task: EvidenceTask, request: Omit<PacketRequest, "nominations">) {
  const ranker = contextSelector(request.selector);
  const terms = contextTerms(request.query);
  if (!ranker || request.query.length > CONTEXT_LIMITS.query || !terms.length) throw new Error("Invalid synthetic request");
  const { visible } = prepareEvidence(manifest, task);
  const render = (sample: EvidenceRevision[]) => {
    const nominations = ranker.rank(sample, terms).map((hit) => hit.revision.revision);
    // Keep the entire manifest for applicability, provenance and conflict checks.
    return { scanned: sample.length, nominations, ...assemble(manifest, task, { ...request, nominations }) };
  };
  return { newest: render(visible.slice(0, CONTEXT_LIMITS.scan)), stratified: render(stratified(visible)) };
}
