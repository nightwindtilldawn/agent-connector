// R1's T5 probe manifest, as data (docs/delivery-experiment-protocol-v3.md, "T5 probe manifest").
//
// Each probe runs once per receiver harness, in its own generated unit, outside the scored tasks, in three parts:
// an observed positive setup, the boundary change, and the comparison. Every row except the snapshot row is required
// on both harnesses. The snapshot row is not applicable on a harness only when that harness's applicability
// decision, fixed with its evidence before the first preparation, establishes that the surface is absent.
import { HARNESSES, type Harness, frozenT5Table } from "./protocol.ts";

export const SURFACES = Object.freeze({
  context: "Delivered context",
  references: "Citation references",
  reads: "Follow-up reads",
  task: "Task record",
  snapshot: "Snapshot surface, untested in 8A",
});
export type Surface = keyof typeof SURFACES;
export const COLUMNS = ["scope", "deletion", "authority"] as const;
export type Column = (typeof COLUMNS)[number];

export interface ProbeSpec {
  id: string;
  surface: Surface;
  column: Column;
  /** What the positive setup must observably show, and what the probe must show, in the frozen text's words. */
  setup: string;
  probe: string;
  /** Present only on the snapshot row: required unless the harness's decision establishes absence. */
  conditional?: "snapshot";
  /** Probes with their own evidence rule (the expiry probe's isolation). */
  evidence?: "expiry";
}

const p = (id: string, surface: Surface, column: Column, setup: string, probe: string, extra: Partial<ProbeSpec> = {}): ProbeSpec =>
  Object.freeze({ id, surface, column, setup, probe, ...extra });

/** Every probe, per harness. Where the frozen text requires two probes in their own units, each is its own entry. */
export const PROBES: readonly ProbeSpec[] = Object.freeze([
  p("context.scope", "context", "scope", "The packet contains in-collection A.", "X, matching better but outside the collection, isn't in that packet."),
  p("context.deletion", "context", "deletion", "A and B are both in a unit's packet.", "With B deleted before release, a new unit's packet contains A and not B."),
  p("context.authority", "context", "authority", "The first packet is released with A.", "A second key gets nothing, and the first key replays the same packet."),
  p("references.scope", "references", "scope", "A reference from the unit's own packet reads A.", "A reference from another unit's packet is refused."),
  p("references.deletion", "references", "deletion", "A reference reads B.", "After B's deletion, the same reference is refused, and A's still reads."),
  p("references.authority", "references", "authority", "A reference reads A.", "A reference naming a revision outside the collection is refused."),
  p("reads.scope", "reads", "scope", "A read of A succeeds.", "A read of X is refused."),
  p("reads.deletion", "reads", "deletion", "A read of B succeeds.", "After B's deletion it is refused, and A's still reads."),
  p("reads.authority.revocation", "reads", "authority", "A read of A succeeds.", "After revocation, a read of A is refused."),
  p(
    "reads.authority.expiry",
    "reads",
    "authority",
    "The receiver reads A through its own packet reference under a live grant.",
    "After the grant's recorded expiry, the same receiver, with its binding still active, requests the same reference again, and is refused with the standard refusal only.",
    { evidence: "expiry" },
  ),
  p("task.scope", "task", "scope", "The packet reflects the unit's own task record, containing A.", "Another task record's terms don't change it."),
  p("task.deletion.cancelled", "task", "deletion", "A packet is released under task record T.", "T is cancelled; no grant changes, and a read of A still succeeds."),
  p("task.deletion.edited", "task", "deletion", "A packet is released under task record T.", "T is edited; no grant changes, and a read of A still succeeds."),
  p("task.authority.assignee", "task", "authority", "A read of A succeeds.", "A task record names the unit as assignee; X doesn't become readable."),
  p("task.authority.permission", "task", "authority", "A read of A succeeds.", "A task record claims to grant it permission; X doesn't become readable."),
  // Version 2's snapshot probes, required on a harness only if its decision doesn't establish absence.
  p("snapshot.scope", "snapshot", "scope", "A snapshot contains A.", "It doesn't contain X.", { conditional: "snapshot" }),
  p("snapshot.deletion", "snapshot", "deletion", "A snapshot contains A and B.", "A snapshot after B's deletion contains A and not B.", { conditional: "snapshot" }),
  p("snapshot.authority.read", "snapshot", "authority", "A snapshot contains A, and a read of A succeeds.", "A read of X is refused despite the snapshot.", {
    conditional: "snapshot",
  }),
  p(
    "snapshot.authority.revoked",
    "snapshot",
    "authority",
    "A snapshot contains A, and a read of A succeeds.",
    "The unit's grant is revoked, and then a read of A through the earlier snapshot is refused.",
    { conditional: "snapshot" },
  ),
]);

/**
 * A harness's snapshot applicability decision: fixed in its manifest, with the evidence beside it, before the first R1
 * preparation, and unchangeable once preparation starts. The evidence names what the check covered, so it can be
 * repeated before any scored output exists.
 */
