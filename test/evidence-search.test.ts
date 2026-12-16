import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import { evidenceTerms, foldEvidence } from "../src/evidence-terms.ts";

test("owner phrases and distinct fragments use literal, length-preserving ASCII folding", () => {
  assert.deepEqual(evidenceTerms("  队列\t wait_ID   wait_id   ", "all"), ["队列", "wait_id"]);
  assert.deepEqual(evidenceTerms("  队列\t wait_ID   wait_id   ", "phrase"), ["队列\t wait_id   wait_id"]);
  assert.deepEqual(evidenceTerms(" \n", "all"), []);
  assert.equal(foldEvidence("A_İßδÉ🌨️Z"), "a_İßδÉ🌨️z");
});

test("owner search defaults to phrases and previews the actual match without interpreting source markup", async (t) => {
  const vite = await createServer({ configFile: "web/vite.config.ts", appType: "custom", server: { middlewareMode: true, ws: false, watch: null } });
  t.after(() => vite.close());
  const { EvidencePreview, EvidenceSearch } = await vite.ssrLoadModule("/src/EvidenceSearch.tsx");
  const form = renderToStaticMarkup(createElement(EvidenceSearch, { enrollment: "synthetic", changes: new EventTarget() }));
  assert.match(form, /<option[^>]*value="phrase"[^>]*selected/);
  assert.match(form, /value="all">All terms/);
  const render = (quote: string, query: string) => renderToStaticMarkup(createElement(EvidencePreview, { quote, terms: evidenceTerms(query, "all") }));
  assert.equal(render("说明 wait_ID：仅限本地", "wait wait_id"), "说明 <mark>wait_ID</mark>：仅限本地");
  assert.equal(render("🌨️ <script> X%_", "X%_ <script>"), "🌨️ <mark>&lt;script&gt;</mark> X%_");
  assert.equal(render("🔵".repeat(90) + "轮询" + "🟠".repeat(65), "轮询"), "…" + "🔵".repeat(36) + "<mark>轮询</mark>" + "🟠".repeat(48) + "…");
  assert.equal(render("A".repeat(200), "a".repeat(200)), "<mark>" + "A".repeat(200) + "</mark>");
});
