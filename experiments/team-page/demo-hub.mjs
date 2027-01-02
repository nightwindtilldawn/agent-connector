// The hub page of the Team autonomy demo (demo.mjs): one HTML document with a section for each decision (its
// walkthrough, its live scenes, its scripted cases, its pictures), what isn't shown and why, and the defects the
// pictures showed. It is a demo page, not product UI: it is styled with the product's own tokens
// (web/src/ui/tokens.css) and colour roles (web/src/styles.css), read from the source when the page is made, so it
// looks at home in both themes. `live` null writes the same page as a plain file: the pictures and the walkthroughs
// are all there, and each scene says how to start the demo instead of offering its buttons.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync } from "node:fs";
import { join } from "node:path";

const esc = (text) => String(text).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

const SIZES = [
  ["1440x900", "Wide, 1440 × 900"],
  ["390x800", "Narrow, 390 × 800"],
  ["960x600", "Zoomed to 150% (a 1440 × 900 window leaves 960 × 600)"],
  ["720x450", "Zoomed to 200% (a 1440 × 900 window leaves 720 × 450)"],
];
const THEMES = ["light", "dark"];

/** A PNG's own width and height, from its header. */
function pngSize(path) {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(24);
    if (readSync(fd, head, 0, 24, 0) < 24 || head.readUInt32BE(0) !== 0x89504e47) return [0, 0];
    return [head.readUInt32BE(16), head.readUInt32BE(20)];
  } finally {
    closeSync(fd);
  }
}

/**
 * The pictures of a gallery folder and what gallery.json says of them, or null where there is none. A picture is
 * pictures/after/<room>-<state>-<theme>-<width>x<height>.png, the same name under pictures/before for the page built
 * from the base, and pictures/defects/<round>/<defect>-before-fix-<the picture's name> for a defect as it looked.
 */
export function readGallery(dir) {
  if (!dir || !existsSync(join(dir, "gallery.json"))) return null;
  const data = JSON.parse(readFileSync(join(dir, "gallery.json"), "utf8"));
  const list = (...under) => {
    const at = join(dir, "pictures", ...under);
    return existsSync(at) ? readdirSync(at).filter((f) => f.endsWith(".png")).sort() : [];
  };
  const picture = (under, file) => {
    const [w, h] = pngSize(join(dir, "pictures", ...under, file));
    return { src: ["pictures", ...under, encodeURIComponent(file)].join("/"), w, h, file };
  };
  const after = new Set(list("after"));
  const before = new Set(list("before"));
  const defects = Object.fromEntries((data.defects ?? []).map((d) => [d.id, list("defects", d.folder).filter((f) => f.startsWith(`${d.prefix}-`)).map((f) => picture(["defects", d.folder], f))]));
  return { data, after, before, defects, picture, counts: { after: after.size, before: before.size, defects: Object.values(defects).reduce((n, files) => n + files.length, 0) } };
}

/** The product's tokens and its colour roles for both themes, as its own style sheets say them. */
function tokens(root) {
  const sheet = readFileSync(join(root, "web/src/styles.css"), "utf8");
  const block = (from) => {
    const at = sheet.indexOf(from);
    return at < 0 ? "" : sheet.slice(at, sheet.indexOf("\n}", at) + 2);
  };
  const dark = block(':root[data-theme="dark"] {');
  return [
    readFileSync(join(root, "web/src/ui/tokens.css"), "utf8"),
    block(":root {"),
    ':root[data-theme="light"] { color-scheme: light; }',
    dark,
    // With neither chosen the page follows the system, as the product does.
    `@media (prefers-color-scheme: dark) {\n${dark.replace(':root[data-theme="dark"]', ':root:not([data-theme="light"])')}\n}`,
  ].join("\n");
}

