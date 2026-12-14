import type { GroupDraft } from "../../src/api-types.ts";
const counted = (n: number, what: string) => n + " " + what + (n === 1 ? "" : "s");
/** Compute only over this preview. Unreviewed rows never count as accepted. */
export function previewSummary(
  rows: readonly Pick<GroupDraft["rows"][number], "session" | "reason" | "target">[],
  reviewed: string[],
  choices: Record<string, string>,
) {
  const rate = (n: number, d: number, label: string) => (d >= 30 ? " · " + ((100 * n) / d).toFixed(1) + "% " + label : "");
  const proposed = rows.filter((r) => r.target);
  const ambiguous = rows.filter((r) => r.reason === "ambiguous").length;
  const seen = new Set(reviewed);
  const judged = proposed.filter((r) => seen.has(r.session));
  const redirected = judged.filter((r) => choices[r.session] && choices[r.session] !== r.target).length;
  const kept = judged.filter((r) => !choices[r.session]).length;
  return (
    proposed.length +
    " of " +
    rows.length +
    " shown have suggestions" +
    rate(proposed.length, rows.length, "coverage") +
    " · " +
    ambiguous +
    " ambiguous · " +
    (rows.length - proposed.length - ambiguous) +
    " insufficient. " +
    counted(judged.length, "proposal") +
    " reviewed · " +
    redirected +
    " redirected · " +
    kept +
    " kept automatic" +
    rate(redirected, judged.length, "redirected") +
    " · " +
    (proposed.length - judged.length) +
    " unreviewed"
  );
}
