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
import { CITATION_GRAMMAR } from "../protocol.ts";

export { CITATION_GRAMMAR };

/**
 * The citation grammar, version 6, frozen with the receivers' shared citation instruction (protocol.ts
 * RECEIVER_CITATION_INSTRUCTION), before execution. It is the same for every case and both arms. Only these are
 * citations; every other bracket is left exactly as written.
 *   - A packet entry reference exactly as the engine's own citation check recognizes it (src/knowledge/task-reads.ts
 *     CITATION): [ctx-<unit>.<n>], optionally followed inside the brackets by whitespace and a "quote", which may be
 *     long or span lines.
 *   - A source and revision, [source@revision] or [source@] or [source@?], each one token without whitespace,
 *     optionally with a "quote".
 *   - A source alone, [source], optionally with a "quote". It becomes [source@?]. A source alone is one of:
 *       - a canonical UUID, in either case: the engine's source and revision identities are UUIDs;
 *       - a path in the form the case archive permits (src/knowledge/case-packet.ts: segments of letters, digits, ".",
 *         "_" or "-", joined by "/", none of them ".."), when it is file-like: its last segment has a file extension or a
 *         leading dot (docs/a.md, README.md, .gitignore);
 *       - any other such path, the ambiguous forms, only when it names a source available to the case, in the case's
 *         source inventory (sourceInventory): extensionless names such as README or docs/notes. So [1/2] and [24/7]
 *         stay as written unless the inventory names them. The inventory is generated
 *         mechanically from the case packet's file list, is the same for both arms, and is used only to recognize
 *         citations, never to complete one.
 * Every citation stands on its own: not directly after a word character or a closing bracket (so values[a@b],
 * values[docs/a.md] or x[1]@y aren't citations), not a list item's checkbox, and not a Markdown link or reference link
 * ([text](url), [text][ref]), nor a link reference definition. A definition is a whole line in CommonMark's
 * reference-definition syntax: at most three spaces, [label]:, optional whitespace, a destination (<...> or a run
 * without spaces), and optionally whitespace and a title ("...", '...' or (...)), then nothing but trailing spaces
 * ([ref]: https://x.y, [ref]: <a b> "t"). Any other line is prose, so [README]: it requires a restart. is a citation,
 * at the start of a line as anywhere else.
 * Ordinary bracketed prose, numbers ([1.5]) and versions ([v2.0]) aren't sources, so they aren't changed. A missing
 * revision is never inferred.
 */
// Kept identical to the engine's CITATION pattern, so the masker and the engine see the same packet citations.
const PACKET = String.raw`\[(ctx-[a-z2-7]{26}\.[1-9][0-9]?)((?:\s+"[^"]*")?)\]`;
const STANDS_ALONE = String.raw`(?<![\w\])])`;
const CHECKBOX_PREFIX = /(?:^|\n)[ \t]*(?:[-*+]|\d+[.)])[ \t]+$/;
const NOT_A_LINK = String.raw`(?![(\[])`;
const NAMED = String.raw`${STANDS_ALONE}\[([^\s\[\]"@]+)@([^\s\[\]"@]*)((?:\s+"[^"]*")?)\]${NOT_A_LINK}`;
const SEGMENT = String.raw`[A-Za-z0-9._-]+`;
const BARE = String.raw`${STANDS_ALONE}\[(${SEGMENT}(?:/${SEGMENT})*)((?:\s+"[^"]*")?)\]${NOT_A_LINK}`;
const CITATION = new RegExp(`${PACKET}|${NAMED}|${BARE}`, "g");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARCHIVE_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
/**
 * A whole line (without its terminator) that is a CommonMark link reference definition: a label, a destination and an
 * optional title, where backslash escapes are allowed in each.
 */
const DEFINITION =
  /^ {0,3}\[(?:[^\]\\\r\n]|\\.)+\]:[ \t]*(?:<(?:[^<>\\\r\n]|\\.)*>|[^\s<](?:[^\s\\]|\\\S)*)(?:[ \t]+(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|\((?:[^()\\\r\n]|\\.)*\)))?[ \t]*$/;
/** CommonMark's line terminators: \n, \r\n or a lone \r. */
const LINE_END = /\r\n|\r|\n/g;
const FILE_LIKE_NAME = /^[A-Za-z0-9._-]*\.[A-Za-z][A-Za-z0-9_-]*$/;

/** The source names available to one case: generated from its packet's file list, the same for both arms. */
export interface SourceInventory {
  readonly schema: "r1-source-inventory/1";
  readonly case: number;
  readonly names: ReadonlySet<string>;
}

/**
 * Builds a case's source inventory mechanically from its case packet's file list (CasePacket.list()): every path, and
 * every path's last segment. Paths the archive wouldn't permit are refused.
 */