const STYLE = `
*, *::before, *::after { box-sizing: border-box; }
body { margin: 0; background: var(--color-bg-canvas); color: var(--color-fg-primary); font-family: var(--font-ui); font-size: var(--font-size-md); line-height: var(--line-height-normal); }
a { color: var(--color-accent-fg); }
:focus-visible { outline: var(--focus-ring-width) solid var(--color-focus-ring); outline-offset: var(--focus-ring-offset); }
.shell { display: grid; grid-template-columns: 264px minmax(0, 1fr); min-height: 100vh; }
nav.side { position: sticky; top: 0; align-self: start; height: 100vh; overflow: auto; background: var(--color-bg-sidebar); border-right: var(--border-width) solid var(--color-border-subtle); padding: var(--space-5) var(--space-4); }
nav.side h1 { font-size: var(--font-size-lg); margin: 0 0 var(--space-1); }
nav.side p { color: var(--color-fg-muted); font-size: var(--font-size-sm); margin: 0 0 var(--space-4); }
nav.side ol { list-style: none; margin: 0; padding: 0; display: grid; gap: var(--space-0-5); }
nav.side a { display: block; padding: var(--space-1-5) var(--space-2); border-radius: var(--radius-md); color: var(--color-fg-secondary); text-decoration: none; font-size: var(--font-size-sm); }
nav.side a:hover { background: var(--color-bg-hover); color: var(--color-fg-primary); }
main { padding: var(--space-6) var(--space-7) var(--space-8); max-width: 1180px; }
header.top h1 { font-size: var(--font-size-xl); margin: 0 0 var(--space-2); }
header.top p { margin: 0 0 var(--space-2); color: var(--color-fg-secondary); max-width: 78ch; }
.notice { border: var(--border-width) solid var(--color-border-subtle); border-radius: var(--radius-lg); padding: var(--space-3) var(--space-4); margin: var(--space-3) 0; max-width: 90ch; }
.notice.info { background: var(--color-info-bg); color: var(--color-info-fg); border-color: transparent; }
.notice.warning { background: var(--color-warning-bg); color: var(--color-warning-fg); border-color: transparent; }
.notice.danger { background: var(--color-danger-bg); color: var(--color-danger-fg); border-color: transparent; }
section.decision { margin-top: var(--space-8); padding-top: var(--space-5); border-top: var(--border-width) solid var(--color-border-subtle); }
section.decision > h2 { font-size: var(--font-size-xl); margin: 0; }
.source { color: var(--color-fg-muted); font-size: var(--font-size-sm); margin: var(--space-1) 0 var(--space-4); }
dl.walk { display: grid; grid-template-columns: 11rem minmax(0, 1fr); gap: var(--space-2) var(--space-4); margin: 0 0 var(--space-4); max-width: 100ch; }
dl.walk dt { color: var(--color-fg-muted); font-weight: var(--font-weight-medium); }
dl.walk dd { margin: 0; }
h3 { font-size: var(--font-size-lg); margin: var(--space-5) 0 var(--space-2); }
.card { background: var(--color-bg-surface); border: var(--border-width) solid var(--color-border-subtle); border-radius: var(--radius-xl); padding: var(--space-4) var(--space-5); margin: var(--space-3) 0; }
.card h4 { margin: 0 0 var(--space-1); font-size: var(--font-size-md); font-weight: var(--font-weight-semibold); }
.card p { margin: var(--space-1) 0; max-width: 95ch; }
.card ul, .card ol.tries { margin: var(--space-1) 0 var(--space-2); padding-left: var(--space-5); max-width: 95ch; }
.muted { color: var(--color-fg-muted); }
.row { display: flex; flex-wrap: wrap; gap: var(--gap-controls); align-items: center; margin: var(--space-3) 0 0; }
.row .label { color: var(--color-fg-muted); font-size: var(--font-size-sm); min-width: 5.5rem; }
button, a.button { font: inherit; min-height: var(--control-height-md); padding: 0 var(--control-padding-inline); border-radius: var(--radius-md); border: var(--border-width) solid var(--color-border-control); background: var(--color-bg-surface); color: var(--color-fg-primary); cursor: pointer; display: inline-flex; align-items: center; text-decoration: none; }
button:hover, a.button:hover { background: var(--color-bg-hover); }
button:active, a.button:active { background: var(--color-bg-pressed); }
button.primary, a.button.primary { background: var(--color-accent-fill); border-color: var(--color-accent-fill); color: var(--color-accent-on); font-weight: var(--font-weight-medium); }
button.primary:hover, a.button.primary:hover { background: var(--color-accent-hover); }
button.quiet, a.button.quiet { border-color: transparent; color: var(--color-accent-fg); }
button:disabled { background: var(--color-bg-disabled); color: var(--color-fg-disabled); border-color: transparent; cursor: default; }
.segments { display: inline-flex; border: var(--border-width) solid var(--color-border-control); border-radius: var(--radius-md); overflow: hidden; }
.segments label { display: inline-flex; align-items: center; min-height: calc(var(--control-height-md) - 2 * var(--border-width)); padding: 0 var(--space-3); cursor: pointer; }
.segments input { position: absolute; opacity: 0; pointer-events: none; }
.segments label:has(input:checked) { background: var(--color-bg-selected); color: var(--color-accent-fg); font-weight: var(--font-weight-medium); }
.segments label:has(input:focus-visible) { outline: var(--focus-ring-width) solid var(--color-focus-ring); outline-offset: var(--focus-ring-inset); }
.badge { display: inline-flex; align-items: center; gap: var(--space-1); padding: 0 var(--space-2); min-height: 22px; border-radius: var(--radius-pill); font-size: var(--font-size-xs); background: var(--color-bg-inset); color: var(--color-fg-secondary); }
.badge.on { background: var(--color-success-bg); color: var(--color-success-fg); }
ol.log { list-style: none; margin: var(--space-3) 0 0; padding: 0; display: grid; gap: var(--space-2); }
ol.log li { border-left: 3px solid var(--color-border-subtle); padding: var(--space-1) 0 var(--space-1) var(--space-3); }
ol.log li:first-child { border-left-color: var(--color-accent-fill); }
ol.log .what { font-weight: var(--font-weight-medium); }
ol.log .tool { font-family: var(--font-mono); font-size: var(--font-size-xs); color: var(--color-fg-muted); }
pre { font-family: var(--font-mono); font-size: var(--font-size-sm); background: var(--color-bg-inset); border-radius: var(--radius-md); padding: var(--space-3); margin: var(--space-2) 0 0; overflow: auto; max-height: 26rem; white-space: pre-wrap; overflow-wrap: anywhere; }
code { font-family: var(--font-mono); font-size: 0.95em; background: var(--color-bg-inset); padding: 0 var(--space-1); border-radius: var(--radius-xs); }
details > summary { cursor: pointer; }
details.pictures { margin: var(--space-3) 0; }
details.pictures > summary { font-weight: var(--font-weight-semibold); font-size: var(--font-size-lg); padding: var(--space-2) 0; }
.place > h4 { font-size: var(--font-size-md); margin: var(--space-4) 0 var(--space-1); }
.state { border-top: var(--border-width) solid var(--color-border-subtle); padding: var(--space-3) 0; }
.state h5 { margin: 0; font-size: var(--font-size-md); }
.state p { margin: var(--space-1) 0 var(--space-2); max-width: 95ch; color: var(--color-fg-secondary); }
.size { margin: var(--space-2) 0; }
.size > .name { font-size: var(--font-size-sm); color: var(--color-fg-muted); margin-bottom: var(--space-1); }
.shots { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: var(--space-3); align-items: start; }
.shots.narrow { grid-template-columns: repeat(auto-fill, minmax(120px, 150px)); }
a.shot { display: block; text-decoration: none; color: var(--color-fg-secondary); font-size: var(--font-size-xs); }
a.shot img { display: block; width: 100%; height: auto; border: var(--border-width) solid var(--color-border-subtle); border-radius: var(--radius-sm); background: var(--color-bg-inset); }
a.shot .tag { display: inline-block; margin-top: var(--space-1); }
a.shot .tag b { font-weight: var(--font-weight-semibold); color: var(--color-fg-primary); }
dialog.viewer { width: min(98vw, 1560px); max-width: none; height: 96vh; max-height: none; padding: 0; border: var(--border-width) solid var(--color-border-strong); border-radius: var(--radius-xl); background: var(--color-bg-raised); color: var(--color-fg-primary); box-shadow: var(--shadow-dialog); }
dialog.viewer::backdrop { background: var(--color-overlay); }
dialog.viewer .bar { display: flex; flex-wrap: wrap; gap: var(--gap-controls); align-items: center; padding: var(--space-2) var(--space-3); border-bottom: var(--border-width) solid var(--color-border-subtle); position: sticky; top: 0; background: var(--color-bg-raised); }
dialog.viewer .bar .title { margin-right: auto; font-weight: var(--font-weight-medium); overflow-wrap: anywhere; }
dialog.viewer .stage { overflow: auto; height: calc(96vh - 58px); padding: var(--space-3); text-align: center; background: var(--color-bg-inset); }
dialog.viewer .stage img { max-width: none; border: var(--border-width) solid var(--color-border-subtle); }
dialog.viewer .stage.fit img { max-width: 100%; height: auto; }
table.plain { border-collapse: collapse; max-width: 100ch; }
table.plain th, table.plain td { text-align: left; vertical-align: top; padding: var(--space-2) var(--space-3) var(--space-2) 0; border-bottom: var(--border-width) solid var(--color-border-subtle); }
@media (max-width: 860px) {
  .shell { grid-template-columns: minmax(0, 1fr); }
  nav.side { position: static; height: auto; border-right: 0; border-bottom: var(--border-width) solid var(--color-border-subtle); }
  main { padding: var(--space-4); }
  dl.walk { grid-template-columns: minmax(0, 1fr); gap: var(--space-1); }
  dl.walk dd { margin-bottom: var(--space-2); }
}
`;

