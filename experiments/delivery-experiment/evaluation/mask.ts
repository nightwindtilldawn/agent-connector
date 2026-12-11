// R1's masking (docs/delivery-experiment-protocol-v3.md, "Scoring", "Masking"): mechanical, frozen before execution.
//
// Citations are rewritten into one common form, and nothing is inferred or completed:
//   - a citation already naming a source and a revision becomes [source@revision];
//   - a packet entry reference becomes the source and revision that the delivery record holds for that entry;
//   - any other citation keeps its source as written, and becomes [source@?].
// Nothing else in an answer changes: no word or sentence is replaced or removed. The input and output are both kept.
// Then answers are shuffled across arms and cases, by a seed that is recorded.
import { createHash } from "node:crypto";
import type { ReleasedEntry } from "../../../src/knowledge/task-reads.ts";

/**
 * The citation grammar, version 1. It must be fixed together with the receivers' prompt, which tells receivers to cite
 * as [source@revision], before execution.
 *   - a packet entry reference, as the engine recognizes it (src/knowledge/task-reads.ts CITATION), with an optional quote;
 *   - a bracketed source and revision, [source@revision];
 *   - any other bracketed source: [source], [source@] or [source@?], where source is one token with no whitespace that
 *     names a path or record (it contains "/", "." or ":"), and the bracket isn't a Markdown link.
 */
export const CITATION_GRAMMAR = "r1-citations/1";
const PACKET_REF = /^ctx-[a-z2-7]{26}\.[1-9][0-9]?$/;
// One bracketed span, no nesting or line break, not followed by "(" (a Markdown link).
const BRACKET = /\[([^[\]\n]{1,300})\](?!\()/g;

export interface MaskRewrite {
  /** Code-unit offset in the input. */
  at: number;
  from: string;
  to: string;
  kind: "named" | "packet" | "other";
}

export interface MaskedAnswer {
  schema: "r1-masked-answer/1";
  grammar: typeof CITATION_GRAMMAR;
  input: string;
  output: string;
  rewrites: MaskRewrite[];
}

/** The entries a D receiver's delivery record holds: its handed slot's released entries. B and undelivered D have none. */
export type DeliveredEntries = readonly ReleasedEntry[];

function classify(inner: string, entries: DeliveredEntries): { to: string; kind: MaskRewrite["kind"] } | null {
  const body = inner.trim();
  // A packet reference, with or without a quote.
  const ref = /^(ctx-[a-z2-7]{26}\.[1-9][0-9]?)(?:\s+"[^"]*")?$/.exec(body);
  if (ref && PACKET_REF.test(ref[1])) {
    const entry = entries.find((e) => e.ref === ref[1]);
    return entry ? { to: `[${entry.source}@${entry.revision}]`, kind: "packet" } : { to: `[${ref[1]}@?]`, kind: "other" };
  }
  const at = body.lastIndexOf("@");
  const source = at >= 0 ? body.slice(0, at) : body;
  const revision = at >= 0 ? body.slice(at + 1) : "";
  if (!source || /\s/.test(source)) return null;
  if (revision && revision !== "?" && !/\s/.test(revision)) return { to: `[${source}@${revision}]`, kind: "named" };
  if (at < 0 && !/[/.:]/.test(source)) return null;
  if (revision && revision !== "?") return null;
  return { to: `[${source}@?]`, kind: "other" };
}

/** Masks one answer. Only citations change; every other character is kept, in order. */
export function maskAnswer(input: string, entries: DeliveredEntries): MaskedAnswer {
  const rewrites: MaskRewrite[] = [];
  const output = input.replace(BRACKET, (whole, inner: string, offset: number) => {
    const c = classify(inner, entries);
    if (!c) return whole;
    rewrites.push({ at: offset, from: whole, to: c.to, kind: c.kind });
    return c.to;
  });
  return { schema: "r1-masked-answer/1", grammar: CITATION_GRAMMAR, input, output, rewrites };
}

/** A deterministic stream of integers in [0, n) from a recorded seed: SHA-256 in counter mode, rejection-sampled. */
function seeded(seed: string) {
  if (!/^[0-9a-f]{64}$/.test(seed)) throw Error("The shuffle seed must be 32 bytes of hex.");
  let counter = 0;
  return (n: number) => {
    const limit = 2 ** 32 - (2 ** 32 % n);
    for (;;) {
      const x = createHash("sha256").update(`${seed}:${counter++}`).digest().readUInt32BE(0);
      if (x < limit) return x % n;
    }
  };
}

/** Fisher–Yates with the seeded stream: the same seed always gives the same order. */
export function shuffle<T>(items: readonly T[], seed: string): T[] {
  const out = [...items];
  const next = seeded(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = next(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

export interface AnswerForScoring {
  case: number;
  arm: "B" | "D";
  /** The valid attempt the answer comes from. */
  attempt: number;
  text: string;
  entries: DeliveredEntries;
}

/**
 * The readers' file and the coordinator's mapping. Readers get masked text under opaque ids, in shuffled order, and
 * nothing else; the mapping and every mask's input stay with the coordinator until both readings are complete.
 */
export function scorerFile(answers: readonly AnswerForScoring[], seed: string) {
  const masked = answers.map((a, i) => ({
    id: createHash("sha256").update(`${seed}:id:${i}`).digest("hex").slice(0, 12),
    answer: a,
    mask: maskAnswer(a.text, a.entries),
  }));
  if (new Set(masked.map((m) => m.id)).size !== masked.length) throw Error("Masked ids collided; choose another seed.");
  const order = shuffle(masked, seed);
  return {
    schema: "r1-scorer-file/1" as const,
    seed,
    readers: order.map((m) => ({ id: m.id, text: m.mask.output })),
    coordinator: order.map((m) => ({ id: m.id, case: m.answer.case, arm: m.answer.arm, attempt: m.answer.attempt, mask: m.mask })),
  };
}
