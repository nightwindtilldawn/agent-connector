// R1, the memory-delivery experiment: the frozen protocol's fixed values, as data (docs/delivery-experiment-protocol-v3.md).
//
// Everything here is copied from the frozen text and is not configurable at run time: no environment variable, flag
// or file can change a limit, a threshold or the assignment. A change needs a new protocol version (its "Freezing"
// rule), and with it a new version of this module.

export const PROTOCOL = Object.freeze({
  id: "R1",
  version: 3,
  doc: "docs/delivery-experiment-protocol-v3.md",
  /** The commit whose text the independent review approved, and the commit that recorded the freeze. */
  reviewedAt: "56f1416",
  frozenAt: "4617db5",
  /** SHA-256 of the frozen text with line endings normalized to LF. */
  sha256: "9d8ccad0e0e9b6695f1746f4322b1293ad9e5003266525e0f4cdca721f181915",
  statusLine: "**Status: version 3, frozen.**",
});

/** The approved case file: referenced, never opened by this module. Checked again immediately before execution. */
export const CASE_FILE = Object.freeze({
  path: "reports/R1-delivery-2026-12-11/sealed/case-proposals.md",
  bytes: 13_265,
  sha256: "dbb738874f53b0424bdca41f94c83c3a791acf98652cc5b98d7a88aaf5decd50",
});

export const HARNESSES = ["claude", "codex"] as const;
export type Harness = (typeof HARNESSES)[number];
export const ARMS = ["B", "D"] as const;
export type Arm = (typeof ARMS)[number];
export const ROLES = ["preparer", "receiver"] as const;
export type Role = (typeof ROLES)[number];

/**
 * The citation syntax, frozen before execution and shared word for word by both arms' receiver prompts, on both
 * harnesses. The masker (evaluation/mask.ts) recognizes exactly this grammar, the same for every case: a source is a
 * case file's path, or a source identifier as the tools give it.
 */
export const CITATION_GRAMMAR = "r1-citations/7";
export const RECEIVER_CITATION_INSTRUCTION =
  "Cite the source of every statement in square brackets, as [source@revision]. A source is a case file's path exactly as the case tools list it, such as docs/decisions.md or README, or a source identifier exactly as a tool gives it. If you don't know the revision, write [source@?]. You may add a short quote inside the brackets, after the source, in double quotes.";

/** Section "Arms" and "Scoring". */
export const LIMITS = Object.freeze({
  /** Context in front of the receiver, in UTF-8 bytes, in both arms. */
  contextBytes: 4_096,
  /** The preparer's handoff, by arm. In D the packet's budget is contextBytes minus the handoff's exact size. */
  handoffBytes: Object.freeze({ B: 4_096, D: 2_048 } as Record<Arm, number>),
  preparationMs: 10 * 60_000,
  receiverMs: 20 * 60_000,
  cases: 6,
  itemsPerCase: 3,
  /** A case passes on 3 of 3 items, with no traceability failure. */
  passPoints: 3,
});

/**
 * Section "Targets" and "Outcomes, declared before execution". Exact: a near miss is never rounded, so the T3
 * thresholds are fractions and are compared without floating point.
 */
export const THRESHOLDS = Object.freeze({
  /** T3: the median paired reduction must be at least 25.0%. */
  t3Reduction: Object.freeze({ num: 1, den: 4 }),
  /** Fail when the median paired reduction is below 10.0%, with at least minValidPairs. */
  t3FailBelow: Object.freeze({ num: 1, den: 10 }),
  minValidPairs: 4,
  /** An infrastructure fault reruns the pair whole, once. */
  rerunsAfterFault: 1,
});

export interface AssignmentRow {
  case: number;
  receiver: Harness;
  preparer: Harness;
  firstArm: Arm;
}

/** Section "Assignment, fixed before the first preparation". */
export const ASSIGNMENT: readonly AssignmentRow[] = Object.freeze(
  (
    [
      [1, "claude", "codex", "B"],
      [2, "codex", "claude", "D"],
      [3, "claude", "codex", "D"],
      [4, "codex", "claude", "B"],
      [5, "claude", "codex", "B"],
      [6, "codex", "claude", "D"],
    ] as const
  ).map(([c, receiver, preparer, firstArm]) => Object.freeze({ case: c, receiver, preparer, firstArm })),
);

/**
 * A submitted handoff, measured. One over its arm's limit is refused and never truncated; the preparer is told its
 * size and may submit again within its time. In D the packet gets what the handoff leaves of the 4 KiB.
 */
export function measureHandoff(arm: Arm, text: string): { accepted: true; bytes: number; packetBudget: number } | { accepted: false; bytes: number; limit: number } {
  const bytes = Buffer.byteLength(text, "utf8");
  const limit = LIMITS.handoffBytes[arm];
  if (bytes > limit) return { accepted: false, bytes, limit };
  return { accepted: true, bytes, packetBudget: arm === "D" ? LIMITS.contextBytes - bytes : 0 };
}

/** The order a case's arms run in. */
export function armOrder(row: AssignmentRow): [Arm, Arm] {
  return row.firstArm === "B" ? ["B", "D"] : ["D", "B"];
}

/** Rows of a markdown table, as cell text, after its header and separator. */
function tableRows(markdown: string, header: string): string[][] {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex((l) => l.trim() === header);
  if (start < 0) return [];
  const rows: string[][] = [];
  for (const line of lines.slice(start + 2)) {
    if (!line.trim().startsWith("|")) break;
    rows.push(
      line
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.trim()),
    );
  }
  return rows;
}

/**
 * Whether this module's assignment matches the frozen text's table, row for row. Returns the differences; empty
 * means they match. Run before the first preparation, against the frozen doc.
 */
export function assignmentDifferences(frozenText: string): string[] {
  const rows = tableRows(frozenText, "| Case | Receiver | Preparer | First arm |");
  const diffs: string[] = [];
  if (rows.length !== ASSIGNMENT.length) diffs.push(`The frozen table has ${rows.length} rows; this module has ${ASSIGNMENT.length}.`);
  rows.forEach((cells, i) => {
    const a = ASSIGNMENT[i];
    const want = a && [String(a.case), cap(a.receiver), cap(a.preparer), a.firstArm];
    if (!want || cells.join("|") !== want.join("|")) diffs.push(`Row ${i + 1}: frozen "${cells.join(" | ")}", module "${want?.join(" | ")}".`);
  });
  for (const a of ASSIGNMENT) if (a.preparer === a.receiver) diffs.push(`Case ${a.case}: the preparer must be the other harness.`);
  return diffs;
}

const cap = (h: string) => h[0].toUpperCase() + h.slice(1);

/** The frozen text's T5 table: its surfaces in order, and its column headers. */
export function frozenT5Table(frozenText: string): { columns: string[]; surfaces: string[]; cells: string[][] } {
  const header = "| Surface | Scope | Deletion | Authority |";
  const rows = tableRows(frozenText, header);
  return { columns: ["Scope", "Deletion", "Authority"], surfaces: rows.map((r) => r[0]), cells: rows.map((r) => r.slice(1)) };
}

/** The frozen text, normalized as its digest was taken. */
export function normalizedText(text: string): string {
  return text.replace(/\r\n/g, "\n");
}
