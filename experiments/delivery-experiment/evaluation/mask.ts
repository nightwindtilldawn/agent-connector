// R1's masking (docs/delivery-experiment-protocol-v3.md, "Scoring", "Masking"): mechanical, frozen before execution.
//
// Citations are rewritten into one common form, and nothing is inferred or completed:
//   - a citation already naming a source and a revision becomes [source@revision];
//   - a packet entry reference becomes the source and revision that the delivery record holds for that entry;
//   - any other citation keeps its source as written, and becomes [source@?].
// Nothing else in an answer changes: no word or sentence is replaced or removed. The input and output are both kept.
// Then answers are shuffled across arms and cases, by a seed that is recorded.
import { createHash } from "node:crypto";
import type { Nodes } from "mdast";
import { fromMarkdown, type Token } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { ReleasedEntry } from "../../../src/knowledge/task-reads.ts";
import { CITATION_GRAMMAR } from "../protocol.ts";

export { CITATION_GRAMMAR };

/**
 * The citation grammar, version 9, frozen with the receivers' shared citation instruction (protocol.ts
 * RECEIVER_CITATION_INSTRUCTION), before execution. It is the same for every case and both arms. Only these are
 * citations; every other bracket is left exactly as written.
 *   - A packet entry reference exactly as the engine's own citation check recognizes it (src/knowledge/task-reads.ts
 *     CITATION): [ctx-<unit>.<n>], optionally followed inside the brackets by whitespace and a "quote", which may be
 *     long or span lines. The engine counts it wherever it stands, code and links included, so the masker does too.
 *   - A source and revision, [source@revision] or [source@] or [source@?], each one token without whitespace,
 *     optionally with a "quote".
 *   - A source alone, [source], optionally with a "quote". It becomes [source@?]. A source alone is one of:
 *       - a canonical UUID, in either case: the engine's source and revision identities are UUIDs;
 *       - a path or name in the case's source inventory (sourceInventory), such as docs/a.md, README or docs/notes. The
 *         inventory is generated mechanically from the case packet's file list, is the same for both arms, and is used
 *         only to recognize citations, never to complete one;
 *       - any other path in the form the case archive permits (src/knowledge/case-packet.ts: segments of letters,
 *         digits, ".", "_" or "-", joined by "/", none of them ".."), when its last segment is a name with a file
 *         extension, one a case file has or one in EXTENSIONS, or one of DOTFILES. This is a citation of a file the case
 *         doesn't have.
 *     Any other bare token stays as written: [1/2], [24/7], [1.5], [v2.0], [v2.x], [0..n-1], [IO.Path], [server.tls], [.NET].
 * Except for a packet entry reference, a citation is prose that stands on its own:
 *   - What is prose is decided by parsing the whole answer as GitHub-flavoured Markdown, never by its look. These are
 *     not prose: code spans and blocks, HTML tags and blocks, the content of HTML code elements, link reference
 *     definitions, images, autolinks, task-list checkboxes, footnote references and labels, and a link's own brackets,
 *     destination, title and label, where the answer defines the reference. A link's text is prose. Brackets that only resemble a link, such as [docs/a.md][b] with no definition of b, are prose.
 *   - It isn't directly after an ASCII word character (scripts without spaces put one directly after a word) or a closing
 *     bracket (values[docs/a.md], x[0][docs/a.md]), unless that
 *     bracket ends another citation ([docs/a.md@1][docs/b.md@2]), it isn't directly before "::" (a type expression),
 *     and neither of its brackets is backslash-escaped.
 * A bracket that isn't a citation is plain text, so a citation written inside it is still one. A citation's quote may
 * hold anything, and stays word for word. One thing in it changes: a packet entry reference, by the rule above, because
 * it names nothing a reader could check and only one arm can have it.
 * A missing revision is never inferred. The parser only locates text: rewrites are made in the original answer, at its
 * own offsets, and the answer is never rendered back from the parsed form.
 */
