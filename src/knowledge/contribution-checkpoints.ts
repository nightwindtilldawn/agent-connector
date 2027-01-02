// Fixed advice for the session already doing the work. A task response carries no
// memory data, makes no memory call and never supplies text to the shared store.
export const CHECKPOINTS = ["task", "discovery", "incident"] as const;
export type Checkpoint = (typeof CHECKPOINTS)[number];

const object = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x);

function milestone(name: string, args: Record<string, unknown>, result: Record<string, unknown>): Checkpoint | null {
  if (
    name === "publish_plan" &&
    result.published === true &&
    Array.isArray(args.plan) &&
    args.plan.length > 0 &&
    args.plan.every((s) => object(s) && s.status === "completed")
  )
    return "task";
  if (result.ok !== true) return null;
  if (name === "review_task" && result.counts === true && (result.verdict === "approved" || result.verdict === "changes-requested")) return "discovery";
  if (name === "report_progress" && result.proposal && object(args.proposal) && object(args.proposal.report)) {
    const checks = args.proposal.report.verification;
    if (Array.isArray(checks) && checks.length && checks.every((v) => object(v) && v.result === "passed")) return "task";
  }
  return null;
}

// A fresh relay may get another reminder. Durable write limits are independent of this courtesy throttle.
const reminded = new WeakMap<object, number>();
export function checkpointResult(grant: object, name: string, args: Record<string, unknown>, result: unknown, offered: () => boolean, now = Date.now()) {
  if (!object(result) || (reminded.get(grant) ?? 0) > now) return result;
  const kind = milestone(name, args, result);
  if (!kind || !offered()) return result;
  reminded.set(grant, now + 60 * 60_000);
  return {
    ...result,
    memoryCheckpoint: `Follow the owner's rules. Only for a new, reusable project fact you verified yourself, check project_memory_status. If read and contribute are both true, call project_memory_contribute once with checkpoint="${kind}" (incident for a verified fix), body and grounds ("named check: observed result"). Never copy a plan, review, private detail or conversation. Skip routine status and repeats. Never request access or retry a skip.`,
  };
}

// Compare only the current shared projection. Preserve numbers and operators:
// ">= 3" and "< 3" can be very different findings.
function normalized(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/\s+/gu, " ")
    .replace(/[.!。]+$/u, "");
}

export function usefulFinding(body: string, grounds: string) {
  if (body.length < 32 || body.length > 480 || grounds.length < 20 || grounds.length > 300) return false;
  if (/[\r\n]|\x60{3}|https?:\/\/|\b\S+@\S+\.\S+/iu.test(body + " " + grounds)) return false;
  const finding = normalized(body);
  const evidence = normalized(grounds);
  const split = evidence.indexOf(":");
  const check = evidence.slice(0, split).trim();
  const observed = evidence.slice(split + 1).trim();
  if (split < 0 || check.length < 4 || observed.length < 8 || !/\p{L}/u.test(check) || !/\p{L}/u.test(observed)) return false;
  if (/^(?:all )?(?:\p{Nd}+ )?(?:tests?|checks?|ci|build) (?:passed|succeeded|green)(?: successfully)?$/u.test(observed)) return false;
  if (
    finding === observed ||
    finding === evidence ||
    /^(?:all (?:tests|checks) passed\b|(?:task|work|plan|review) (?:complete|done)\b|status:|progress:|i (?:think|suspect|finished|completed|implemented|updated)\b)/u.test(
      finding,
    )
  )
    return false;
  return new Set(finding.match(/[\p{L}\p{N}]+/gu)).size >= 5 || new Set(finding.match(/\p{Script=Han}/gu)).size >= 10;
}

// One changed comparison, quantity or negation can reverse a result even with near-identical wording.
// Mathematical symbols include +, −, ≤ and ≥. ASCII minus is a dash, not a mathematical symbol.
const qualifiers = (text: string) => text.match(/\p{N}+(?:[.,]\p{N}+)*|[\p{Sm}\p{Pd}!]+|\b(?:never|no|not|without|only)\b|n't\b/gu)?.join(" ");
export function repeatedFinding(body: string, previous: readonly string[]) {
  const value = normalized(body);
  const conditions = qualifiers(value);
  const tokens = new Set(value.split(" "));
  return previous.some((text) => {
    const other = normalized(text);
    if (other === value) return true;
    if (tokens.size < 8 || qualifiers(other) !== conditions) return false;
    const seen = new Set(other.split(" "));
    const common = [...tokens].filter((t) => seen.has(t)).length;
    return common / (tokens.size + seen.size - common) >= 0.85;
  });
}
