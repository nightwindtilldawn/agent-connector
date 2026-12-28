// Run from repository root. Same JSX parser as the product build.
import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import { parseSync } from "vite";
import postcss from "postcss";

const read = (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
function walk(n, visit) {
  if (!n || typeof n !== "object") return;
  if (n.type) visit(n);
  for (const child of Object.values(n)) walk(child, visit);
}

const spacing = /^(?:gap|(?:row|column)-gap|(?:padding|margin)(?:-.+)?|font(?:-size|-weight)?|line-height|letter-spacing|border(?:-.+)?-radius)$/i;
const length = /(?:^|[^\w.-])-?(?:\d*\.)?\d+(?:px|em|rem|pt|vh|vw|ch|vmin|vmax|cqi|%)/i;
const color =
  /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|(?:ok)?l(?:ab|ch)|color)\(|\b(?:black|white|red|blue|green|gray|grey|yellow|orange|purple|pink|silver|rebeccapurple|tomato|teal|navy|lime|aqua|fuchsia|cyan|magenta|maroon|olive|indigo|gold|coral|violet|salmon)\b/i;
const simple = (n) =>
  n?.type === "UnaryExpression" && n.operator === "-" && typeof n.argument.value === "number"
    ? -n.argument.value
    : n?.type === "Literal"
      ? n.value
      : n?.type === "TemplateLiteral" && !n.expressions.length
        ? n.quasis[0].value.cooked
        : undefined;
export function inspect(sources, guide = "", theme = "") {
  const violations = [],
    consumers = new Map(),
    defined = new Set(),
    uses = [];
  for (const [file, source] of Object.entries(sources)) {
    const add = (line, rule, detail) => violations.push({ file, line, rule, detail });
    const shared = file.startsWith("ui/");
    function declaration(line, scope, prop, val) {
      const variable = prop.startsWith("--");
      if (!variable) prop = prop.replace(/[A-Z]/g, (l) => "-" + l.toLowerCase());
      const text = String(val).replace(/url\([^)]*\)|"[^"]*"|'[^']*'/gi, "");
      const detail = scope + " " + prop + ": " + val;
      if (variable) {
        defined.add(prop);
        if (file === "ui/tokens.css" && !guide.includes("\x60" + prop + "\x60")) add(line, "undocumented", prop);
        if (prop.startsWith("--color-") && !theme.includes(prop)) add(line, "undocumented", prop);
      }
      for (const [, name] of text.matchAll(/var\(\s*(--[\w-]+)/g)) uses.push({ file, line, rule: "undefined", detail: name });
      const palette = (file === "styles.css" && prop.startsWith("--color-")) || (file === "ui/tokens.css" && /^(--shadow-|--switch-knob$)/.test(prop));
      const plain = text.replace(/--[\w-]+/g, "");
      const bare =
        /^(?:(?:.*-)?color|background|fill|stroke)$/.test(prop) &&
        /^[a-z]+$/i.test(plain) &&
        !/^(?:inherit|initial|none|auto|revert|unset|transparent|currentColor|Highlight|HighlightText|Canvas|CanvasText|ButtonText|ButtonFace|GrayText|LinkText|AccentColor)$/i.test(
          plain,
        );
      if (!palette && (color.test(plain) || bare)) add(line, "color", detail);
      if (spacing.test(prop) && (length.test(text) || (typeof val === "number" && val !== 0) || (/^(line-height|font-weight)$/.test(prop) && /^\d/.test(text))))
        add(line, "metric", detail);
    }
    if (file.endsWith(".css")) {
      postcss.parse(source, { from: file }).walkDecls((d) => declaration(d.source.start.line, d.parent.selector ?? d.parent.name, d.prop, d.value));
      continue;
    }
    const ast = parseSync(file, source);
    if (ast.errors.length) throw Error(file + ": " + ast.errors[0].message);
    walk(ast.program, (n) => {
      if (n.type === "ExportNamedDeclaration" && file === "ui/index.ts") {
        for (const entry of n.specifiers)
          if (entry.exportKind !== "type" && n.exportKind !== "type") consumers.set(entry.exported.name, consumers.get(entry.exported.name) ?? new Set());
      }
      if (n.type === "ImportDeclaration" && !shared && posix.normalize(posix.join(posix.dirname(file), n.source.value)).startsWith("ui/")) {
        for (const entry of n.specifiers)
          if (entry.imported && entry.importKind !== "type" && n.importKind !== "type") {
            const key = entry.imported.name;
            if (!consumers.has(key)) consumers.set(key, new Set());
            consumers.get(key).add(file);
          }
      }
      if (n.type === "CallExpression" && n.callee.property?.name === "setProperty") defined.add(simple(n.arguments[0]));
      if (n.type === "Property" && simple(n.key)?.startsWith?.("--")) defined.add(simple(n.key));
      if (n.type !== "JSXOpeningElement") return;
      const line = source.slice(0, n.start).split("\n").length;
      const tag = n.name.name;
      const attr = (key) => n.attributes.find((a) => a.name?.name === key)?.value;
      const role = simple(attr("role")?.expression ?? attr("role"));
      if (
        !shared &&
        (/^(button|input|textarea|select|dialog|details)$/.test(tag) ||
          /^(button|switch|checkbox|radio|combobox|menuitem|slider|listbox|tab|dialog|separator|menuitemradio|menuitemcheckbox|spinbutton|tablist)$/.test(
            role,
          ) ||
          (/^[a-z]/.test(tag) && (attr("onClick") || attr("onPointerDown") || (attr("onKeyDown") && attr("tabIndex"))) && !/^(a|label|summary)$/.test(tag)))
      )
        add(line, "control", tag + (role ? " " + role : ""));
      let style = attr("style")?.expression;
      while (style?.type === "TSAsExpression") style = style.expression;
      for (const p of style?.properties ?? []) {
        const value = simple(p.value);
        if (p.key && value !== undefined) declaration(line, tag, String(p.key.name ?? p.key.value), value);
      }
    });
  }
  for (const v of uses) if (!defined.has(v.detail)) violations.push(v);
  return { violations, consumers };
}

export function keys(rows) {
  const result = {};
  for (const { file, rule, detail } of rows) {
    const id = file + " " + rule;
    const hash = createHash("sha256").update(detail).digest("hex").slice(0, 16);
    result[id] ??= [];
    result[id].push(hash);
  }
  return Object.fromEntries(
    Object.keys(result)
      .sort()
      .map((k) => [k, result[k].sort().join(" ")]),
  );
}

export function additions(violations, debt) {
  const left = new Map(Object.entries(debt).map(([k, v]) => [k, v.split(" ")]));
  return violations.filter((v) => {
    const [[id, h]] = Object.entries(keys([v]));
    const old = left.get(id) ?? [];
    const index = old.indexOf(h);
    if (index < 0) return true;
    old.splice(index, 1);
    return false;
  });
}

if (import.meta.main) {
  const root = "web/src/";
  const files = Object.fromEntries(
    readdirSync(root, { recursive: true })
      .map((p) => p.replaceAll("\\", "/"))
      .filter((p) => /\.(?:css|[jt]sx?)$/.test(p))
      .sort()
      .map((p) => [p, read(root + p)]),
  );
  const { violations, consumers } = inspect(files, read("docs/ui-components.md"), read("docs/ui-color-theme-spec.md"));
  const baseline = "experiments/ui-components/legacy.json";
  const snapshot = JSON.stringify(keys(violations), null, 2) + "\n";
  const rules = ["control", "color", "metric", "undefined", "undocumented"];
  const totals = (rows) => rules.map((rule) => rows.filter((v) => v.rule === rule).length);
  const report = [
    "# Production UI inventory",
    "",
    "Generated by \x60node experiments/ui-components/audit.mjs --inventory\x60. Direct production imports outside ui/ (including icons). A dash means no direct page import. See [audit and migration](design-audit.md).",
    "",
    "Component | Importing files",
    "---|---",
    ...[...consumers].sort(([a], [b]) => a.localeCompare(b, "en")).map(([key, users]) => key + " | " + ([...users].join(", ") || "—")),
    "",
    "## Static review queue",
    "",
    "File | " + rules.join(" | "),
    "---|---:|---:|---:|---:|---:",
    ...[...new Set(violations.map((v) => v.file))].sort().map((f) => f + " | " + totals(violations.filter((v) => v.file === f)).join(" | ")),
    "**Total** | " + totals(violations).join(" | "),
    "",
    "Scanned " +
      Object.keys(files).length +
      " source files. Use \x60node experiments/ui-components/audit.mjs --report\x60 for individual locations and declarations.",
    "",
  ];
  if (process.argv.includes("--inventory")) writeFileSync("docs/design-inventory.md", report.join("\n"));
  if (process.argv.includes("--report")) for (const v of violations) console.log(v.file + ":" + v.line, v.rule, v.detail);
  console.log(consumers.size + " imports", rules, totals(violations));
  if (read(baseline) !== snapshot) {
    const added = additions(violations, JSON.parse(read(baseline)));
    for (const v of added) console.error(v.file + ":" + v.line, v.rule, v.detail);
    if (added.length) throw Error("New design violations. Use shared components and documented tokens.");
    if (!process.argv.includes("--reduce")) throw Error("Legacy entries removed. Run with --reduce --inventory and review the diff.");
    writeFileSync(baseline, snapshot);
  }
}
