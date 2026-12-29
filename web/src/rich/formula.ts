// A deliberately small TeX subset for a closed math fence. Only fixed MathML
// elements and text reach React. Unsupported syntax stays in the copyable block.
import { createElement as element, type ReactElement } from "react";

const symbols = new Map(
  Object.entries({
    times: "×",
    div: "÷",
    cdot: "·",
    pm: "±",
    le: "≤",
    leq: "≤",
    ge: "≥",
    geq: "≥",
    neq: "≠",
    approx: "≈",
    to: "→",
    infty: "∞",
    in: "∈",
    setminus: "∖",
    sum: "∑",
    prod: "∏",
    int: "∫",
    pi: "π",
    alpha: "α",
    beta: "β",
    gamma: "γ",
    theta: "θ",
    sigma: "σ",
    Delta: "Δ",
  }),
);

export function formula(source: string): ReactElement | undefined {
  if (!source || source.length > 1024 || /<\/?[a-z][^>]*>/i.test(source)) return;
  const tokens = source.match(/\\text\{[A-Za-z ]+\}|\\[A-Za-z]+|\d+(?:\.\d+)?|[^\s]/gu) ?? [];
  if (!tokens.length || tokens.length > 256) return;
  let i = 0;
  function group(depth: number) {
    if (tokens[i] !== "{") throw Error();
    return atom(depth);
  }
  function atom(depth: number): ReactElement {
    if (depth > 12) throw Error();
    const token = tokens[i++];
    if (!token) throw Error();
    if (token === "{") {
      const inside = row(depth + 1);
      if (tokens[i++] !== "}") throw Error();
      return inside;
    }
    if (token === "\\frac") return element("mfrac", null, group(depth + 1), group(depth + 1));
    if (token === "\\sqrt") return element("msqrt", null, group(depth + 1));
    if (token === "\\max" || token === "\\min") return element("mo", null, token.slice(1));
    if (token.startsWith("\\text{")) return element("mtext", null, token.slice(6, -1));
    const word = token.startsWith("\\") ? symbols.get(token.slice(1)) : token;
    if (!word) throw Error();
    if (/^\d/.test(word)) return element("mn", null, word);
    if (/^\p{L}$/u.test(word)) return element("mi", null, word);
    if (/^[+\-*/=(),.<>:|!×÷·±≤≥≠≈→∞∑∏∫∈∖]$/u.test(word)) return element("mo", null, word);
    throw Error();
  }
  function row(depth: number): ReactElement {
    const pieces: ReactElement[] = [];
    while (i < tokens.length && tokens[i] !== "}") {
      const base = atom(depth);
      let sub: ReactElement | undefined;
      let sup: ReactElement | undefined;
      while (tokens[i] === "^" || tokens[i] === "_") {
        const mark = tokens[i++];
        if (mark === "^" && !sup) sup = atom(depth + 1);
        else if (mark === "_" && !sub) sub = atom(depth + 1);
        else throw Error();
      }
      pieces.push(
        sub && sup ? element("msubsup", null, base, sub, sup) : sub ? element("msub", null, base, sub) : sup ? element("msup", null, base, sup) : base,
      );
    }
    if (!pieces.length) throw Error();
    return element("mrow", null, ...pieces);
  }
  try {
    const expression = row(0);
    if (i === tokens.length) return element("math", { display: "block" }, expression);
  } catch {
    return;
  }
}
