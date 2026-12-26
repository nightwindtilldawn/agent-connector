// An agent's words as the page draws them (web/src/markdown.tsx and web/src/rich/): every kind of formatting, nothing
// an agent writes acting as more than text, charts and diagrams that are drawn or say why not, and readable colours.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { REPORT_SCHEMA } from "../src/api-types.ts";
import { chartNumber, chartSpec, ticks } from "../web/src/rich/chart-spec.ts";
import { parseInline, parseMarkdown, webAddress } from "../web/src/rich/parse.ts";

const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
after(() => vite.close());
const { Markdown, MarkdownLine } = await vite.ssrLoadModule("/src/markdown.tsx");
const { coloured } = await vite.ssrLoadModule("/src/rich/highlight.tsx");
const { highlighter } = await vite.ssrLoadModule("/src/rich/highlighter.ts");
const draw = (text: string) => renderToStaticMarkup(createElement(Markdown, { text }));
const line = (text: string) => renderToStaticMarkup(createElement(MarkdownLine, { text }));
const sample = (name: string) => readFileSync(new URL(`../experiments/rich-text/${name}.md`, import.meta.url), "utf8");

test("headings, inline marks, quotes, rules and footnotes are drawn, and the page's own two heading levels stay above them", () => {
  const html = draw("# One\n\n## Two\n\n#### Four\n\n**bold** *slanted* ~~gone~~ `code`\n\n> quoted\n\n---\n\nSaid.[^a]\n\n[^a]: Why.");
  for (const part of [
    "<h3>One</h3>",
    "<h4>Two</h4>",
    "<h6>Four</h6>",
    "<strong>bold</strong>",
    "<em>slanted</em>",
    "<del>gone</del>",
    "<code>code</code>",
    "<hr/>",
  ])
    assert.ok(html.includes(part), part);
  assert.match(html, /<blockquote><p>quoted<\/p><\/blockquote>/);
  assert.match(html, /Said\.<sup class="md-note">1<\/sup>/);
  assert.match(html, /aria-label="Footnotes"><li><p>Why\.<\/p><\/li>/);
  assert.doesNotMatch(html, /<h[12]>/);
});

test("lists nest, keep the number they start with, and show tasks as done or not", () => {
  const html = draw("3. Three\n   - inner\n     1. deep\n4. Four\n\n- [x] ready\n- [ ] waiting");
  assert.match(html, /<ol start="3"><li>Three<ul><li>inner<ol start="1"><li>deep<\/li><\/ol><\/li><\/ul><\/li><li>Four<\/li><\/ol>/);
  assert.match(html, /<li class="md-task"><input[^>]*disabled=""[^>]*aria-label="Done"[^>]*checked=""[^>]*\/>ready<\/li>/);
  assert.match(html, /aria-label="Not done"[^>]*\/>waiting/);
});

test("a table has header cells, its columns' alignment and formatted cells, inside a part that scrolls by itself", () => {
  const html = draw("| Check | After |\n|:--|--:|\n| **Sheet** | `0` |\n| a\\|b | one<br>two |");
  assert.match(html, /<div class="md-table"><table><thead><tr><th scope="col" align="left">Check<\/th><th scope="col" align="right">After<\/th>/);
  assert.match(html, /<td align="left"><strong>Sheet<\/strong><\/td><td align="right"><code>0<\/code><\/td>/);
  assert.match(html, /<td align="left">a\|b<\/td><td align="right">one<br\/>two<\/td>/);
});

test("line breaks inside a paragraph stay, as every view showed them before", () => {
  assert.match(draw("first line\nsecond line\n\nanother"), /<p>first line\nsecond line<\/p><p>another<\/p>/);
});