/** One state's pictures: for each size, before and after side by side in each theme, where there is a before. */
function statePictures(gallery, [key, title, said]) {
  const sizes = [];
  let n = 0;
  for (const [size, sizeSaid] of SIZES) {
    const shots = [];
    for (const theme of THEMES) {
      const file = `${key}-${theme}-${size}.png`;
      for (const kind of ["before", "after"]) {
        if (!gallery[kind].has(file)) continue;
        const p = gallery.picture([kind], file);
        n++;
        shots.push(
          `<a class="shot" href="${p.src}" data-key="${esc(key)}" data-size="${size}" data-theme="${theme}" data-kind="${kind}" data-title="${esc(title)}"><img loading="lazy" src="${p.src}" width="${p.w}" height="${p.h}" alt="${esc(`${title}: ${kind}, ${theme}, ${size}`)}"><span class="tag"><b>${kind === "before" ? "Before" : "After"}</b> · ${theme}</span></a>`,
        );
      }
    }
    if (shots.length) sizes.push(`<div class="size"><div class="name">${esc(sizeSaid)}</div><div class="shots${size === "390x800" ? " narrow" : ""}">${shots.join("")}</div></div>`);
  }
  if (!n) return { n, html: "" };
  return { n, html: `<div class="state" id="pic-${esc(key)}"><h5>${esc(title)}</h5>${said ? `<p>${esc(said)}</p>` : ""}${sizes.join("")}</div>` };
}