// Kept identical to the engine's CITATION pattern, so the masker and the engine see the same packet citations.
const PACKET = String.raw`\[(ctx-[a-z2-7]{26}\.[1-9][0-9]?)((?:\s+"[^"]*")?)\]`;
const NAMED = String.raw`\[([^\s\[\]"@]+)@([^\s\[\]"@]*)((?:\s+"[^"]*")?)\]`;
const SEGMENT = String.raw`[A-Za-z0-9._-]+`;
const BARE = String.raw`\[(${SEGMENT}(?:/${SEGMENT})*)((?:\s+"[^"]*")?)\]`;
const CITATION = new RegExp(`${PACKET}|${NAMED}|${BARE}`, "g");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ARCHIVE_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;
/** A name, then an extension: not ".x", and not a range such as 0..n. */
const NAME_WITH_EXTENSION = /^[A-Za-z0-9._-]*[A-Za-z0-9_-]\.([A-Za-z0-9]+)$/;
/** Extensions that mark a file even when no case file has them. */
const EXTENSIONS: ReadonlySet<string> = new Set(
  "adoc bat c cfg cjs cmd conf cpp cs css csv cts diff go h hpp html ini java js json jsonl jsx kt lock log md mdx mjs mts patch php ps1 py rb rs rst scss sh sql svg swift toml ts tsv tsx txt vue xml yaml yml".split(
    " ",
  ),
);
/** Dotfile names that mark a file even when the case has none of that name. */
const DOTFILES: ReadonlySet<string> = new Set([".dockerignore", ".editorconfig", ".env", ".gitattributes", ".gitignore", ".npmrc", ".nvmrc"]);
/** Without a folder, these also end product names and expressions: [Node.js], [console.log]. */
const NEEDS_FOLDER: ReadonlySet<string> = new Set(["js", "log"]);

/** The source names available to one case: generated from its packet's file list, the same for both arms. */
export interface SourceInventory {
  readonly schema: "r1-source-inventory/2";
  readonly case: number;
  readonly names: ReadonlySet<string>;
  /** The case files' own extensions, in lower case. Not those that are only digits, as in a version. */
  readonly extensions: ReadonlySet<string>;
}

/**
 * Builds a case's source inventory mechanically from its case packet's file list (CasePacket.list()): every path, and
 * every path's last segment. Paths the archive wouldn't permit are refused.
 */
export function sourceInventory(caseNumber: number, paths: Iterable<string>): SourceInventory {
  const names = new Set<string>();
  const extensions = new Set<string>();
  for (const p of paths) {
    if (typeof p !== "string" || !ARCHIVE_PATH.test(p) || p.split("/").includes("..")) throw Error("A case file path isn't one the archive permits.");
    names.add(p);
    const name = p.split("/").at(-1) as string;
    names.add(name);
    const extension = NAME_WITH_EXTENSION.exec(name)?.[1].toLowerCase();
    if (extension && !/^\d+$/.test(extension)) extensions.add(extension);
  }
  return Object.freeze({ schema: "r1-source-inventory/2", case: caseNumber, names, extensions });
}

/** Whether a bracketed token, without a revision, is a source under the grammar. */
function isSource(token: string, inventory: SourceInventory): boolean {
  if (UUID.test(token)) return true;
  const segments = token.split("/");
  if (segments.includes("..")) return false;
  if (inventory.names.has(token)) return true;
  const name = segments.at(-1) as string;
  if (DOTFILES.has(name)) return true;
  const extension = NAME_WITH_EXTENSION.exec(name)?.[1].toLowerCase();
  if (extension === undefined) return false;
  if (segments.length === 1 && NEEDS_FOLDER.has(extension)) return false;
  return EXTENSIONS.has(extension) || inventory.extensions.has(extension);
}

/** Positions only: the GFM extension's tree transforms are left out, because the nodes they make have none. */
const gfmTree = gfmFromMarkdown().map(({ transforms: _transforms, ...extension }) => extension);
const BOM = "\uFEFF";
/** Elements whose content is literal code or input, written as tags around text the parser reads as prose. */
const CODE_TAG = /<(\/?)(code|pre|samp|kbd|tt)(?=[\s/>])[^>]*>/gi;

/**
 * Which of the answer's characters aren't prose, by offset. The parser reports offsets in UTF-16 code units, as
 * JavaScript slices strings; it drops a leading byte order mark, which is put back here.
 */
