// An agent's words as Markdown (CommonMark and GitHub's tables, task lists, strikethrough and footnotes), read into a
// tree. Nothing here makes HTML: web/src/markdown.tsx draws the tree as React elements, so every character an agent
// wrote stays text. The same words are drawn in several views and on every engine change, so trees are kept.
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import type { Code, Definition, FootnoteDefinition, Nodes, PhrasingContent, Root } from "mdast";

/** Longer than this, or of more lines, is shown as it was written: reading it as Markdown would hold the page. */
export const MAX_MARKDOWN = 100_000;
const MAX_LINES = 4000;
/** Lists in lists, quotes in quotes: deeper than this, a part is shown as it was written. */
export const MAX_DEPTH = 24;

const KEPT = 400;
/** The newest `KEPT` answers of `make`, by text. */
function keep<T>(make: (text: string) => T): (text: string) => T {
  const kept = new Map<string, T>();
  return (text) => {
    const had = kept.get(text);
    const value = had ?? make(text);
    if (had !== undefined) kept.delete(text);
    kept.set(text, value);
    if (kept.size > KEPT) kept.delete(kept.keys().next().value as string);
    return value;
  };
}

/** Anything that could mean something in Markdown. Text without any of it is paragraphs, and needn't be parsed. */
const MARKED = /[*_`#[\]<>|~\\&@]|:\/\/|www\.|^[ \t]*(?:[-+]|\d+[.)])(?:[ \t]|$)|^(?: {4}| {0,3}\t)|^[ \t]*(?:=+|-+)[ \t]*$/im;

const plain = (text: string): Root => ({
  type: "root",
  children: text
    .split(/\n[ \t]*\n/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((value) => ({ type: "paragraph", children: [{ type: "text", value }] })),
});

const lines = (text: string) => text.replace(/\r\n?/g, "\n");

const read = (text: string, without: string[] = []): Root =>
  fromMarkdown(text, { extensions: [gfm(), { disable: { null: without } }], mdastExtensions: [gfmFromMarkdown()] });

/** What marks a part of a paragraph. Without it a paragraph is its words, whatever stands between them. */
const INLINE = ["attention", "labelEnd", "labelStartImage", "labelStartLink", "gfmFootnoteCall", "gfmPotentialFootnoteCall", "strikethrough"];

/**
 * The reader's time for one paragraph grows much faster than the number of its loose marks: 10,000 of them hold the page
 * for seconds. No paragraph anyone reads has so many. Where one does, the text keeps its blocks and its marks stay as
 * written. Code isn't counted, nor is a table as a whole: each of its cells is read by itself.
 */
const MAX_MARKS = 1500;
const marks = (text: string) => text.match(/[*_~[\]]/g)?.length ?? 0;
/** What begins two or more lists or quotes on one line: the reader's time grows with the square of how many there are. */
const PILED = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])[ \t])){2,}/gm;
const MAX_PILED = 1500;
/** More than this begun on one line are no lists and quotes. A conflict's ">>>>>>>" and a prompt's ">>>" are far below it. */
const TOWER = /^(?:[ \t]*(?:>|(?:[-+*]|\d{1,9}[.)])[ \t])){20}/m;
/** Whether reading the text would take longer than anyone waits. */
const tooMuch = (text: string) =>
  text.split("\n", MAX_LINES + 1).length > MAX_LINES ||
  TOWER.test(text) ||
  (text.match(PILED) ?? []).reduce((sum, line) => sum + (line.match(/[>.)+*-]/g)?.length ?? 0), 0) > MAX_PILED;

function crowded(nodes: readonly Nodes[], text: string): boolean {
  return nodes.some((node) => {
    if (node.type === "paragraph" || node.type === "heading" || node.type === "tableCell") return marks(written(node, text)) > MAX_MARKS;
    return "children" in node && crowded(node.children, text);
  });
}

export const parseMarkdown = keep((source: string): Root => {
  const text = lines(source);
  if (!MARKED.test(text) || tooMuch(text)) return plain(text);
  if (marks(text) > MAX_MARKS) {
    const blocks = read(text, INLINE);
    if (crowded(blocks.children, text)) return blocks;
  }
  return read(text);
});

/** What starts a block. Without it a text is one run of words, whatever its lines begin with. */
const BLOCKS = [
  "blockQuote",
  "codeFenced",
  "codeIndented",
  "definition",
  "gfmFootnoteDefinition",
  "headingAtx",
  "htmlFlow",
  "list",
  "setextUnderline",
  "table",
  "thematicBreak",
];

/**
 * A short text, or the first lines of a longer one: only its inline marks are read (bold, code, links).
 * A heading's "##" at its very start is dropped, since the heading isn't there. Nothing else is: "> 50 checks", "- 3 ms"
 * and "# of checks" begin with a sign that says something.
 */
export const parseInline = keep((source: string): { words: PhrasingContent[]; source: string } => {
  const text = lines(source).replace(/^\s*#{2,6}[ \t]+/, "");
  if (!MARKED.test(text) || marks(text) > MAX_MARKS) return { words: [{ type: "text", value: text }], source: text };
  const tree = read(text, BLOCKS);
  const words = tree.children.flatMap((node, i): PhrasingContent[] => {
    const own: PhrasingContent[] = node.type === "paragraph" ? node.children : [{ type: "text", value: written(node, text) }];
    return i ? [{ type: "text", value: "\n" }, ...own] : own;
  });
  return { words, source: text };
});

/** A part of the text as it was written. */
export const written = (node: Nodes, source: string): string =>
  node.position?.start.offset === undefined || node.position.end.offset === undefined
    ? ""
    : lines(source).slice(node.position.start.offset, node.position.end.offset);

export interface Definitions {
  links: Map<string, Definition>;
  notes: Map<string, FootnoteDefinition>;
}

/** The addresses and footnotes a text defines apart from where it uses them: the first of each name, as Markdown has it. */
export function definitionsOf(root: Root): Definitions {
  const links = new Map<string, Definition>();
  const notes = new Map<string, FootnoteDefinition>();
  const walk = (nodes: readonly Nodes[], depth: number) => {
    for (const node of nodes) {
      if (node.type === "definition" && !links.has(node.identifier)) links.set(node.identifier, node);
      if (node.type === "footnoteDefinition" && !notes.has(node.identifier)) notes.set(node.identifier, node);
      if ("children" in node && depth < MAX_DEPTH) walk(node.children, depth + 1);
    }
  };
  walk(root.children, 0);
  return { links, notes };
}

/** Whether a fenced block's end has been written. While an answer is still arriving its last block has none yet. */
export function closed(node: Code, source: string): boolean {
  const own = written(node, source).split("\n");
  if (own.length < 2) return false;
  const opening = /^(`{3,}|~{3,})/.exec(own[0])?.[1];
  const closing = /^[ \t>]*(`{3,}|~{3,})[ \t]*$/.exec(own[own.length - 1])?.[1];
  if (!opening || !closing?.startsWith(opening)) return false;
  // Quote and list prefixes change how much indentation is legal. If the
  // parser kept the final line as code, its marks are still part of the body.
  return !node.value || node.value.split("\n").length < own.length - 1;
}

/** A web address an agent's link may open. Nothing else is made a link: no script, no file, no app's own scheme. */
export function webAddress(url: string): string | null {
  if (!/^https?:\/\//i.test(url)) return null;
  try {
    return new URL(url).href;
  } catch {
    return null;
  }
}
