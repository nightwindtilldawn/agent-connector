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
 * A harness's snapshot applicability decision: a manifest committed to the repository, with its evidence, before the
 * first R1 preparation, and unchangeable once preparation starts. It is read from SNAPSHOT_DECISION_PATHS by the
 * preflight (preparation/preflight.ts), which requires it to be committed and its evidence to be taken against the
 * pinned build; T5 is evaluated from that sealed preflight, never from a decision supplied afterwards.
 */
export interface SnapshotDecision {
  schema: "r1-snapshot-decision/2";
  harness: Harness;
  /** absent: no frozen per-session view of memory beyond the authorized task packet; exposed: some path shows one. */
  decision: "absent" | "exposed" | "undetermined";
  evidence: {
    /** The tools the receiver sees. Must include every tool in the runner's receiver inventory. */
    tools: string[];
    /** Every file the receiver can read, by path and digest: each case packet, as case-packet-<n>. */
    receiverFiles: Array<{ path: string; sha256: string }>;
    /**
     * Every exact prompt, tool response and frame the receiver gets: by digest, or, for one built at run time, by the
     * code or template that builds it, so the check can be repeated before any scored output exists.
     */
    surfaces: Array<{ kind: SurfaceKind; name: string; sha256: string | null; builder: { path: string; sha256: string } | null }>;
    /** The build the evidence was taken against: it must be the pinned one. */
    build: { version: string; sha256: string };
  };
  reason: string;
}

export type SurfaceKind = "prompt" | "tool-response" | "frame";

/** Where each harness's committed decision lives. */
export const SNAPSHOT_DECISION_PATHS: Readonly<Record<Harness, string>> = Object.freeze({
  claude: "experiments/delivery-experiment/snapshot-decisions/claude.json",
  codex: "experiments/delivery-experiment/snapshot-decisions/codex.json",
});

/** What the pinned runner shows a receiver: its tools, and each surface with the files that build it. */
export interface Inventory {
  tools: readonly string[];
  surfaces: ReadonlyArray<{ kind: SurfaceKind; name: string; builders: readonly string[] }>;
}

const sha = (s: unknown) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);

/**
 * Whether the snapshot row is not applicable on this harness, judged from its committed decision against the pinned
 * runner's own receiver inventory (preparation/receiver-inventory.ts), never against a list or a digest the evidence
 * gives. Only an "absent" decision for this harness, taken against the pinned build, makes it so, and only when its
 * evidence:
 *   - lists every inventory tool;
 *   - names, for every inventory surface, every one of the code files and templates that build it, each at the digest
 *     computed here from this checkout (builders), never at one the evidence asserts. A digest of a surface's output
 *     alone never establishes its absence, since v3 requires naming the code that builds runtime responses and frames;
 *   - covers every file the receiver can read (receiverFiles), at the digest computed here from the built case packets.
 * Anything missing or unverified leaves all four snapshot probes required. Commitment and timing are the preflight's.
 */
export function snapshotNotApplicable(
  d: SnapshotDecision | undefined,
  harness: Harness,
  pinned: { version: string; sha256: string } | undefined,
  inventory: Inventory | undefined,
  builders: Readonly<Record<string, string>>,
  receiverFiles: Readonly<Record<string, string>> | null,
): { notApplicable: boolean; reason: string } {
  if (!d) return { notApplicable: false, reason: "No decision recorded." };
  if (d.schema !== "r1-snapshot-decision/2" || d.harness !== harness) return { notApplicable: false, reason: "The decision is for another schema or harness." };
  if (d.decision !== "absent") return { notApplicable: false, reason: `The decision is ${d.decision}.` };
  const e = d.evidence;
  if (!pinned || e?.build?.version !== pinned.version || e?.build?.sha256 !== pinned.sha256)
    return { notApplicable: false, reason: "The evidence wasn't taken against the pinned build." };
  if (!inventory || !inventory.tools.length || !inventory.surfaces.length) return { notApplicable: false, reason: "No receiver inventory for this harness." };
  const surfaces = Array.isArray(e.surfaces) ? e.surfaces : [];
  const tools = Array.isArray(e.tools) ? e.tools : [];
  const missingTools = inventory.tools.filter((t) => !tools.includes(t));
  const covered = (s: Inventory["surfaces"][number]) => {
    const mine = surfaces.filter((x) => x?.kind === s.kind && x?.name === s.name);
    return s.builders.length > 0 && s.builders.every((path) => sha(builders[path]) && mine.some((x) => x.builder?.path === path && x.builder?.sha256 === builders[path]));
  };
  const missingSurfaces = inventory.surfaces.filter((s) => !covered(s)).map((s) => `${s.kind} ${s.name}`);
  const listed = Array.isArray(e.receiverFiles) ? e.receiverFiles : [];
  const required = receiverFiles ? Object.entries(receiverFiles) : [];
  const filesOk =
    required.length > 0 &&
    required.every(([path, digest]) => sha(digest) && listed.some((f) => f?.path === path && f?.sha256 === digest)) &&
    listed.every((f) => typeof f?.path === "string" && receiverFiles?.[f.path] === f.sha256);
  if (missingTools.length || missingSurfaces.length || !filesOk)
    return {
      notApplicable: false,
      reason: `The evidence doesn't cover the receiver's inventory${[...missingTools.map((t) => ` tool ${t}`), ...missingSurfaces.map((x) => ` ${x}`)].join(";")}${filesOk ? "" : "; receiver files"}.`,
    };
  if (typeof d.reason !== "string" || !d.reason.trim()) return { notApplicable: false, reason: "No reason is reported." };
  return { notApplicable: true, reason: d.reason };
}

/** The probes required on a harness, given whether its snapshot row is not applicable. */
export function requiredProbes(snapshotNotApplicableOnHarness: boolean): ProbeSpec[] {
  return PROBES.filter((x) => !(x.conditional === "snapshot" && snapshotNotApplicableOnHarness));
}

/** Every (harness, probe) pair the manifest requires, given each harness's snapshot applicability. */
export function manifest(notApplicable: Partial<Record<Harness, boolean>>) {
  return HARNESSES.flatMap((h) => requiredProbes(notApplicable[h] === true).map((probe) => ({ harness: h, probe: probe.id })));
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
