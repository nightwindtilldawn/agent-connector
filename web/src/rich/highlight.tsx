// The colours of a code block. The highlighter is loaded with the first block that names a language; until then, and
// for a language it doesn't know, the code is shown as it is. It answers with a tree, drawn as React elements here.
import { type ReactNode, useMemo, useSyncExternalStore } from "react";
import type { Highlighter } from "./highlighter.ts";

type Tree = ReturnType<Highlighter["highlight"]>["children"];

/** Longer code stays plain: colouring it would hold the page. */
const MAX_COLOURED = 40_000;

let engine: Highlighter | null = null;
let loading = false;
const waiting = new Set<() => void>();

function load() {
  if (loading) return;
  loading = true;
  import("./highlighter.ts")
    .then(({ highlighter }) => {
      engine = highlighter;
      for (const tell of waiting) tell();
    })
    .catch(() => {}); // its file is gone (a newer engine): the code stays plain
}

const subscribe = (tell: () => void) => {
  waiting.add(tell);
  return () => void waiting.delete(tell);
};

const draw = (nodes: Tree): ReactNode[] =>
  nodes.map((node, i) => {
    if (node.type === "text") return node.value;
    if (node.type !== "element") return null;
    const names = node.properties.className;
    return (
      // biome-ignore lint/suspicious/noArrayIndexKey: a token is its place in the code, and holds no state
      <span key={i} className={Array.isArray(names) ? names.join(" ") : undefined}>
        {draw(node.children as Tree)}
      </span>
    );
  });

/** The code's coloured parts, or the code itself. `by` is null until the highlighter is loaded. */
export function coloured(code: string, lang: string, by: Highlighter | null): ReactNode {
  if (!by || !lang || code.length > MAX_COLOURED || !by.registered(lang)) return code;
  try {
    return draw(by.highlight(lang, code).children);
  } catch {
    return code;
  }
}

export function useColoured(code: string, lang: string): ReactNode {
  const by = useSyncExternalStore(
    subscribe,
    () => engine,
    () => null,
  );
  if (!by && lang && typeof window !== "undefined") load();
  return useMemo(() => coloured(code, lang, by), [code, lang, by]);
}
