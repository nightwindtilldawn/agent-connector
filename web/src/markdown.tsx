// An agent's words, drawn: the one renderer of every view that shows them (docs/ui-components.md, "An agent's words").
// The text is read into a tree (rich/parse.ts) and each part becomes a React element, so whatever an agent writes is
// text on the page: no HTML of its own, no script, nothing loaded from anywhere. A picture's address is a link, not a
// picture; a link opens a web page and nothing else.
import { Component, Fragment, memo, type ReactNode } from "react";
import type { Code, List, Nodes, Table } from "mdast";
import { Chart } from "./rich/Chart.tsx";
import { chartSpec } from "./rich/chart-spec.ts";
import { CopyButton } from "./rich/CopyButton.tsx";
import { Diagram } from "./rich/Diagram.tsx";
import { Figure } from "./rich/Figure.tsx";
import { formula } from "./rich/formula.ts";
import { Fold } from "./rich/Fold.tsx";
import { useColoured } from "./rich/highlight.tsx";
import { closed, type Definitions, definitionsOf, MAX_DEPTH, MAX_MARKDOWN, parseInline, parseMarkdown, webAddress, written } from "./rich/parse.ts";
import "./rich/rich.css";

export { CopyButton };

/** Code of more lines than this is folded, at the height of `SHOWN` lines. */
const LONG_CODE = 32;
const SHOWN = 24;
const CODE_LINE = 19;

function CodeText({ code, lang }: { code: string; lang: string }) {
  return (
    <pre>
      <code>{useColoured(code, lang)}</code>
    </pre>
  );
}

/** The code of a block or of a figure, folded where it is long. */
function Source({ code, lang }: { code: string; lang: string }) {
  const lines = code.split("\n").length;
  const text = <CodeText code={code} lang={lang} />;
  if (lines <= LONG_CODE) return text;
  return (
    <Fold max={SHOWN * CODE_LINE} more={`Show all ${lines} lines`}>
      {text}
    </Fold>
  );
}

function CodeBlock({ code, lang, about }: { code: string; lang: string; about?: string | null }) {
  return (
    <div className="md-code">
      <div className="md-code-head">
        <span>
          {lang || "code"}
          {about && ` ${about}`}
        </span>
        <CopyButton text={code} label="Copy" />
      </div>
      {/* Another block in the same place starts folded again; the same one still arriving stays as it is. */}
      <Source key={code.slice(0, 200)} code={code} lang={lang} />
    </div>
  );
}

/** A fenced block: a diagram, a chart, or code. One whose end isn't written yet is still arriving, and is code until then. */
function Fenced({ node, source }: { node: Code; source: string }) {
  const lang = (node.lang ?? "").toLowerCase();
  const block = <CodeBlock code={node.value} lang={lang} about={node.meta} />;
  if (!closed(node, source)) return block;
  if (lang === "math") {
    const expression = formula(node.value);
    if (!expression) return block;
    return (
      <Figure name="Formula" about={node.meta} copy={node.value}>
        <div className="rich-formula">{expression}</div>
      </Figure>
    );
  }
  const code = (
    <div className="md-code">
      <Source code={node.value} lang={lang === "mermaid" ? "" : "json"} />
    </div>
  );
  if (lang === "mermaid") return <Diagram key={node.value} text={node.value} about={node.meta} code={code} />;
  if (lang === "chart" || lang === "chartjs" || lang === "chart.js") {
    const read = chartSpec(node.value);
    if ("spec" in read) return <Chart key={node.value} spec={read.spec} about={node.meta} source={node.value} code={code} />;
    return (
      <Figure name="Chart" about={node.meta} copy={node.value} note={`This chart couldn't be drawn. ${read.why}`}>
        {code}
      </Figure>
    );
  }
  return block;
}

interface Context extends Definitions {
  source: string;
  /** The footnotes used, in the order the words use them. */
  used: string[];
  /** The definitions whose link or footnote has been drawn. */
  shown: Set<Nodes>;
}

function Link({ url, title, children }: { url: string; title?: string | null; children: ReactNode }) {
  const to = webAddress(url);
  // Words that are an address themselves, and not the one the link opens, stand beside the one it does.
  const claims = to && typeof children === "string" ? webAddress(children) : null;
  const other = to ? claims !== null && new URL(claims).host !== new URL(to).host : url && url !== children;
  return (
    <>
      {to ? (
        <a href={to} title={to} target="_blank" rel="noopener noreferrer">
          {children}
        </a>
      ) : (
        // Somewhere the page doesn't go: a file, or a scheme it doesn't open. Its words, and where it pointed.
        children
      )}
      {other && (
        <>
          {" "}
          <code>{to ?? url}</code>
        </>
      )}
      {title && ` (${title})`}
    </>
  );
}