function pictures(gallery, section) {
  const places = gallery?.data.sections?.[section.id];
  if (!places?.length) return "";
  let n = 0;
  const html = places
    .map((place) => {
      const states = place.states.map((state) => statePictures(gallery, state)).filter((s) => s.n);
      n += states.reduce((sum, s) => sum + s.n, 0);
      return states.length ? `<div class="place"><h4>${esc(place.title)}</h4>${place.lede ? `<p class="muted">${esc(place.lede)}</p>` : ""}${states.map((s) => s.html).join("")}</div>` : "";
    })
    .join("");
  return n ? `<details class="pictures" id="${section.id}-pictures"><summary>Pictures: before and after, both themes, four sizes (${n})</summary>${html}</details>` : "";
}

function sceneCard(scene, live, command) {
  const controls = live
    ? `<div class="row"><span class="label">Theme</span><span class="segments" role="radiogroup" aria-label="Theme of the scene's page">${THEMES.map((t, i) => `<label><input type="radio" name="theme-${scene.id}" value="${t}"${i ? "" : " checked"}>${t === "light" ? "Light" : "Dark"}</label>`).join("")}</span>
<a class="button primary" data-open="app" href="/scene/${scene.id}/open?theme=light" target="scene-${scene.id}">Open the scene</a>
<a class="button quiet" data-open="browser" href="/scene/${scene.id}/open?theme=light&amp;as=browser" target="scene-${scene.id}-browser">Open as a browser page</a>
<span class="badge" data-status>Not started</span></div>
<div class="row"><span class="label">Make it happen</span>${(scene.steps ?? []).map((s) => `<button type="button" data-step="${s.id}">${esc(s.label)}</button>`).join("")}</div>
<div class="row"><span class="label">Scene</span><button type="button" class="quiet" data-reset>Start over</button><span class="muted">Ends this scene's engine and begins it again. An open page of it reloads onto the new one.</span></div>
<ol class="log" data-log aria-live="polite"></ol>`
    : `<p class="muted">A live scene. Start the demo (<code>${esc(command)}</code>) and open it there. Its steps: ${(scene.steps ?? []).map((s) => `“${esc(s.label)}”`).join(", ")}.</p>`;
  return `<article class="card scene" id="${scene.id}" data-scene="${scene.id}">
<h4>${esc(scene.title)}</h4>
<p>${esc(scene.says)}</p>
<p><span class="muted">Where to look:</span> ${esc(scene.where)}</p>
<ol class="tries">${scene.tries.map((t) => `<li>${esc(t)}</li>`).join("")}</ol>
${controls}
</article>`;
}