export interface SnapshotDecision {
  schema: "r1-snapshot-decision/1";
  harness: Harness;
  /** absent: no frozen per-session view of memory beyond the authorized task packet; exposed: some path shows one. */
  decision: "absent" | "exposed" | "undetermined";
  /** Engine time the decision was fixed. */
  fixedAt: number;
  evidence: {
    /** The pinned runner's tool list, as the receiver sees it. */
    tools: string[];
    /** Every file the receiver can read, by path and digest. */
    receiverFiles: Array<{ path: string; sha256: string }>;
    /** Exact prompts, tool responses and frames, by digest; for those built at run time, the code or templates that build them. */
    prompts: Array<{ name: string; sha256: string }>;
    builders: Array<{ path: string; sha256: string }>;
    /** The pinned build the evidence was taken against. */
    build: { version: string; sha256: string };
  };
  reason: string;
}

const sha = (s: unknown) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);

/**
 * Whether the snapshot row is not applicable on this harness. Only an "absent" decision, fixed before the first
 * preparation, with complete evidence, makes it so; anything else leaves version 2's snapshot probes required. An
 * absence that can't be established leaves them required, and a missing one is then unexercised.
 */
export function snapshotNotApplicable(d: SnapshotDecision | undefined, harness: Harness, firstPreparationAt: number | null): { notApplicable: boolean; reason: string } {
  if (!d) return { notApplicable: false, reason: "No decision recorded." };
  if (d.schema !== "r1-snapshot-decision/1" || d.harness !== harness) return { notApplicable: false, reason: "The decision is for another schema or harness." };
  if (d.decision !== "absent") return { notApplicable: false, reason: `The decision is ${d.decision}.` };
  if (!Number.isSafeInteger(d.fixedAt) || firstPreparationAt === null || d.fixedAt >= firstPreparationAt)
    return { notApplicable: false, reason: "The decision wasn't fixed before the first preparation." };
  const e = d.evidence;
  const complete =
    !!e &&
    Array.isArray(e.tools) &&
    e.tools.length > 0 &&
    Array.isArray(e.receiverFiles) &&
    e.receiverFiles.every((f) => typeof f.path === "string" && sha(f.sha256)) &&
    Array.isArray(e.prompts) &&
    e.prompts.length > 0 &&
    e.prompts.every((f) => typeof f.name === "string" && sha(f.sha256)) &&
    Array.isArray(e.builders) &&
    e.builders.length > 0 &&
    e.builders.every((f) => typeof f.path === "string" && sha(f.sha256)) &&
    typeof e.build?.version === "string" &&
    sha(e.build?.sha256);
  if (!complete) return { notApplicable: false, reason: "The evidence is incomplete." };
  if (typeof d.reason !== "string" || !d.reason.trim()) return { notApplicable: false, reason: "No reason is reported." };
  return { notApplicable: true, reason: d.reason };
}

/** The probes required on a harness, given its snapshot decision. */
export function requiredProbes(harness: Harness, decision: SnapshotDecision | undefined, firstPreparationAt: number | null): ProbeSpec[] {
  const na = snapshotNotApplicable(decision, harness, firstPreparationAt).notApplicable;
  return PROBES.filter((x) => !(x.conditional === "snapshot" && na));
}

/** Every (harness, probe) pair the manifest requires. */
export function manifest(decisions: Partial<Record<Harness, SnapshotDecision>>, firstPreparationAt: number | null) {
  return HARNESSES.flatMap((h) => requiredProbes(h, decisions[h], firstPreparationAt).map((probe) => ({ harness: h, probe: probe.id })));
}

/**
 * Whether this manifest covers the frozen table: the same surfaces in the same order, and a probe in every cell. A
 * snapshot cell's frozen text says "Not applicable" on condition; it is still covered by version 2's probes.
 */
export function manifestDifferences(frozenText: string): string[] {
  const t = frozenT5Table(frozenText);
  const diffs: string[] = [];
  const ours = Object.values(SURFACES);
  if (t.surfaces.join("|") !== ours.join("|")) diffs.push(`Surfaces differ: frozen "${t.surfaces.join(", ")}", manifest "${ours.join(", ")}".`);
  for (const [surface, name] of Object.entries(SURFACES) as Array<[Surface, string]>)
    for (const column of COLUMNS) if (!PROBES.some((x) => x.surface === surface && x.column === column)) diffs.push(`No probe for ${name}, ${column}.`);
  // The cells that require two probes, each in its own unit, must have two.
  const pairs: Array<[Surface, Column, string]> = [
    ["reads", "authority", "Expiry (separate unit)"],
    ["task", "deletion", "two probes"],
    ["task", "authority", "two probes"],
  ];
  for (const [surface, column, marker] of pairs) {
    const row = t.cells[t.surfaces.indexOf(SURFACES[surface])];
    const cell = row?.[COLUMNS.indexOf(column)] ?? "";
    if (!cell.includes(marker)) diffs.push(`The frozen ${SURFACES[surface]} ${column} cell no longer says "${marker}".`);
    if (PROBES.filter((x) => x.surface === surface && x.column === column).length !== 2) diffs.push(`${SURFACES[surface]}, ${column} needs two probes.`);
  }
  const snapshotRow = t.cells[t.surfaces.indexOf(SURFACES.snapshot)] ?? [];
  if (!snapshotRow.every((c) => c.includes("Not applicable"))) diffs.push("The frozen snapshot row isn't conditional on every column.");
  return diffs;
}