/**
 * An address or a footnote the text defines and nothing drawn uses: shown as written. Nothing an agent wrote is left out
 * unseen, since the owner decides on plans from this drawing. It is a component so that it is drawn after everything that
 * could have used it, the footnotes included.
 */
const Unused = ({ node, c }: { node: Nodes; c: Context }) => (c.shown.has(node) ? null : <p>{written(node, c.source)}</p>);

/** The definition a link or picture names, now shown by it. */
function named(node: { identifier: string }, c: Context) {
  const to = c.links.get(node.identifier);
  if (to) c.shown.add(to);
  return to;
}

/** What a link says when that is only text, to compare with where it goes. */
const said = (nodes: readonly Nodes[]) => (nodes.length === 1 && nodes[0].type === "text" ? nodes[0].value : null);

const drawAll = (nodes: readonly Nodes[], c: Context, depth: number): ReactNode[] =>
  // biome-ignore lint/suspicious/noArrayIndexKey: a part is its place in the text; a longer answer keeps the parts before it
  nodes.map((node, i) => <Fragment key={i}>{draw(node, c, depth)}</Fragment>);

function draw(node: Nodes, c: Context, depth: number): ReactNode {
  if (depth > MAX_DEPTH) return written(node, c.source);
  const inside = () => ("children" in node ? drawAll(node.children, c, depth + 1) : null);
  switch (node.type) {
    case "text":
      return node.value;
    case "paragraph": {
      if (node.children.length === 1 && node.children[0].type === "text") {
        const text = node.children[0].value.trim();
        if (text.startsWith("$$") && text.endsWith("$$") && text.length > 4) {
          const expression = formula(text.slice(2, -2));
          if (expression) return <div className="rich-formula">{expression}</div>;
        }
      }
      return <p>{inside()}</p>;
    }
    case "heading":
      // The page has its own first and second headings; an answer's begin below them.
      return node.depth === 1 ? <h3>{inside()}</h3> : node.depth === 2 ? <h4>{inside()}</h4> : node.depth === 3 ? <h5>{inside()}</h5> : <h6>{inside()}</h6>;
    case "strong":
      return <strong>{inside()}</strong>;
    case "emphasis":
      return <em>{inside()}</em>;
    case "delete":
      return <del>{inside()}</del>;
    case "inlineCode":
      return <code>{node.value}</code>;
    case "break":
      return <br />;
    case "thematicBreak":
      return <hr />;
    case "blockquote": {
      // "> 50 checks" on a line of its own is a comparison, and a quote's bar would lose its sign.
      const [only, ...more] = node.children;
      if (only?.type === "paragraph" && !more.length && /^>[ \t]?[-+$€£¥]?\d[^\n]*$/.test(written(node, c.source)))
        return (
          <p>
            {"> "}
            {drawAll(only.children, c, depth + 2)}
          </p>
        );
      return <blockquote>{inside()}</blockquote>;
    }
    case "code":
      return <Fenced node={node} source={c.source} />;
    case "list":
      return drawList(node, c, depth);
    case "table":
      return drawTable(node, c, depth);
    case "link": {
      const words = said(node.children);
      return (
        <Link url={node.url} title={node.title}>
          {words ?? inside()}
        </Link>
      );
    }
    case "linkReference": {
      const to = named(node, c);
      return to ? (
        <Link url={to.url} title={to.title}>
          {said(node.children) ?? inside()}
        </Link>
      ) : (
        written(node, c.source)
      );
    }
    // An agent's picture isn't loaded: asking for it would tell its address that the owner reads this.
    case "image":
      return <Link url={node.url} title={node.title}>{`Picture: ${node.alt || node.url}`}</Link>;
    case "imageReference": {
      const to = named(node, c);
      return to ? <Link url={to.url} title={to.title}>{`Picture: ${node.alt || to.url}`}</Link> : written(node, c.source);
    }
    case "footnoteReference": {
      if (!c.used.includes(node.identifier)) c.used.push(node.identifier);
      return <sup className="md-note">{c.used.indexOf(node.identifier) + 1}</sup>;
    }
    // HTML is what its writer typed, except the line break that tables need.
    case "html":
      return /^<br\s*\/?>$/i.test(node.value.trim()) ? <br /> : depth <= 1 ? <p>{node.value}</p> : node.value;
    case "definition":
    case "footnoteDefinition":
      return <Unused node={node} c={c} />;
    default:
      return written(node, c.source);
  }
}

