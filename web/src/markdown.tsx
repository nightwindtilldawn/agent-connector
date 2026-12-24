// A small Markdown subset for assistant text, rendered as React elements (so
// every other character is text, never HTML): headings (#, ##, ###),
// paragraphs, - / * and 1. lists, fenced code with its language and a Copy
// button, `inline code`, **bold**, and [label](url) links to http(s) only.
// An unclosed fence shows the rest as code.
import { memo, useEffect, useState, type ReactNode } from "react";

/** A button that copies `text`, saying "Copied" for 2 seconds. */
export function CopyButton({ text, label = "Copy", className = "copy-button" }: { text: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <button
      type="button"
      className={className}
      aria-label={copied ? "Copied" : label}
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
        } catch {} // no clipboard access: the button stays as it was
      }}
    >
      {copied ? "Copied" : label}
    </button>
  );
}

const LINK = /^\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/;

/** Inline constructs: `code`, **bold**, [label](http(s) url). Everything else is text. */
function inline(text: string, bold = true): ReactNode[] {
  const out: ReactNode[] = [];
  let plain = "";
  const flush = () => {
    if (plain) out.push(plain);
    plain = "";
  };
  for (let i = 0; i < text.length; ) {
    const rest = text.slice(i);
    if (rest[0] === "`") {
      const end = text.indexOf("`", i + 1);
      if (end > i + 1) {
        flush();
        out.push(<code key={out.length}>{text.slice(i + 1, end)}</code>);
        i = end + 1;
        continue;
      }
    }
    if (bold && rest.startsWith("**")) {
      const end = text.indexOf("**", i + 2);
      if (end > i + 2) {
        flush();
        out.push(<strong key={out.length}>{inline(text.slice(i + 2, end), false)}</strong>);
        i = end + 2;
        continue;
      }
    }
    if (rest[0] === "[") {
      const m = LINK.exec(rest);
      if (m) {
        flush();
        out.push(
          <a key={out.length} href={m[2]} target="_blank" rel="noopener noreferrer">
            {inline(m[1], bold)}
          </a>,
        );
        i += m[0].length;
        continue;
      }
    }
    plain += text[i];
    i++;
  }
  flush();
  return out;
}

type Block =
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "code"; lang: string; code: string };

const HEADING = /^(#{1,3})\s+(.*)$/;
const BULLET = /^\s*[-*]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const FENCE = /^\s*```(.*)$/;

/** The text's blocks: fences first (they may hold blank lines), then blank-line-separated groups. */
export function blocks(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let para: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flushPara = () => {
    if (para.length) out.push({ kind: "paragraph", text: para.join("\n") });
    para = [];
  };
  const flushList = () => {
    if (list) out.push({ kind: "list", ...list });
    list = null;
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = FENCE.exec(line);
    if (fence) {
      flushPara();
      flushList();
      const code: string[] = [];
      let j = i + 1;
      while (j < lines.length && !/^\s*```\s*$/.test(lines[j])) code.push(lines[j++]);
      out.push({ kind: "code", lang: fence[1].trim(), code: code.join("\n") });
      i = j; // past the closing fence, or the end when it never closes
      continue;
    }
    if (!line.trim()) {
      flushPara();
      flushList();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      flushPara();
      flushList();
      out.push({ kind: "heading", level: heading[1].length as 1 | 2 | 3, text: heading[2] });
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      flushPara();
      const ordered = !!numbered;
      if (list && list.ordered !== ordered) flushList();
      list ??= { ordered, items: [] };
      list.items.push((bullet ?? numbered)![1]);
      continue;
    }
    // A line that continues a list item belongs to it; otherwise it's paragraph text.
    if (list && /^\s{2,}\S/.test(line)) {
      list.items[list.items.length - 1] += "\n" + line.trim();
      continue;
    }
    flushList();
    para.push(line);
  }
  flushPara();
  flushList();
  return out;
}

/** Every block kind is handled; a new one fails to compile here instead of drawing nothing. */
function unreachable(b: never): null {
  void b;
  return null;
}

/** Memoized: the page draws again on every engine change, and unchanged words needn't be parsed again. */
export const Markdown = memo(function Markdown({ text }: { text: string }) {
  return (
    <>
      {blocks(text).map((b, i) => {
        switch (b.kind) {
          case "heading":
            return b.level === 1 ? <h3 key={i}>{inline(b.text)}</h3> : <h4 key={i}>{inline(b.text)}</h4>;
          case "paragraph":
            return <p key={i}>{inline(b.text)}</p>;
          case "list": {
            const items = b.items.map((it, j) => <li key={j}>{inline(it)}</li>);
            return b.ordered ? <ol key={i}>{items}</ol> : <ul key={i}>{items}</ul>;
          }
          case "code":
            return (
              <div key={i} className="md-code">
                <div className="md-code-head">
                  <span>{b.lang || "code"}</span>
                  <CopyButton text={b.code} label="Copy" />
                </div>
                <pre>
                  <code>{b.code}</code>
                </pre>
              </div>
            );
          default:
            return unreachable(b);
        }
      })}
    </>
  );
});
