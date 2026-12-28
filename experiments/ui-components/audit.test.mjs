import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect, keys, additions } from "./audit.mjs";

const rules = (files) => inspect(files).violations.map((v) => v.rule);
test("page controls, custom composites, nested files and static JSX styles", () => {
  assert.deepEqual(
    rules({
      "feature/x.tsx":
        'const c=<><button/><input/><div role="separator" tabIndex={0}/><span onClick={f}/><i style={{paddingLeft:-7,color:"tomato"} as CSSProperties}/></>',
    }),
    ["control", "control", "control", "control", "metric", "color"],
  );
  const { violations, consumers } = inspect({ "x.tsx": 'import { Button as B } from "./ui/index.ts"; const f=<B/>', "ui/Button.tsx": "const b=<button/>" });
  assert.equal(violations.length, 0);
  assert.deepEqual([...consumers.get("Button")], ["x.tsx"]);
});
test("declaration values, unresolved variables and missing documentation", () => {
  assert.deepEqual(
    rules({ "view.css": ".a{ color: #abcdef; margin: calc(2px + var(--gap)); background: oklch(40% .2 105); border-radius: 9px; color: papayawhip }" }),
    ["color", "metric", "color", "metric", "color", "undefined"],
  );
  assert.deepEqual(rules({ "ui/tokens.css": ":root { --gap: 8px }", "styles.css": ":root{--color-new:#ccc}" }), ["undocumented", "undocumented"]);
  assert.deepEqual(
    rules({
      "ok.css": ".a { --local: 0; padding: var(--local); background:transparent; color:currentColor; margin:auto; background-image:url(icon.svg#abcdef) }",
    }),
    [],
  );
});
test("debt cannot be traded across files, selectors, counts, properties or values", () => {
  const scan = (css, file = "x.css") => inspect({ [file]: css }).violations;
  const old = ".a{gap:7px}";
  const base = keys(scan(old));
  for (const change of [".b{gap:7px}", ".a{gap:8px}", ".a{margin:7px}", old + old]) assert.equal(additions(scan(change), base).length, 1);
  assert.equal(additions(scan(old, "y.css"), base).length, 1);
  assert.deepEqual(additions(scan("\n" + old), base), []);
  assert.deepEqual(additions([], base), []);
});