export function sourceInventory(caseNumber: number, paths: Iterable<string>): SourceInventory {
  const names = new Set<string>();
  for (const p of paths) {
    if (typeof p !== "string" || !ARCHIVE_PATH.test(p) || p.split("/").includes("..")) throw Error("A case file path isn't one the archive permits.");
    names.add(p);
    names.add(p.split("/").at(-1) as string);
  }
  return Object.freeze({ schema: "r1-source-inventory/1", case: caseNumber, names });
}

/** Whether a bracketed token, without a revision, is a source under the grammar. */
function isSource(token: string, inventory: SourceInventory): boolean {
  if (UUID.test(token)) return true;
  const segments = token.split("/");
  if (segments.includes("..")) return false;
  if (inventory.names.has(token)) return true;
  return FILE_LIKE_NAME.test(segments.at(-1) as string);
}

export interface MaskRewrite {
  /** Code-unit offset in the input. */
  at: number;
  from: string;
  to: string;
  kind: "named" | "packet" | "other";
}

export interface MaskedAnswer {
  schema: "r1-masked-answer/4";
  grammar: typeof CITATION_GRAMMAR;
  input: string;
  output: string;
  rewrites: MaskRewrite[];
}

/** The entries a D receiver's delivery record holds: its handed slot's released entries. B and undelivered D have none. */
export type DeliveredEntries = readonly ReleasedEntry[];

/**
 * Masks one answer. Only a citation's reference token changes: a quote inside the citation stays, word for word, for
 * the readers. Every other character is kept, in order.
 */
export function maskAnswer(input: string, entries: DeliveredEntries, inventory: SourceInventory): MaskedAnswer {
  if (inventory?.schema !== "r1-source-inventory/1") throw Error("Masking needs the case's source inventory.");
  const rewrites: MaskRewrite[] = [];
  const output = input.replace(CITATION, (whole: string, ref?: string, refQuote?: string, source?: string, revision?: string, quote?: string, bare?: string, bareQuote?: string, ...rest: unknown[]) => {
    const offset = rest.find((x) => typeof x === "number") as number;
    // A link reference definition isn't a citation: only a whole line in CommonMark's syntax, starting with this bracket.
    if (ref === undefined && input[offset + whole.length] === ":") {
      // The line, without its terminator (\n, \r\n or \r): recognition only, the answer's bytes are kept as they are.
      const lineStart = Math.max(input.lastIndexOf("\n", offset - 1), input.lastIndexOf("\r", offset - 1)) + 1;
      LINE_END.lastIndex = offset;
      const lineEnd = LINE_END.exec(input)?.index ?? input.length;
      const line = input.slice(lineStart, lineEnd);
      if (/^ {0,3}$/.test(input.slice(lineStart, offset)) && DEFINITION.test(line)) return whole;
    }
    // A bracket that isn't a source is left exactly as written.
    if (bare !== undefined && !isSource(bare, inventory)) return whole;
    // A list item's checkbox, [x], is never a citation.
    if ((bare === "x" || bare === "X") && !bareQuote && CHECKBOX_PREFIX.test(input.slice(Math.max(0, input.lastIndexOf("\n", offset - 1)), offset))) return whole;
    let token: string;
    let kind: MaskRewrite["kind"];
    let tail: string;
    if (ref !== undefined) {
      const entry = entries.find((e) => e.ref === ref);
      token = entry ? `${entry.source}@${entry.revision}` : `${ref}@?`;
      kind = entry ? "packet" : "other";
      tail = refQuote ?? "";
    } else if (bare !== undefined) {
      token = `${bare}@?`;
      kind = "other";
      tail = bareQuote ?? "";
    } else {
      const named = revision !== undefined && revision !== "" && revision !== "?";
      token = named ? `${source}@${revision}` : `${source}@?`;
      kind = named ? "named" : "other";
      tail = quote ?? "";
    }
    const to = `[${token}${tail}]`;
    rewrites.push({ at: offset, from: whole, to, kind });
    return to;
  });
  return { schema: "r1-masked-answer/4", grammar: CITATION_GRAMMAR, input, output, rewrites };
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
export function scorerFile(answers: readonly AnswerForScoring[], seed: string, inventories: Readonly<Partial<Record<number, SourceInventory>>>) {
  const masked = answers.map((a, i) => {
    // One inventory per case, shared by both arms.
    const inventory = inventories[a.case];
    if (!inventory || inventory.case !== a.case) throw Error(`No source inventory for case ${a.case}.`);
    return { id: createHash("sha256").update(`${seed}:id:${i}`).digest("hex").slice(0, 12), answer: a, mask: maskAnswer(a.text, a.entries, inventory) };
  });
  if (new Set(masked.map((m) => m.id)).size !== masked.length) throw Error("Masked ids collided; choose another seed.");
  const order = shuffle(masked, seed);
  return {
    schema: "r1-scorer-file/1" as const,
    seed,
    readers: order.map((m) => ({ id: m.id, text: m.mask.output })),
    coordinator: order.map((m) => ({ id: m.id, case: m.answer.case, arm: m.answer.arm, attempt: m.answer.attempt, mask: m.mask })),
  };
}