function caseCard(one, live, command) {
  return `<article class="card case" id="${one.id}" data-case="${one.id}">
<h4>${esc(one.title)}</h4>
${
  live
    ? `<div class="row"><button type="button" data-run>${one.kind === "held" ? "Run the tests" : "Run the case"}</button><span class="muted">${one.kind === "held" ? "It runs the repository's own tests for this behaviour in a process of its own, and takes about two minutes. What is shown is which of them passed." : "It runs a rehearsal in a process of its own and takes up to a minute. What is shown is what the rehearsal engine answered, as text."}</span></div><pre data-out hidden></pre>`
    : `<p class="muted">Run from the live demo (<code>${esc(command)}</code>): ${one.kind === "held" ? "it runs the tests that hold this behaviour and says which passed." : "the rehearsal engine's own answer is shown as text."}</p>`
}
</article>`;
}

const SCRIPT = `
const $ = (sel, at = document) => at.querySelector(sel);
const $$ = (sel, at = document) => [...at.querySelectorAll(sel)];
// ---- the hub's own theme ----
const THEME = "team-demo.theme";
const themed = (t) => { if (t === "system") delete document.documentElement.dataset.theme; else document.documentElement.dataset.theme = t; };
try { themed(localStorage.getItem(THEME) || "system"); } catch {}
for (const input of $$('input[name="hub-theme"]')) {
  try { input.checked = input.value === (localStorage.getItem(THEME) || "system"); } catch {}
  input.addEventListener("change", () => { themed(input.value); try { localStorage.setItem(THEME, input.value); } catch {} });
}
// ---- the pictures: one at its own size, with its counterparts a press away ----
const viewer = $("dialog.viewer");
let at = null;
const counterpart = (change) => at && $(\`a.shot[data-key="\${CSS.escape(at.dataset.key)}"][data-size="\${change.size ?? at.dataset.size}"][data-theme="\${change.theme ?? at.dataset.theme}"][data-kind="\${change.kind ?? at.dataset.kind}"]\`);
function show(shot) {
  at = shot;
  $(".stage img", viewer).src = shot.getAttribute("href");
  $(".title", viewer).textContent = \`\${shot.dataset.title} · \${shot.dataset.kind === "before" ? "Before (main)" : "After"} · \${shot.dataset.theme} · \${shot.dataset.size.replace("x", " × ")}\`;
  for (const b of $$("[data-to]", viewer)) {
    const [what, value] = b.dataset.to.split(":");
    b.disabled = !counterpart({ [what]: value });
    b.setAttribute("aria-pressed", String(at.dataset[what] === value));
    b.classList.toggle("primary", at.dataset[what] === value);
  }
}
document.addEventListener("click", (event) => {
  const shot = event.target.closest?.("a.shot");
  if (!shot || !viewer || event.ctrlKey || event.metaKey || event.shiftKey) return;
  event.preventDefault();
  show(shot);
  if (!viewer.open) viewer.showModal();
});
for (const b of $$("[data-to]", viewer)) b.addEventListener("click", () => { const [what, value] = b.dataset.to.split(":"); const next = counterpart({ [what]: value }); if (next) show(next); });
$("[data-fit]", viewer)?.addEventListener("click", (event) => { const fit = $(".stage", viewer).classList.toggle("fit"); event.currentTarget.textContent = fit ? "Actual size" : "Fit the window"; });
$("[data-close]", viewer)?.addEventListener("click", () => viewer.close());
viewer?.addEventListener("keydown", (event) => {
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  const next = counterpart({ kind: at.dataset.kind === "before" ? "after" : "before" });
  if (next) show(next);
});
// ---- the live scenes ----
if (document.body.dataset.live) {
  const post = async (path) => {
    const res = await fetch(path, { method: "POST" });
    const body = await res.json().catch(() => ({ error: "The demo didn't answer." }));
    if (!res.ok) throw Error(body.error || "The demo refused it.");
    return body;
  };
  const time = (ms) => new Date(ms).toLocaleTimeString();
  const draw = (card, state, failed) => {
    const status = $("[data-status]", card);
    status.textContent = state.open ? "Engine running" : "Not started";
    status.classList.toggle("on", state.open);
    for (const b of $$("[data-step]", card)) b.disabled = !state.can.includes(b.dataset.step);
    const log = $("[data-log]", card);
    log.replaceChildren();
    if (failed) { const li = document.createElement("li"); li.textContent = failed; log.append(li); }
    for (const line of [...state.log].reverse()) {
      const li = document.createElement("li");
      const what = Object.assign(document.createElement("div"), { className: "what", textContent: time(line.at) + " · " + line.label });
      li.append(what);
      if (line.says) li.append(Object.assign(document.createElement("div"), { textContent: line.says }));
      if (line.look) li.append(Object.assign(document.createElement("div"), { className: "muted", textContent: "In the page: " + line.look }));
      if (line.answer) {
        const d = document.createElement("details");
        d.append(Object.assign(document.createElement("summary"), { textContent: "The engine's answer" + (line.tool ? " (" + line.tool + ")" : "") }));
        d.append(Object.assign(document.createElement("pre"), { textContent: line.answer }));
        li.append(d);
      }
      log.append(li);
    }
  };
  const cards = new Map($$("[data-scene]").map((card) => [card.dataset.scene, card]));
  const last = new Map();
  const refresh = async () => {
    const { scenes } = await (await fetch("/state")).json();
    for (const s of scenes) { last.set(s.id, s); if (cards.has(s.id)) draw(cards.get(s.id), s); }
  };
  for (const [id, card] of cards) {
    const links = () => { const theme = $('input[name="theme-' + id + '"]:checked', card).value; for (const a of $$("[data-open]", card)) a.href = "/scene/" + id + "/open?theme=" + theme + (a.dataset.open === "browser" ? "&as=browser" : ""); };
    for (const input of $$('input[name="theme-' + id + '"]', card)) input.addEventListener("change", links);
    for (const a of $$("[data-open]", card)) a.addEventListener("click", () => setTimeout(refresh, 1500));
    const act = async (button, path) => {
      for (const b of $$("button", card)) b.disabled = true;
      try { const state = await post(path); last.set(id, state); draw(card, state); }
      catch (error) { draw(card, last.get(id) ?? { open: false, can: [], log: [] }, String(error.message || error)); }
      finally { $("[data-reset]", card).disabled = false; }
    };
    for (const b of $$("[data-step]", card)) b.addEventListener("click", () => act(b, "/scene/" + id + "/step/" + b.dataset.step));
    $("[data-reset]", card).addEventListener("click", (event) => act(event.currentTarget, "/scene/" + id + "/reset"));
  }
  for (const card of $$("[data-case]")) {
    $("[data-run]", card).addEventListener("click", async (event) => {
      const button = event.currentTarget, out = $("[data-out]", card);
      button.disabled = true; out.hidden = false; out.textContent = "Running the rehearsal…";
      try { out.textContent = (await post("/case/" + card.dataset.case)).text; } catch (error) { out.textContent = String(error.message || error); }
      button.disabled = false;
    });
  }
  $("[data-stop]")?.addEventListener("click", async (event) => {
    const button = event.currentTarget;
    if (!confirm("Stop the demo? Every scene's engine ends, and the open scene pages stop answering.")) return;
    await post("/stop").catch(() => {});
    button.disabled = true;
    $("[data-stopped]").hidden = false;
    for (const b of $$("[data-scene] button, [data-case] button")) b.disabled = true;
  });
  refresh().catch(() => {});
  addEventListener("focus", () => refresh().catch(() => {}));
}
`;