test("code keeps its characters and language, and long code can be opened", () => {
  const html = draw("```ts\nconst a = 1 < 2;\n```");
  assert.match(html, /<span>ts<\/span>/);
  assert.match(html, /<pre><code>const a = 1 &lt; 2;<\/code><\/pre>/);
  assert.match(draw("```\nplain\n```"), /<span>code<\/span>/);
  const drawn = renderToStaticMarkup(createElement("code", null, coloured("const a = '<b>';", "ts", highlighter)));
  assert.match(drawn, /<span class="hljs-keyword">const<\/span>/);
  assert.match(drawn, /<span class="hljs-string">&#x27;&lt;b&gt;&#x27;<\/span>/);
  assert.equal(coloured("some words", "nolanguage", highlighter), "some words");
  assert.equal(coloured("x".repeat(50_000), "ts", highlighter).length, 50_000);
});

test("nothing an agent writes becomes HTML, loads anything, or opens more than a web page", () => {
  const html = draw(
    [
      "<script>alert(1)</script>",
      'words <b onclick="alert(1)">bold</b> <img src=x onerror=alert(1)>',
      "[run](javascript:alert(1)) [data](data:text/html,hi) [app](agent-connector://pair) [file](src/a.ts:12) [here](#top) [root](/api/v1/x)",
      "![seen](https://example.com/pixel.png) ![][p]",
      "[ok](https://example.com/a?b=1&c=2) <https://example.com/auto> www.example.com",
      "[p]: https://example.com/other.png",
    ].join("\n\n"),
  );
  assert.doesNotMatch(html, /<(script|b|img|iframe|style|form|object)\b/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  const targets = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(targets, [
    "https://example.com/pixel.png",
    "https://example.com/other.png",
    "https://example.com/a?b=1&amp;c=2",
    "https://example.com/auto",
    "http://www.example.com/",
  ]);
  for (const a of html.match(/<a [^>]*>/g) ?? []) assert.match(a, /title="[^"]+" target="_blank" rel="noopener noreferrer"/);
  // What isn't opened is still said, with where it pointed.
  assert.match(html, /run <code>javascript:alert\(1\)<\/code>/);
  assert.match(html, /file <code>src\/a\.ts:12<\/code>/);
  assert.equal(webAddress("https://"), null);
  assert.equal(webAddress("HTTPS://Example.com/A"), "https://example.com/A");
});

test("nothing an agent wrote is left out unseen", () => {
  const html = draw(
    [
      "Read [this](https://example.com/a 'alpha'), [that][used] and [file](./b.ts 'beta').[^n]",
      "<!-- gamma -->",
      "```ts delta=1\nepsilon\n```",
      '[used]: https://example.com/c "zeta"',
      '[used]: https://example.com/d "eta"',
      '[never]: https://example.com/e "theta"',
      "[^n]: iota[^m]",
      "[^m]: kappa",
      "[^x]: lambda",
      "![mu](https://example.com/f.png 'nu')",
    ].join("\n\n"),
  );
  for (const word of ["alpha", "beta", "gamma", "delta=1", "epsilon", "zeta", "eta", "theta", "iota", "kappa", "lambda", "mu", "nu"])
    assert.match(html, new RegExp(`\\b${word}\\b`), word);
  assert.match(html, /title="alpha\nhttps:\/\/example\.com\/a"/);
  assert.match(html, /&lt;!-- gamma --&gt;/);
});

test("every view of an agent's words draws them, and what the owner approves to the letter is there as written", async () => {
  const { RequestCard } = await vite.ssrLoadModule("/src/RequestCard.tsx");
  const plan = renderToStaticMarkup(
    createElement(RequestCard, {
      request: { requestId: "r", sessionId: "s", agent: "claude", kind: "plan", tool: "ExitPlanMode", plan: "## Steps\n\n1. **Read** it", createdAt: 1 },
      title: "Plan",
      onDone() {},
    }),
  );
  assert.match(plan, /<h4>Steps<\/h4><ol start="1"><li><strong>Read<\/strong> it<\/li><\/ol>/);
  assert.match(plan, /As the agent wrote it.*<pre class="card-detail">## Steps\n\n1\. \*\*Read\*\* it<\/pre>/s);
  const { Said } = await vite.ssrLoadModule("/src/TeamParts.tsx");
  assert.match(renderToStaticMarkup(createElement(Said, { by: "Codex" }, "It is **done**")), /Codex wrote.*<strong>done<\/strong>/s);
  const { ReportView } = await vite.ssrLoadModule("/src/ReportView.tsx");
  const report = { schema: REPORT_SCHEMA, revision: 1, summary: "Fixed `a.ts`", next: "Ask for a **review**" };
  const drawn = renderToStaticMarkup(createElement(ReportView, { task: { revision: 1, acceptance: [] }, progress: report }));
  assert.match(drawn, /Fixed <code>a\.ts<\/code>/);
  assert.match(drawn, /Next, the agent says: .*<strong>review<\/strong>/);
});

test("a diagram or a chart that is still arriving is code, and one that is complete is drawn", () => {
  const arriving = draw("```mermaid\nflowchart LR\n  A --> B");
  assert.match(arriving, /<span>mermaid<\/span>/);
  assert.doesNotMatch(arriving, /rich-figure/);
  assert.match(draw("```mermaid\nflowchart LR\n  A --> B\n```"), /<figure class="rich-figure">.*Drawing the diagram…/s);
  assert.match(draw("> ```mermaid\n> flowchart LR\n>   A --> B\n> ```"), /rich-figure/);
  const chart = '{"type":"bar","title":"Runs","labels":["Mon","Tue"],"series":[{"name":"A","values":[3,5]},{"name":"B","values":[1,null]}]}';
  assert.doesNotMatch(draw("```chart\n" + chart), /<svg/);
  const drawn = draw("```chart\n" + chart + "\n```");
  assert.match(drawn, /<svg[^>]*role="img" aria-label="Bar chart: Runs\. Show data has its 4 values\."/);
  assert.equal(drawn.match(/<path /g)?.length, 3, "a missing value has no bar");
  assert.match(drawn, /<ul class="rich-legend">/);
  const refused = draw('```chart\n{"type":"radar"}\n```');
  assert.match(refused, /This chart couldn(&#x27;|')t be drawn\. Its type isn(&#x27;|')t bar, line, area or pie\./);
  assert.match(refused, /&quot;radar&quot;/);
});

test("a short line shows its marks and no blocks", () => {
  assert.equal(line("Fixed **both** paths in `a.ts`"), '<span class="md-line">Fixed <strong>both</strong> paths in <code>a.ts</code></span>');
  assert.equal(line("## Heading"), "Heading");
  assert.equal(line("plain words, 1.5 times"), "plain words, 1.5 times");
  assert.equal(line("one\ntwo"), '<span class="md-line">one\ntwo</span>');
  assert.doesNotMatch(line("```mermaid\nflowchart LR\n```\n| a |\n|--|\n- x"), /<(pre|table|ul|figure)/);
  assert.equal(
    parseInline("one\n\ntwo")
      .words.map((w) => ("value" in w ? w.value : ""))
      .join(""),
    "one\n\ntwo",
  );
});

test("unmarked text takes the short way and comes out as the full reading would", () => {
  const strip = (x: unknown): unknown => JSON.parse(JSON.stringify(x, (k, v) => (k === "position" ? undefined : v)));
  for (const text of ["One line.", "Two\nlines.", "A paragraph.\n\n  Another, 3 of 4 (75%).\n\n\n\nLast - with a dash.", ""]) {
    // A comment at its end sends the same words the long way.
    const long = parseMarkdown(`${text}\n\n<!-- -->`);
    assert.deepEqual(strip(parseMarkdown(text).children), strip(long.children.slice(0, -1)), text);
  }
});

test("a paragraph with thousands of loose marks shows them as written, and the blocks around it are drawn", () => {
  const html = draw(`## Heading\n\n- item **one**\n\n${"a* ".repeat(2000)}\n\n\`\`\`\ncode\n\`\`\``);
  assert.match(html, /<h4>Heading<\/h4><ul><li>item \*\*one\*\*<\/li><\/ul><p>a\* a\* /);
  assert.match(html, /<pre><code>code<\/code><\/pre>/);
  // Code and tables may have as many as they like.
  assert.match(draw(`**bold**\n\n\`\`\`\n${"a[*b] = c_d\n".repeat(900)}\`\`\``), /<strong>bold<\/strong>/);
  assert.match(draw(`| a | b |\n|--|--|\n${"| **x** | [y] |\n".repeat(400)}`), /<td><strong>x<\/strong><\/td>/);
});

test("hostile text is drawn as written and in time", () => {
  const cases = {
    quotes: "> ".repeat(3000) + "x",
    lists: Array.from({ length: 400 }, (_, i) => `${"  ".repeat(i)}- x`).join("\n"),
    stars: "*a_ ".repeat(20_000),
    closers: "a* ".repeat(30_000),
    bold: "**a".repeat(30_000),
    brackets: "[a][".repeat(20_000),
    links: "[a](".repeat(20_000),
    tower: `${"- ".repeat(40_000)}x`,
    towers: `${"- ".repeat(5)}x\n`.repeat(3999),
    headings: "a\n===\n".repeat(16_000),
    blanks: "\n".repeat(150_000) + "x",
    spaces: `a${" ".repeat(150_000)}b`,
    long: "word ".repeat(60_000),
    ticks: "`".repeat(20_000),
  };
  for (const [name, text] of Object.entries(cases)) {
    const began = performance.now();
    const html = draw(text);
    assert.ok(html.startsWith('<div class="md">'), name);
    assert.ok(performance.now() - began < 3000, `${name} took ${Math.round(performance.now() - began)} ms`);
  }
});

test("a chart is read in Chart.js's shape or flat, and refused where it would mislead", () => {
  const nested = chartSpec(
    '{"type":"doughnut","data":{"labels":["a","b"],"datasets":[{"label":"T","data":[1,2]}]},"options":{"plugins":{"title":{"text":"Share"}}}}',
  );
  assert.deepEqual("spec" in nested && [nested.spec.kind, nested.spec.title, nested.spec.series], ["pie", "Share", [{ name: "T", values: [1, 2] }]]);
  const flat = chartSpec('{"type":"bar","horizontal":true,"stacked":true,"unit":"%","labels":[2024,2025],"series":[{"values":[1,2]},{"values":[3,null]}]}');
  assert.deepEqual("spec" in flat && [flat.spec.horizontal, flat.spec.stacked, flat.spec.labels, flat.spec.series[1].name], [
    true,
    true,
    ["2024", "2025"],
    "Series 2",
  ]);
  const why = (source: string) => {
    const read = chartSpec(source);
    return "why" in read ? read.why : "drawn";
  };
  const two = (a: string, b: string, kind = "line") => `{"type":"${kind}","labels":["x","y"],"series":[{"values":[1,2]${a}},{"values":[3,4]${b}}]}`;
  assert.equal(why("{oops"), "It isn't valid JSON.");
  assert.equal(why('{"type":"constructor","labels":["x"],"series":[{"values":[1]}]}'), "Its type isn't bar, line, area or pie.");
  assert.equal(why(two(',"yAxisID":"l"', ',"yAxisID":"r"')), "It uses two scales.");
  assert.equal(why(two("", ',"type":"bar"')), "It mixes kinds of chart.");
  assert.equal(why(two("", "", "pie")), "A pie shows one series.");
  assert.equal(why('{"type":"pie","labels":["x","y"],"series":[{"values":[1,-2]}]}'), "A pie can't show a value below zero.");
  assert.equal(why('{"type":"line","labels":["x","y"],"series":[{"values":[1]}]}'), "A series doesn't have one value for each label.");
  assert.equal(why('{"type":"line","labels":["x"],"series":[{"values":["1"]}]}'), "A value isn't a number.");
  assert.equal(why("null"), "Its type isn't bar, line, area or pie.");
  assert.deepEqual(ticks(0, 61, true), [0, 20, 40, 60, 80]);
  assert.deepEqual(ticks(-3, 4, true), [-4, -2, 0, 2, 4]);
  assert.deepEqual(ticks(5, 5, false), [0, 2, 4, 6]);
  assert.deepEqual([chartNumber(-1234.5, "$"), chartNumber(12_000, " ms", true), chartNumber(0.5, "%")], ["−$1,234.5", "12K ms", "0.5%"]);
});

test("a drawn diagram has nothing in it that runs or loads, whatever its text asks for", async () => {
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme: "base" });
  const hostile = [
    'flowchart LR\n  A[<img src=x onerror=alert(1)>] --> B[<script>alert(1)</script>]\n  click A "javascript:alert(1)"\n  click B href "https://example.com/x"',
    '%%{init: {"securityLevel": "loose", "htmlLabels": true}}%%\nflowchart LR\n  A["<iframe src=https://example.com></iframe>"] --> B',
    "sequenceDiagram\n  A->>B: <a href='javascript:alert(1)'>x</a>",
  ];
  for (const [i, text] of hostile.entries()) {
    let svg = "";
    try {
      svg = (await mermaid.render(`hostile-${i}`, text)).svg;
    } catch {} // refused is as good
    const bare = svg.replace(/xmlns(:\w+)?="[^"]*"/g, "");
    assert.doesNotMatch(bare, /<(script|foreignObject|iframe|img|image)\b|\son\w+=|javascript:|(href|src)="(?!#)|url\((?!["']?#)|@import/i, `hostile ${i}`);
  }
  await assert.rejects(mermaid.render("broken", "flowchart LR\n  A[Start --> B"), /line 2/);
});

test("the sample answers are drawn whole", () => {
  const html = draw(sample("sample")) + draw(sample("more"));
  assert.equal(html.match(/<figure/g)?.length, 8);
  assert.doesNotMatch(html, /\*\*|```/);
});

test("the colours of code can be read on its ground, and a chart's marks told from theirs", () => {
  const css = readFileSync(new URL("../web/src/rich/rich.css", import.meta.url), "utf8");
  const page = readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");
  const role = (name: string, block: string) => page.slice(page.indexOf(`${block} {`)).match(new RegExp(`--color-${name}: (#[0-9a-fA-F]{6})`))![1];
  const grounds = (name: string) => [role(name, ":root"), role(name, ':root[data-theme="dark"]')];
  const own = [...css.matchAll(/--rich-(code|series)-([\w-]+): light-dark\((#\w{6}), (#\w{6})\)/g)];
  assert.equal(own.length, 15);
  const light = (hex: string) =>
    [0.2126, 0.7152, 0.0722].reduce((sum, part, i) => {
      const c = Number.parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
      return sum + part * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    }, 0);
  const ratio = (a: string, b: string) => {
    const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x);
    return (hi + 0.05) / (lo + 0.05);
  };
  for (const [, kind, name, ...pair] of own)
    for (const [i, colour] of pair.entries()) {
      const ground = grounds(kind === "code" ? "bg-inset" : "bg-surface")[i];
      // Four of the light theme's series are bright: every chart has its values in a table, and a legend in words.
      const least = kind === "code" ? 4.5 : i ? 3 : 1.9;
      assert.ok(ratio(colour, ground) >= least, `${kind}-${name} ${colour} on ${ground}: ${ratio(colour, ground).toFixed(2)}`);
    }
});