function structure(input: string): Uint8Array {
  const marked = new Uint8Array(input.length);
  const shift = input.startsWith(BOM) ? 1 : 0;
  const mark = (start: number, end: number) => marked.fill(1, start + shift, end + shift);
  const bounds = (node: Nodes): [number, number] => {
    const start = node.position?.start.offset,
      end = node.position?.end.offset;
    if (start === undefined || end === undefined) throw Error("A parsed node has no position.");
    return [start, end];
  };
  // The tree keeps neither a checkbox's place nor a footnote label's, so these are taken as the parser meets them.
  const markToken = (token: Token): undefined => {
    mark(token.start.offset, token.end.offset);
  };
  const tree = fromMarkdown(input, {
    extensions: [gfm()],
    mdastExtensions: [gfmTree, { enter: { taskListCheck: markToken, gfmFootnoteDefinitionLabel: markToken } }],
  });
  /** Open code tags, innermost last. An element that is never closed marks only its tag. */
  const open: Array<{ name: string; at: number }> = [];
  // In document order, and without recursion: an answer may nest as deeply as it likes.
  const pending: Nodes[] = [tree];
  for (let node = pending.pop(); node; node = pending.pop()) {
    const [start, end] = bounds(node);
    const children: readonly Nodes[] = "children" in node ? node.children : [];
    switch (node.type) {
      case "html":
        mark(start, end);
        if (!node.value.startsWith("<!"))
          for (const tag of node.value.matchAll(CODE_TAG)) {
            const name = tag[2].toLowerCase();
            if (!tag[1]) open.push({ name, at: start });
            else {
              const from = open.findLastIndex((o) => o.name === name);
              if (from >= 0) mark(open.splice(from)[0].at, end);
            }
          }
        continue;
      case "code":
      case "inlineCode":
      case "definition":
      case "image":
      case "imageReference":
      case "footnoteReference":
        mark(start, end);
        continue;
      case "link":
        // Written bare, an address can be a citation's own source or revision: [docs/a.md@v1.example].
        if (input[start + shift] !== "[") {
          if (input[start + shift] === "<" || !node.url.startsWith("mailto:")) mark(start, end);
          continue;
        }
      // falls through
      case "linkReference": {
        // The text is prose; the rest of the link isn't.
        const from = children.length ? bounds(children[0])[0] : end;
        const to = children.length ? bounds(children[children.length - 1])[1] : end;
        mark(start, from);
        mark(to, end);
        break;
      }
    }
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
  }
  return marked;
}

/** Whether the character at an offset is escaped: an odd run of backslashes stands directly before it. */
function escaped(input: string, offset: number) {
  let n = 0;
  while (input[offset - 1 - n] === "\\") n++;
  return n % 2 === 1;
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
  if (inventory?.schema !== "r1-source-inventory/2") throw Error("Masking needs the case's source inventory.");
  const rewrites: MaskRewrite[] = [];
  const delivered = (ref: string) => entries.find((e) => e.ref === ref);
  const packetToken = (ref: string) => {
    const entry = delivered(ref);
    return entry ? `${entry.source}@${entry.revision}` : `${ref}@?`;
  };
  const marked = structure(input);
  const citation = new RegExp(CITATION);
  let output = "";
  let copied = 0;
  for (let match = citation.exec(input); match; match = citation.exec(input)) {
    const [whole, ref, refQuote, source, revision, quote, bare, bareQuote] = match as (string | undefined)[] as [string, ...(string | undefined)[]];
    const offset = match.index;
    const last = offset + whole.length - 1;
    if (ref === undefined) {
      // The bracket and the reference token; what a quote holds doesn't matter.
      const token = offset + whole.length - 1 - ((bareQuote ?? quote)?.length ?? 0);
      const previous = input[offset - 1] ?? "";
      const afterCitation = rewrites.length > 0 && copied === offset;
      const isCitation =
        // A bracket that isn't a source is left exactly as written.
        (bare === undefined || isSource(bare, inventory)) &&
        (afterCitation || !/[\w\])]/.test(previous)) &&
        !escaped(input, offset) &&
        !escaped(input, last) &&
        !input.startsWith("::", last + 1) &&
        !marked.subarray(offset, token).includes(1) &&
        !marked[last];
      if (!isCitation) {
        // Plain text: look for citations from the next character on, so none inside this bracket's quote is missed.
        citation.lastIndex = offset + 1;
        continue;
      }
    }
    let token: string;
    let kind: MaskRewrite["kind"];
    let tail: string;
    if (ref !== undefined) {
      token = packetToken(ref);
      kind = delivered(ref) ? "packet" : "other";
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
    const to = `[${token}${tail.replace(new RegExp(PACKET, "g"), (_, inner: string) => `[${packetToken(inner)}]`)}]`;
    rewrites.push({ at: offset, from: whole, to, kind });
    output += input.slice(copied, offset) + to;
    copied = offset + whole.length;
  }
  output += input.slice(copied);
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