/** The hub. `live`: the demo serves it and its scenes can be opened; null: a plain file. */
export function hubPage({ sections, gallery, root, live, port, notShown = [] }) {
  const command = `node experiments/team-page/demo.mjs${gallery ? " --gallery <this folder>" : ""}`;
  const g = gallery?.data;
  const counts = gallery?.counts;
  const body = sections
    .map((section) => {
      const walk = [
        ["What it is", section.what],
        ["What you see", section.sees],
        ["What stays yours", section.yours],
        ["Off by default", section.off],
      ];
      return `<section class="decision" id="${section.id}">
<h2>${esc(section.title)}</h2>
<p class="source">${esc(section.source)}</p>
<dl class="walk">${walk.map(([dt, dd]) => `<dt>${dt}</dt><dd>${esc(dd)}</dd>`).join("")}</dl>
${section.nopage ? `<div class="notice info"><strong>No page of its own.</strong> ${esc(section.nopage)}</div>` : ""}
${section.scenes?.length ? `<h3>Live scenes</h3>${section.scenes.map((scene) => sceneCard(scene, live, command)).join("")}` : ""}
${section.cases?.length ? `<h3>${section.cases.some((one) => one.kind === "held") ? "Without a page: the tests that hold it" : "Without a page: the engine's answer, as text"}</h3>${section.cases.map((one) => caseCard(one, live, command)).join("")}` : ""}
${pictures(gallery, section)}
</section>`;
    })
    .join("\n");
  const defects = (g?.defects ?? [])
    .map((d) => {
      const all = gallery.defects[d.id] ?? [];
      // A defect the pictures above don't hold a corrected state of brings its own: <defect>-after-fix-<name>.
      const shots = (kind) =>
        all
          .map((p) => ({ p, m: new RegExp(`^(.*?)-${kind}-fix-(.*)-(light|dark)-(\\d+x\\d+)\\.png$`).exec(p.file) }))
          .filter(({ m }) => m)
          .map(
            ({ p, m }) =>
              `<a class="shot" href="${p.src}" data-key="defect-${esc(d.id)}-${esc(m[2])}" data-size="${m[4]}" data-theme="${m[3]}" data-kind="${kind}" data-title="${esc(d.title)}"><img loading="lazy" src="${p.src}" width="${p.w}" height="${p.h}" alt="${esc(d.title)}"><span class="tag"><b>${esc(m[2])}</b> · ${m[3]} · ${m[4]}</span></a>`,
          );
      const [before, after] = [shots("before"), shots("after")];
      return `<div class="state" id="defect-${esc(d.id)}"><h5>${esc(d.title)}</h5><p>${esc(d.said)}</p><p class="muted">Corrected in ${esc(d.commit)}. As it looked before the correction (${before.length})${after.length ? "." : `; the corrected state is “${esc(d.now)}” in the pictures above.`}</p><div class="shots">${before.join("")}</div>${after.length ? `<p class="muted">As it looks now (${after.length}): ${esc(d.now)}</p><div class="shots">${after.join("")}</div>` : ""}</div>`;
    })
    .join("");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Team autonomy: both rounds, one demo</title>
<style>
${tokens(root)}
${STYLE}
</style>
</head>
<body${live ? ' data-live="1"' : ""}>
<div class="shell">
<nav class="side" aria-label="Sections">
<h1>Team autonomy</h1>
<p>Both rounds (#341 and #345), on synthetic data</p>
<ol>
<li><a href="#start">Start here</a></li>
${sections.map((s) => `<li><a href="#${s.id}">${esc(s.title)}</a></li>`).join("\n")}
<li><a href="#not-shown">Not shown, and why</a></li>
${g?.defects?.length ? '<li><a href="#defects">Defects found and corrected</a></li>' : ""}
</ol>
<div class="row"><span class="segments" role="radiogroup" aria-label="Theme of this page">${["system", "light", "dark"].map((t) => `<label><input type="radio" name="hub-theme" value="${t}"${t === "system" ? " checked" : ""}>${t[0].toUpperCase()}${t.slice(1)}</label>`).join("")}</span></div>
${live ? `<div class="row"><button type="button" data-stop>Stop the demo</button></div><p data-stopped hidden>The demo has stopped. Its engines are gone and this page's buttons no longer answer. The pictures stay.</p>` : ""}
</nav>
<main>
<header class="top" id="start">
<h1>Team autonomy: both rounds, one demo</h1>
<p>Every user-facing part of draft pull requests #341 and #345, for a visual review before a merge. Each section below is one of your decisions: a short walkthrough, then the real Team page opened on a made-up project that you can press, then the screenshots, before and after.</p>
<div class="notice info"><strong>Everything here is synthetic.</strong> Each scene has a private engine with an in-memory ledger, a temporary folder and made-up sessions (“Auth”, “Mobile”, “Lead the login work”, “Docs and reviews”). No agent runs, nothing is sent, nothing is spent, and your own ledger, data folder, port ${4321} and clients are never touched. Nothing here is merged or deployed.</div>
${
  live
    ? `<p><strong>How to use it.</strong> “Open the scene” opens the real page in a tab of its own, in the theme you chose. The page is the desktop app's there: forms, dialogs and buttons work against the scene's engine. The step buttons make the sessions' and the engine's part happen while the page is open, and each shows the engine's own answer. “Open as a browser page” opens the same engine as an ordinary paired browser, where the engine refuses what only the desktop app may write. “Start over” begins a scene again.</p>`
    : `<div class="notice warning"><strong>This is the plain file.</strong> The walkthroughs and pictures are all here. For the live scenes start the demo, then open <a href="http://127.0.0.1:${port}/">http://127.0.0.1:${port}/</a>: <code>${esc(command)}</code> in the repository's worktree. See README.md beside this file.</div>`
}
${g ? `<p class="muted">Pictures: ${counts.after} after (the head of #345, ${esc(g.head)}), ${counts.before} before (the page built from main at ${esc(g.base)}, what is deployed), ${counts.defects} of defects as they looked (and, for one found while building this demo, as it looks now). The live scenes serve the page of the demo branch: that head with the demo itself and the one correction listed last under “Defects found and corrected”. Names are &lt;room&gt;-&lt;state&gt;-&lt;theme&gt;-&lt;width&gt;x&lt;height&gt;.png. Press a picture to see it at its own size and switch between before and after, light and dark, and the four sizes.</p>` : `<p class="muted">No picture folder was given (--gallery), so this page has the walkthroughs and scenes only.</p>`}
</header>
${body}
<section class="decision" id="not-shown">
<h2>Not shown, and why</h2>
<table class="plain"><thead><tr><th>What</th><th>Why, and where it is held instead</th></tr></thead><tbody>
${notShown.map(([what, why]) => `<tr><td>${esc(what)}</td><td>${esc(why)}</td></tr>`).join("\n")}
</tbody></table>
</section>
${g?.defects?.length ? `<section class="decision" id="defects"><h2>Defects found and corrected</h2><p class="source">Each was found in the pictures, corrected in its own commit with a test, and is shown here as it looked before.</p>${defects}</section>` : ""}
</main>
</div>
<dialog class="viewer" aria-label="Picture">
<div class="bar"><span class="title"></span>
<button type="button" data-to="kind:before">Before</button><button type="button" data-to="kind:after">After</button>
<button type="button" data-to="theme:light">Light</button><button type="button" data-to="theme:dark">Dark</button>
${SIZES.map(([size]) => `<button type="button" data-to="size:${size}">${size.replace("x", " × ")}</button>`).join("")}
<button type="button" data-fit>Fit the window</button><button type="button" data-close>Close</button></div>
<div class="stage"><img alt=""></div>
</dialog>
<script>
${SCRIPT}
</script>
</body>
</html>
`;
}
