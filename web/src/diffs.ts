// What an edit changed, from its own input only: Codex's patches (their +/-
// lines), and Claude Code's Edit / MultiEdit (a line diff of the old and new
// text). Counts are given only when they're exact: never for a clipped input
// (the engine cut it at 1,500 characters), an edit that replaces every
// occurrence, or a whole-file write whose previous content isn't known.

export interface DiffLine {
  kind: "add" | "del" | "ctx" | "head";
  text: string;
}
export interface EditDiff {
  /** The changed lines to show, when they can be shown. */
  lines?: DiffLine[];
  /** Exact counts, or undefined when they can't be known. */
  added?: number;
  removed?: number;
}

const CLIPPED = /\n… \(\d+ more characters\)\s*$/;
const parse = (input?: string): any => {
  try {
    return input ? JSON.parse(input) : undefined;
  } catch {
    return undefined;
  }
};

/** Lines of `b` against `a`, by longest common subsequence (inputs are short: under 1,500 characters). */
function lineDiff(a: string, b: string): DiffLine[] {
  const x = a.split("\n");
  const y = b.split("\n");
  const n = x.length;
  const m = y.length;
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array<number>(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) lcs[i][j] = x[i] === y[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (x[i] === y[j]) {
      out.push({ kind: "ctx", text: x[i] });
      i++;
      j++;
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) out.push({ kind: "del", text: x[i++] });
    else out.push({ kind: "add", text: y[j++] });
  }
  while (i < n) out.push({ kind: "del", text: x[i++] });
  while (j < m) out.push({ kind: "add", text: y[j++] });
  return out;
}

const count = (lines: DiffLine[]) => ({ added: lines.filter((l) => l.kind === "add").length, removed: lines.filter((l) => l.kind === "del").length });

/** A patch's text: Codex's apply_patch input, or the patch string inside one of its scripts. */
function patchText(input: string): string | undefined {
  if (input.includes("*** Begin Patch") && !input.includes("tools.apply_patch")) return input;
  const literal = /\bpatch\s*=\s*("(?:[^"\\]|\\.)*")/.exec(input) ?? /apply_patch\(\s*("(?:[^"\\]|\\.)*")/.exec(input);
  if (literal) {
    try {
      return JSON.parse(literal[1]);
    } catch {} // not a JSON string: try the next form
  }
  const value = parse(input);
  return typeof value?.patch === "string" ? value.patch : typeof value?.input === "string" && value.input.includes("*** Begin Patch") ? value.input : undefined;
}

function patchDiff(patch: string, exact: boolean): EditDiff {
  const lines: DiffLine[] = patch
    .split("\n")
    .map((l) =>
      l.startsWith("***") || l.startsWith("@@") || l.startsWith("+++") || l.startsWith("---")
        ? { kind: "head", text: l }
        : l.startsWith("+")
          ? { kind: "add", text: l.slice(1) }
          : l.startsWith("-")
            ? { kind: "del", text: l.slice(1) }
            : { kind: "ctx", text: l.startsWith(" ") ? l.slice(1) : l },
    );
  return exact ? { lines, ...count(lines) } : { lines };
}

/** What one edit step changed, as far as its input tells. */
export function editDiff(tool: string, input?: string): EditDiff {
  if (!input) return {};
  const clipped = CLIPPED.test(input);
  const t = tool.toLowerCase();
  const patch = t === "apply_patch" || t === "exec" ? patchText(input) : undefined;
  if (patch) return patchDiff(patch, !clipped);
  if (clipped) return {};
  const value = parse(input);
  if (!value) return {};
  if (t === "edit" && typeof value.old_string === "string" && typeof value.new_string === "string") {
    const lines = lineDiff(value.old_string, value.new_string);
    return value.replace_all ? { lines } : { lines, ...count(lines) };
  }
  if (t === "multiedit" && Array.isArray(value.edits)) {
    const lines: DiffLine[] = [];
    let exact = true;
    for (const e of value.edits) {
      if (typeof e?.old_string !== "string" || typeof e?.new_string !== "string") return {};
      if (e.replace_all) exact = false;
      if (lines.length) lines.push({ kind: "head", text: "⋯" });
      lines.push(...lineDiff(e.old_string, e.new_string));
    }
    return exact ? { lines, ...count(lines) } : { lines };
  }
  return {};
}

/** "+12 −4", or "" when either count is unknown. */
export const countText = (d: { added?: number; removed?: number }) => (d.added === undefined || d.removed === undefined ? "" : `+${d.added} −${d.removed}`);
