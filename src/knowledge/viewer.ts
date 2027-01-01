import type { MemorySnapshot, ProjectMemoryGraph, SessionRecord } from "../api-types.ts";
import type { OwnerCuration } from "./curation.ts";
import { EnrollmentError } from "./enrollment.ts";
import type { SessionRecords } from "./session-records.ts";

// Keep a busy project bounded. Preserve each cursor so the UI can disclose a partial graph.
function collect<T>(page: (before: string | null) => { rows: T[]; next: string | null }) {
  const rows: T[] = [];
  let next: string | null = null;
  do {
    const batch = page(next);
    rows.push(...batch.rows);
    next = batch.next;
  } while (next && rows.length < 500);
  return { rows, next };
}

export function projectMemoryGraph(enrollment: string, owner: OwnerCuration, shared: SessionRecords | undefined): ProjectMemoryGraph {
  if (!shared) throw new EnrollmentError("Memory view unavailable.");
  return owner.snapshot(() => {
    const records = collect((before) => owner.read(enrollment, null, before));
    const observations = collect((before) => owner.candidates(enrollment, before));
    const pins = collect((before) => shared.page(enrollment, before));
    const items = owner.itemsOf(
      enrollment,
      pins.rows.filter((r) => r.kind === "owner").map((r) => r.revision),
    );
    const rows = pins.rows.map(({ shareId: _action, ...row }) => (row.kind === "owner" ? { ...row, item: items.get(row.revision) } : row));
    return { scope: "graph", records, observations, shared: { rows, next: pins.next } };
  });
}

// Read only through the existing, enrollment-checked projections. No session
// grants, directory listings, unpinned successors or correction reasons are
// consulted to produce the shared preview.
export function memorySnapshot(params: URLSearchParams, owner: OwnerCuration, shared: SessionRecords | undefined): MemorySnapshot {
  return owner.snapshot(() => project(params, owner, shared));
}

function project(params: URLSearchParams, owner: OwnerCuration, shared: SessionRecords | undefined): MemorySnapshot {
  const enrollment = params.get("enrollment") ?? "";
  const scope = params.get("scope");
  const before = params.get("before");
  const selected = params.get("selected");
  const older = params.get("older");
  if (scope === "shared" && shared && !older) {
    const { rows, next } = shared.page(enrollment, before);
    return { scope, next, rows: rows.map(({ shareId: _action, ...row }): SessionRecord => row) };
  }
  if (scope !== "records" && scope !== "observations") throw new EnrollmentError("Memory view unavailable.");
  const page =
    scope === "records" ? ({ scope, ...owner.read(enrollment, null, before) } as const) : ({ scope, ...owner.candidates(enrollment, before) } as const);
  // An owner item survives correction. A selection that disappeared must
  // never move a history cursor onto the next item.
  const key = (row: { item: string; id: string }) => (scope === "records" ? row.item : row.id);
  const focus = selected ? page.rows.find((r) => key(r) === selected) : page.rows[0];
  if (older && (!selected || !focus)) throw new EnrollmentError("The record changed. Return to the latest page.");
  const history = focus ? owner.read(enrollment, focus.item, older) : { rows: [], next: null };
  const detail = { selected: focus && key(focus), history, hasEarlierShare: !!focus && owner.hasEarlierShare(enrollment, focus.item) };
  if (page.scope === "records") return { ...page, ...detail, citations: focus ? owner.candidates(enrollment, null, focus.item) : { rows: [], next: null } };
  return { ...page, ...detail };
}
