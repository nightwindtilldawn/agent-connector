// "A new version is ready": how the page tells its own build from the one the engine serves (web/src/update.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildOf, buildOfHtml, isNewBuild } from "../web/src/update.ts";

const page = (js: string, css: string) => `<!doctype html>
<html><head>
  <link rel="icon" href="/favicon.svg" />
  <script type="module" crossorigin src="/assets/${js}"></script>
  <link rel="modulepreload" crossorigin href="/assets/vendor-AAA.js">
  <link rel="stylesheet" crossorigin href="/assets/${css}">
</head><body><div id="root"></div></body></html>`;

test("a build is its /assets/ files, sorted, whatever else the page has", () => {
  assert.equal(buildOfHtml(page("main-111.js", "main-222.css")), "/assets/main-111.js /assets/main-222.css /assets/vendor-AAA.js");
  // What the running page reports: same files in another order, plus things that aren't the build.
  assert.equal(
    buildOf([
      "/assets/vendor-AAA.js",
      "chrome-extension://x/inject.js",
      "/favicon.svg",
      null,
      "/assets/main-222.css",
      "/assets/main-111.js",
      "/assets/main-111.js",
    ]),
    buildOfHtml(page("main-111.js", "main-222.css")),
  );
});

test("new only when both sides are known and differ", () => {
  const running = buildOfHtml(page("main-111.js", "main-222.css"));
  assert.equal(isNewBuild(running, buildOfHtml(page("main-111.js", "main-222.css"))), false);
  assert.equal(isNewBuild(running, buildOfHtml(page("main-333.js", "main-222.css"))), true, "a new script");
  assert.equal(isNewBuild(running, buildOfHtml(page("main-111.js", "main-444.css"))), true, "only a new stylesheet");
  // Vite's dev server: no hashed files, nothing to compare.
  assert.equal(isNewBuild("", buildOfHtml(`<script type="module" src="/src/main.tsx"></script>`)), false);
  // The engine answered with something else (an error page): not an update.
  assert.equal(isNewBuild(running, buildOfHtml("<p>Not found</p>")), false);
});