function drawList(node: List, c: Context, depth: number): ReactNode {
  const items = node.children.map((item, i) => {
    const task = typeof item.checked === "boolean";
    // A tight item's words stand in the item itself; one written with blank lines keeps its paragraphs.
    const inside = item.children.map((child, k) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: a part is its place in the item
      <Fragment key={k}>
        {child.type === "paragraph" && !item.spread && !node.spread ? drawAll(child.children, c, depth + 2) : draw(child, c, depth + 2)}
      </Fragment>
    ));
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: an item is its place in the list
      <li key={i} className={task ? "md-task" : undefined}>
        {task && <input type="checkbox" checked={item.checked === true} disabled readOnly aria-label={item.checked ? "Done" : "Not done"} />}
        {inside}
      </li>
    );
  });
  return node.ordered ? <ol start={node.start ?? undefined}>{items}</ol> : <ul>{items}</ul>;
}

function drawTable(node: Table, c: Context, depth: number): ReactNode {
  const [head, ...rows] = node.children;
  const align = (i: number) => node.align?.[i] ?? undefined;
  return (
    <div className="md-table">
      <table>
        <thead>
          <tr>
            {head.children.map((cell, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a cell is its column
              <th key={i} scope="col" align={align(i)}>
                {drawAll(cell.children, c, depth + 3)}
              </th>
            ))}
          </tr>
        </thead>
        {rows.length > 0 && (
          <tbody>
            {rows.map((row, r) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: a row is its place in the table
              <tr key={r}>
                {row.children.map((cell, i) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: as above
                  <td key={i} align={align(i)}>
                    {drawAll(cell.children, c, depth + 3)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        )}
      </table>
    </div>
  );
}

function drawNotes(c: Context): ReactNode {
  // A footnote may use another, which then joins the list.
  const items: ReactNode[] = [];
  for (let i = 0; i < c.used.length; i++) {
    const note = c.notes.get(c.used[i]);
    if (note) c.shown.add(note);
    items.push(<li key={c.used[i]}>{drawAll(note?.children ?? [], c, 2)}</li>);
  }
  if (!items.length) return null;
  return (
    <ol className="md-notes" aria-label="Footnotes">
      {items}
    </ol>
  );
}

/** What can't be drawn is shown as it was written. One answer never takes the page with it. */
class AsWritten extends Component<{ text: string; children: ReactNode }, { text: string; failed: boolean }> {
  override state = { text: this.props.text, failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  /** Other words are tried again. */
  static getDerivedStateFromProps(props: { text: string }, state: { text: string }) {
    return props.text === state.text ? null : { text: props.text, failed: false };
  }
  override render() {
    return this.state.failed ? <Plain text={this.props.text} /> : this.props.children;
  }
}

const Plain = ({ text }: { text: string }) => (
  <div className="md">
    <p>{text}</p>
  </div>
);

function Drawn({ text }: { text: string }) {
  if (text.length > MAX_MARKDOWN) return <Plain text={text} />;
  const tree = parseMarkdown(text);
  const c: Context = { ...definitionsOf(tree), source: text, used: [], shown: new Set() };
  const words = drawAll(tree.children, c, 1);
  return (
    <div className="md">
      {words}
      {drawNotes(c)}
    </div>
  );
}

/** Memoized: the page draws again on every engine change, and unchanged words needn't be drawn again. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <AsWritten text={text}>
      <Drawn text={text} />
    </AsWritten>
  );
});

/** A short text on its own line, or the first lines of a longer one: its bold, code and links, and no blocks. */
export const MarkdownLine = memo(function MarkdownLine({ text }: { text: string }) {
  if (text.length > MAX_MARKDOWN) return text;
  const { words, source } = parseInline(text);
  if (words.length === 1 && words[0].type === "text" && !words[0].value.includes("\n")) return words[0].value;
  return <span className="md-line">{drawAll(words, { source, links: new Map(), notes: new Map(), used: [], shown: new Set() }, 2)}</span>;
});

/** An answer in a feed: folded where it is long, so what comes after it stays in sight. */
export function FoldedMarkdown({ text, max = 440 }: { text: string; max?: number }) {
  return (
    <Fold max={max}>
      <Markdown text={text} />
    </Fold>
  );
}
