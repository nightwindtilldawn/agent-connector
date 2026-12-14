// The planning board's project controls and decisions, used from the Workbench: write mode, offers, reviews, roles and
// guidelines, then requests, offers, proposals and claims, with what the owner is told before and after each. Run it with
// the matching private preview.mjs --workspace scratch folder, in a fresh preview of its own: it decides, ends and revokes
// the preview's synthetic work, turns a project Off, and can't be repeated or followed by another check in one preview.
//
// Every "browser" is a new in-memory Electron session. No real profile, data folder or agent is read, and no agent is
// started. Requests to /api/v1/operations are answered inside the page and never reach the engine. So are the answers of
// an older engine, a refusal the engine has no reason to give, and a board kept still while another window decides.
const { app, BrowserWindow, nativeTheme } = require("electron");
const { mkdtempSync, readFileSync, writeFileSync } = require("node:fs");
const { basename, join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const scratch = resolve(process.argv[2]);
const profile = mkdtempSync(join(tmpdir(), "ac-wb-parity-"));
app.setPath("userData", profile);
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const W = "/api/v1/working-state/";
const STREAMS = "/api/v1/workbench/workstreams";
const GUIDED = "C:\\synthetic\\guided-only";
// Listed by the preview's own generated Codex records (preview.mjs --workspace).
const HANDOFF = "codex:019b8f3e-7c21-7a40-9d5e-3f6a1c2b4d74";
const AUTHOR = "codex:019b8f3e-7c21-7a40-9d5e-3f6a1c2b4d76";
const check = (ok, label) => {
  if (!ok) throw Error(label);
  console.log("PASS", label);
};

/** Runs in the page before its own code. `start` is what the page's answers are at first (window.__fake changes it). */
const fixture = (start) => `
  const real = window.fetch;
  const fake = (window.__fake = { posts: [], ...${JSON.stringify(start)} });
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const shape = (board) => {
    if (fake.board === "older") return { schema: board.schema, at: board.at, tasks: [], counts: board.counts, projects: board.projects.map(({ project, mode }) => ({ project, mode })) };
    if (fake.board === "settings") return { ...board, tasks: [], designations: [] };
    if (fake.board === "nothing") return { ...board, tasks: [], designations: [], projects: [] };
    if (fake.board === "contextless") return { ...board, tasks: board.tasks.map(({ context, ...t }) => t) };
    return board;
  };
  window.fetch = async (...args) => {
    const url = String(args[0]);
    const post = args[1]?.method === "POST";
    if (url.startsWith("/api/v1/operations")) return post ? json({ error: "Not part of this check." }, 403) : json({ canApprove: false, open: [], closed: [] });
    if (post && url.startsWith("${W}")) {
      fake.posts.push({ url, body: JSON.parse(args[1].body) });
      if (fake.refuse) return json({ error: fake.refuse }, 409);
    }
    if (!post && url.startsWith("${W}guidelines")) {
      if (fake.guidelines === "older") return json({}, 404);
      if (fake.guidelines === "failing") return json({}, 503);
      if (fake.guided) {
        const version = { version: 1, createdAt: 1, firstServedAt: null, lastServedAt: null };
        const view = { schema: "guidelines/1", project: fake.guided, current: { ...version, text: "Kept advice." }, versions: [{ version: 1, createdAt: 1, length: 12 }] };
        if (url.includes("project=")) return new URL(url, location.href).searchParams.get("project") === fake.guided ? json(view) : real(...args);
        return json({ schema: "guidelines/1", projects: [{ ...version, project: fake.guided, length: 12 }] });
      }
    }
    if (!post && url.startsWith("${W}board")) {
      if (fake.hold && fake.last) return json(shape(fake.last));
      const answer = await real(...args);
      if (!answer.ok) return answer;
      fake.last = await answer.json();
      return json(shape(fake.last));
    }
    return real(...args);
  };`;

app
  .whenReady()
  .then(async () => {
    const { repo, data, pids, root } = JSON.parse(readFileSync(join(scratch, "state.json"), "utf8"));
    if (!basename(root).startsWith("ac-teams45-preview-") || data !== join(root, "data") || resolve(repo) !== process.cwd())
      throw Error("Expected the private M4/M5 preview");
    const { appBearer, pairingLink, readServerFile, readWorkbenchKey, runningEngine } = await import(pathToFileURL(join(repo, "app/engine.mjs")).href);
    const engine = await runningEngine(data);
    if (!engine || engine.pid !== pids.engine || engine.port !== 4391) throw Error("Preview changed");
    const origin = "http://127.0.0.1:4391";
    /** The owner's own routes, as another window would use them. Never the operations. */
    const owner = async (path, body) => {
      const authorization = "Bearer " + appBearer(readWorkbenchKey(data), readServerFile(data));
      const r = await fetch(origin + path, {
        method: body ? "POST" : "GET",
        headers: { authorization, "content-type": "application/json" },
        body: body && JSON.stringify(body),
      });
      if (!r.ok) throw Error(path + " " + r.status + " " + (await r.text()).slice(0, 200));
      return r.json();
    };
    const read = () => owner(W + "board?context=workbench");
    const find = async (id) => (await read()).tasks.find((t) => t.id === id);
    const settingsOf = async (project) => (await read()).projects.find((p) => p.project === project);
    const liveRoles = async (project) => (await read()).designations.filter((d) => d.project === project && d.state === "live");
    /** Waits for the engine's own record to say so. */
    const until = async (fn, label) => {
      for (let i = 0; i < 100; i++) {
        if (await fn()) return console.log("PASS engine:", label);
        await pause(100);
      }
      throw Error("engine: " + label);
    };
    const plain = { objective: "Synthetic.", acceptance: ["It is there"] };
    const at = await read();
    if (at.tasks.some((t) => t.id === "w6-tick")) throw Error("This check needs a fresh preview.");
    const S = at.tasks.find((t) => t.id === "sf-rounding").project;
    const D = at.tasks.find((t) => t.id === "ds-links").project;
    await owner(W + "tasks", {
      action: "import",
      file: { schema: "tasks/1", tasks: [{ id: "w6-tick", title: "Synthetic tick", ...plain }, { id: "w6-offer", title: "Ready to be offered", project: D, ...plain }] },
    });
    let ticks = 0;
    /** Has every open page read everything again: a task of no project is edited, which no check looks at. */
    const poke = async () => {
      const { id, objective, acceptance, assignee, dependencies, status, blocker, evidence, project, revision } = await find("w6-tick");
      const task = { id, title: "Synthetic tick " + ++ticks, objective, acceptance, assignee, dependencies, status, blocker, evidence, project };
      await owner(W + "tasks", { action: "update", task, expectedRevision: revision });
    };

    let problems = 0;
    async function browser(name, start = {}, ready = () => !!document.querySelector(".workspaceRoot .wb")) {
      const preload = join(profile, name + ".js");
      writeFileSync(preload, fixture(start));
      const win = new BrowserWindow({
        ...{ show: false, width: 1420, height: 900 },
        webPreferences: { sandbox: true, backgroundThrottling: false, partition: name, preload, contextIsolation: false },
      });
      const web = win.webContents;
      web.on("console-message", (e) => {
        // A refusal the check asks for is logged by the browser itself.
        if (e.level !== "error" || e.message.startsWith("Failed to load resource")) return;
        problems++;
        console.log(name, e.message.slice(0, 200));
      });
      const c = (fn, ...args) => web.executeJavaScript("(" + fn.toString() + ")(..." + JSON.stringify(args) + ")");
      const capture = async (file) => {
        web.invalidate();
        await pause(140);
        await web.capturePage();
        await pause(120);
        writeFileSync(join(scratch, file + ".png"), (await web.capturePage()).toPNG());
      };
      const wait = async (fn, label, ...args) => {
        for (let i = 0; i < 120; i++) {
          if (await c(fn, ...args)) return console.log("PASS", name + ": " + label);
          await pause(100);
        }
        console.log(await c(() => (document.querySelector("dialog[open]") ?? document.querySelector(".inspection") ?? document.body).innerText.slice(0, 1200)));
        await capture("error-" + name);
        throw Error(name + ": " + label);
      };
      const click = async (selector, text = "", label) => {
        const hit = await c(
          (s, t, l) => {
            const el = [...document.querySelectorAll(s)].find((e) => e.innerText.includes(t) && (l === null || e.getAttribute("aria-label") === l));
            el?.focus();
            el?.click();
            return !!el && !el.disabled;
          },
          ...[selector, text, label ?? null],
        );
        if (!hit) throw Error(name + ": " + selector + " " + (label ?? text));
        await pause(170);
      };
      /** Types in a field, or chooses in a list. */
      const choose = async (selector, value) => {
        await c(
          (s, v) => {
            const el = document.querySelector(s);
            const type = { SELECT: HTMLSelectElement, TEXTAREA: HTMLTextAreaElement }[el.tagName] ?? HTMLInputElement;
            Object.getOwnPropertyDescriptor(type.prototype, "value").set.call(el, v);
            el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
          },
          selector,
          value,
        );
        await pause(170);
      };
      const fake = (change) => c((x) => void Object.assign(window.__fake, x), change);
      const posts = () => c(() => window.__fake.posts.length);
      const project = (title) => click(".projectNav>.line button[title]", title);
      await win.loadURL(await pairingLink(engine, readWorkbenchKey(data)));
      await wait(() => !!document.querySelector(".topbar"), "signed in");
      const load = (to = "/?view=workspace") => win.loadURL(origin + to);
      await load();
      await wait(ready, "the page is read");
      return { win, c, wait, click, choose, capture, fake, posts, project, load };
    }
    const closed = () => !document.querySelector("dialog[open]");
    const says = (text) => !!document.querySelector("dialog[open]")?.innerText.includes(text);
    const pageSays = (text) => !!document.querySelector(".workspaceRoot")?.innerText.includes(text);
    const detailsSay = (text) => !!document.querySelector(".inspection")?.innerText.includes(text);
    const changeSays = (text) => !!document.querySelector("[data-mode-change]")?.innerText.includes(text);
    /** A project setting's picker by its label: its value, or whether it is disabled, missing or has the focus. */
    const picker = (label, what = "value") => {
      const el = [...document.querySelectorAll(".inspection .board-project")].find((x) => x.firstChild.textContent.trim() === label)?.querySelector("select");
      return what === "missing" ? !el : what === "focused" ? document.activeElement === el : el[what];
    };
    const advice = () => document.querySelector(".inspection .board-guidelines textarea")?.value ?? null;

    nativeTheme.themeSource = "light";
    const a = await browser("parity");
    const { c, wait, click, choose, capture, fake, posts, project } = a;
    const set = async (label, value) => {
      await c(
        (l, v) => {
          const el = [...document.querySelectorAll(".inspection .board-project")].find((x) => x.firstChild.textContent.trim() === l).querySelector("select");
          el.focus();
          el.value = v;
          el.dispatchEvent(new Event("change", { bubbles: true }));
        },
        ...[label, value],
      );
      await pause(170);
    };
    const openTask = async (id, title) => {
      await choose(".search input", id);
      await wait((x) => [...document.querySelectorAll(".navScroll .wb-btn")].some((e) => e.innerText.includes(x)), id + " is found", title);
      await click(".navScroll .wb-btn", title);
      await wait((x) => !!document.querySelector(".inspection .idLine")?.innerText.includes(x), id + " is open", id + " · Rev");
    };
    const decisions = async () => {
      await click(".inspection button", "Board decisions");
      await wait(() => !!document.querySelector("dialog[open] .board-card"), "its board decisions are open");
    };
    const press = (text) => click("dialog[open] button", text);
    const close = () => click('dialog[open] [aria-label="Close"]');

    // ---- write mode: nothing is changed by choosing, and what it ends is said first ----
    const counts = await read();
    const own = counts.tasks.filter((t) => t.project === S && t.claim?.basis === "allow-corroborated");
    check(own.length === 2 && own.filter((t) => t.proposal).length === 1, "the preview has two claims that took effect by themselves, one with a proposal");
    check((await posts()) === 0, "nothing is sent on load");
    await project("storefront");
    await wait(detailsSay, "a project's settings are in the inspector", "Project settings");
    check((await c(picker, "Agent claims")) === "allow" && (await c(detailsSay, "takes effect at once")), "with what the present mode means");
    await set("Agent claims", "ask");
    await wait(changeSays, "what would end is said before anything is changed", "2 live claims that took effect without your approval end.");
    check(await c(changeSays, "1 completion proposal on them can’t be confirmed any more."), "the waiting proposal too");
    check((await posts()) === 0 && (await settingsOf(S)).mode === "allow", "and nothing was sent");
    await capture("parity-mode");
    await click("[data-mode-change] button", "Keep Allow");
    check(!(await c(() => !!document.querySelector("[data-mode-change]"))) && (await c(picker, "Agent claims", "focused")), "keeping it puts the keyboard back on the setting");
    await set("Agent claims", "off");
    await wait(changeSays, "Off names the roles that end", "2 roles end, with any review under way.");
    check(await c(changeSays, "Turning agents on again doesn’t bring roles back."), "for good");
    await fake({ refuse: "The engine refused this, for the check." });
    await click("[data-mode-change] button", "Change to Off");
    await wait(pageSays, "a refusal is shown in the engine's words", "The engine refused this, for the check.");
    check((await c(changeSays, "Not changed yet")) && (await settingsOf(S)).mode === "allow", "and the change still waits, unmade");
    await fake({ refuse: null });
    await click("[data-mode-change] button", "Keep Allow");

    // ---- offers and reviews ----
    const led = counts.tasks.filter((t) => t.project === S).flatMap((t) => t.offers.filter((o) => o.from !== "owner")).length;
    check(led === 2 && (await c(detailsSay, "ends the 2 open offers such a session made")), "what returning offers to the owner ends is said beside the setting");
    await project("docs-site");
    await wait(detailsSay, "another project's settings", "Guidelines for agents in");
    await set("reviews count from", "routing");
    await until(async () => (await settingsOf(D)).reviewTrust === "routing", "whose reviews count is changed");
    await set("reviews count from", "corroborated");
    await set("reviewed by", "integration");
    await until(async () => (({ reviewTrust, reviewSeparation }) => reviewTrust === "corroborated" && reviewSeparation === "integration")(await settingsOf(D)), "and how separate a reviewer is");
    await set("reviewed by", "session");
    await set("done needs", "owner");
    await until(async () => (({ acceptance, reviewSeparation }) => acceptance === "owner" && reviewSeparation === "session")(await settingsOf(D)), "and what done needs");
    await set("done needs", "owner-after-review");
    await until(async () => (await settingsOf(D)).acceptance === "owner-after-review", "and back");
    await project("legacy-importer");
    await wait(detailsSay, "a project that is Off says why the rest can't be changed", "set Ask or Allow to change the rest");
    check((await c(picker, "offers by", "disabled")) && (await c(picker, "done needs", "disabled")) && !(await c(picker, "Agent claims", "disabled")), "its other settings are disabled");
    check(!(await c(() => !!document.querySelector(".inspection .board-role-form"))), "and no role can be given there");

    // ---- roles ----
    const roleForm = (n) => ".inspection .board-role-form label:nth-of-type(" + n + ") ";
    await project("storefront");
    await click(".inspection .board-roles > summary");
    await choose(roleForm(3) + "select", "leader");
    await wait(detailsSay, "giving an exclusive role names the one it ends", "This ends: Leader, held by");
    await project("docs-site");
    await click(".inspection .board-roles > summary");
    await wait((key) => !!document.querySelector('.inspection .board-role-form optgroup option[value="' + key + '"]'), "the picker lists the project's sessions", HANDOFF);
    await choose(roleForm(2) + "input", "codex:nobody");
    await choose(roleForm(3) + "select", "reviewer");
    await click(".inspection .board-role-form button", "Give role");
    await wait(pageSays, "a session that isn't listed is refused", "That session isn't listed by its agent now");
    const before = (await liveRoles(D)).length;
    await choose(roleForm(1) + "select", HANDOFF);
    await capture("parity-roles");
    await click(".inspection .board-role-form button", "Give role");
    await until(async () => (await liveRoles(D)).some((d) => d.session === HANDOFF), "a role is given");
    const roleRow = (name) => [...document.querySelectorAll(".inspection .board-roles > ul > li")].some((li) => li.innerText.includes(name));
    await wait(roleRow, "and listed", "Synthetic handoff");
    await c(() => [...document.querySelectorAll(".inspection .board-roles > ul > li")].find((li) => li.innerText.includes("Synthetic handoff")).querySelector("button").click());
    await until(async () => (await liveRoles(D)).length === before && !(await liveRoles(D)).some((d) => d.session === HANDOFF), "and removed");
    await wait(detailsSay, "it stays readable", "Earlier roles (");

    // ---- guidelines: a draft outlasts other views, and is never saved over a newer version ----
    await click(".inspection .board-guidelines > summary");
    await wait(() => !!document.querySelector(".inspection .board-guidelines textarea"), "the guidelines open in the same inspector");
    await choose(".inspection .board-guidelines textarea", "First words.");
    await project("storefront");
    await project("docs-site");
    await wait((t) => document.querySelector(".inspection .board-guidelines textarea")?.value === t, "unsaved text outlasts a look at another project", "First words.");
    await click('.topbar [aria-label="Planning board"]');
    await wait((t) => [...document.querySelectorAll(".board .board-guidelines textarea")].some((e) => e.value === t), "and is in the planning board's editor", "First words.");
    await c(() => history.back());
    await wait(() => !!document.querySelector(".workspaceRoot .wb") && location.search.includes("view=workspace"), "Back returns to the Workbench");
    await project("docs-site");
    await wait((t) => document.querySelector(".inspection .board-guidelines textarea")?.value === t, "with the text", "First words.");
    const guidelinesOf = async (p) => (await owner(W + "guidelines?" + new URLSearchParams({ project: p }))).current;
    check((await guidelinesOf(D)) === null, "nothing was saved meanwhile");
    await click(".inspection .board-guidelines button", "Save");
    await until(async () => (await guidelinesOf(D))?.text === "First words.", "version 1 is saved");
    await wait(() => document.querySelector(".inspection")?.innerText.includes("Guidelines · v1") === true, "and shown");
    await choose(".inspection .board-guidelines textarea", "My second thoughts.");
    await owner(W + "guidelines", { project: D, text: "Saved in another window.", expectedVersion: 1 });
    await wait(detailsSay, "a version saved elsewhere is said", "These guidelines were saved again since you started editing");
    const canSave = () => [...document.querySelectorAll(".inspection .board-guidelines button")].some((b) => b.innerText === "Save" && !b.disabled);
    check(!(await c(canSave)) && (await c(advice)) === "My second thoughts.", "the text stays, and can't be saved over it");
    await capture("parity-guidelines-stale");
    await project("storefront");
    await project("docs-site");
    await wait(detailsSay, "that is still so after a look elsewhere", "These guidelines were saved again since you started editing");
    check((await c(advice)) === "My second thoughts." && !(await c(canSave)), "with the text");
    const refusal = await owner(W + "guidelines", { project: D, text: "Late.", expectedVersion: 1 }).then(
      () => "",
      (e) => e.message,
    );
    check(refusal.includes(" 409 ") && (await guidelinesOf(D)).version === 2, "the engine refuses a save from the older version as well");
    await click(".inspection .board-guidelines button", "Discard my text and load the latest");
    await wait((t) => document.querySelector(".inspection .board-guidelines textarea")?.value === t, "the owner's choice loads the latest", "Saved in another window.");
    await fake({ guidelines: "failing" });
    await poke();
    await wait(detailsSay, "guidelines that can't be read are an error", "Couldn’t load the guidelines");
    await fake({ guidelines: null });
    await poke();
    await wait(() => !document.querySelector(".inspection").innerText.includes("Couldn’t load the guidelines"), "which goes once they can");

    // ---- offers: held ones, and the owner's own ----
    await openTask("sf-email", "Send an order-confirmation email");
    await decisions();
    await press("Decline");
    await until(async () => (({ offers, endedOffers }) => !offers.length && endedOffers[0].state === "declined")(await find("sf-email")), "a held first contact is declined");
    await wait(closed, "and the dialog closes");
    await openTask("sf-shipping", "Refresh the shipping-rate table");
    await decisions();
    await press("Let this offer through");
    await wait(says, "an offer whose maker isn't running is refused where it was decided", "maker ineligible");
    await close();
    await openTask("w6-offer", "Ready to be offered");
    await decisions();
    await click("dialog[open] summary", "Offer this task to a session");
    await choose("dialog[open] .board-role-form input", "claude:00000000-0000-4000-8000-000000000099");
    await click("dialog[open] .board-role-form button", "Offer");
    await wait(says, "an offer to a session that isn't running is refused", "isn't listed by its agent now");
    check((await find("w6-offer")).offers.length === 0, "and reserves nothing");
    await choose("dialog[open] .board-role-form select", AUTHOR);
    await capture("parity-offer");
    await click("dialog[open] .board-role-form button", "Offer");
    await until(async () => (await find("w6-offer")).reservedFor === AUTHOR, "a Ready task is offered from the Workbench");
    await wait(detailsSay, "the reservation is shown", "Pending reservation");
    await decisions();
    await press("Withdraw offer");
    await until(async () => (({ reservedFor, endedOffers }) => reservedFor === null && endedOffers[0].state === "withdrawn")(await find("w6-offer")), "and withdrawn");

    // ---- a claim request, a claim and its record ----
    await openTask("ds-glossary", "Add a glossary");
    await decisions();
    await press("Approve this claim");
    await until(async () => (({ claim }) => claim?.holder === HANDOFF && claim.basis === "owner-approved")(await find("ds-glossary")), "a claim request is approved");
    await wait(() => document.querySelector(".inspection .owner")?.innerText.includes("Claim holder") === true, "its holder is shown");
    await decisions();
    await press("Revoke claim");
    await until(async () => (({ claim, endedClaims }) => claim === null && endedClaims[0].state === "revoked")(await find("ds-glossary")), "a claim is revoked");
    await wait(closed, "and the dialog closes");
    await decisions();
    check(await c(says, "Earlier claims (1)"), "the ended claim stays readable");
    await close();
    await openTask("sf-returns-doc", "Support documentation");
    await click(".inspection button", "Board record");
    await wait(says, "a finished task's record keeps its claim", "Earlier claims (1)");
    check(await c(() => !/Confirm done|Revoke claim|Offer this task/.test(document.querySelector("dialog[open]").innerText)), "with nothing to decide");
    await close();

    // ---- proposals: what confirming needs, a decision that came too late, declining ----
    await openTask("ds-links", "Fix broken links in the install guide");
    await decisions();
    const button = (text) => [...document.querySelectorAll("dialog[open] button")].find((b) => b.innerText === text)?.disabled;
    check((await c(button, "Confirm done")) === true && (await c(says, "Confirming needs an approving review")), "Confirm is disabled, with the missing requirement");
    await fake({ hold: true });
    await owner(W + "proposals", { action: "decline", proposal: (await find("ds-links")).proposal.id });
    await press("Decline");
    await wait(says, "a decision another window made first is refused, and said", "Not applied (declined) · proposal declined");
    await capture("parity-too-late");
    await fake({ hold: false });
    await close();
    await poke();
    await wait(() => !document.querySelector(".inspection .reviewReport"), "the page then shows the proposal gone");
    check(await c(detailsSay, "Historical verdicts"), "its reviews stay in the history");
    await openTask("ds-faq", "Write the FAQ");
    await decisions();
    await press("Decline");
    await until(async () => (({ proposal, claim }) => proposal === null && !!claim)(await find("ds-faq")), "a proposal is declined, and its claim goes on");

    // ---- a decision on archived work ----
    const stream = async (body) => owner(STREAMS, { ...body, expectedRevision: (await owner(STREAMS)).revision });
    const { workstream } = await stream({ action: "create", project: S, name: "Closed work" });
    const rounding = await find("sf-rounding");
    const placed = { project: S, id: rounding.id, createdAt: rounding.createdAt, expectedTaskRevision: rounding.revision };
    await stream({ action: "place-tasks", tasks: [placed], workstream });
    await stream({ action: "archive", workstream });
    await choose(".search input", "");
    await click(".attentionList > summary");
    await click(".attentionList .wb-btn", rounding.title);
    await wait(() => document.querySelector(".titleLine")?.innerText.includes("Archived") === true, "a decision on archived work is under Task decisions");
    await decisions();
    check((await c(button, "Confirm done")) === false && (await c(says, "Reviews of this proposal")), "with its report and reviews");
    await capture("parity-archived");
    await press("Confirm done");
    await until(async () => (await find("sf-rounding")).status === "done", "and is confirmed");
    await wait(detailsSay, "the confirmed report stays", "Confirmed completion");

    // ---- who may offer ----
    await project("storefront");
    check((await c(picker, "offers by")) === "designated", "a designated session may offer here");
    await set("offers by", "owner");
    await until(async () => (await settingsOf(S)).offers === "owner", "offers are returned to the owner");
    await wait(() => !document.querySelector(".inspection").innerText.includes("Returning offers to you alone"), "and nothing more is said of returning them");

    // ---- dark, then narrow ----
    nativeTheme.themeSource = "dark";
    await project("docs-site");
    await set("Agent claims", "allow");
    await capture("parity-project-dark");
    await click("[data-mode-change] button", "Keep Ask");
    a.win.setContentSize(680, 800);
    await pause(650);
    await click('[aria-label="Open navigation"]');
    await project("docs-site");
    await click('[aria-label="Open inspector"]');
    await click(".inspection .board-roles > summary");
    if ((await c(advice)) === null) await click(".inspection .board-guidelines > summary");
    await wait(() => !!document.querySelector(".inspection .board-guidelines textarea"), "the controls are in the narrow inspector");
    check(await c(() => ((e) => e.scrollWidth <= e.clientWidth)(document.querySelector(".inspection .detailScroll"))), "and fit its width");
    await set("Agent claims", "allow");
    await fake({ refuse: "The engine refused this, for the check." });
    await click("[data-mode-change] button", "Change to Allow");
    await wait(() => document.querySelector(".inspection .inspectorNotice")?.innerText.includes("The engine refused this") === true, "a refusal is shown above them, where the page's notice is covered");
    await capture("parity-narrow-dark");
    nativeTheme.themeSource = "light";
    await capture("parity-narrow-light");
    await fake({ refuse: null });
    await click("[data-mode-change] button", "Keep Ask");
    a.win.setContentSize(1420, 900);
    await pause(650);

    // ---- Off, made after its effects were read, and on again ----
    await project("docs-site");
    const ending = (await read()).tasks.filter((t) => t.project === D && t.claim).length;
    await set("Agent claims", "off");
    await wait(changeSays, "the effects name what the engine has now", ending + " live claims end.");
    await click("[data-mode-change] button", "Change to Off");
    await until(async () => (await settingsOf(D)).mode === "off", "agents are Off");
    await until(async () => !(await liveRoles(D)).length && !(await read()).tasks.some((t) => t.project === D && (t.claim || t.offers.length || t.requests.length)), "what was named has ended");
    await wait(() => !document.querySelector("[data-mode-change]"), "and the note goes");
    check(await c(picker, "Agent claims", "focused"), "the keyboard stays on the setting");
    await set("Agent claims", "ask");
    await wait(changeSays, "turning agents on says the roles don't come back", "Roles that ended here don’t come back");
    await click("[data-mode-change] button", "Change to Ask");
    await until(async () => (await settingsOf(D)).mode === "ask" && !(await liveRoles(D)).length, "and they don't");

    // ---- reload, and the planning board as before ----
    await a.load();
    await wait(() => !!document.querySelector(".workspaceRoot .wb"), "a reload keeps the Workbench");
    await project("docs-site");
    await wait(() => document.querySelector(".inspection .board-project select")?.value === "ask", "with the setting as saved");
    await click(".inspection button", "Manage on planning board");
    await wait(() => !!document.querySelector(".board-columns") && document.querySelectorAll(".board .board-projects > label").length >= 3, "the planning board is still one click away, with its settings");
    check(await c(() => location.search.includes("view=board")), "at its own link");
    await c(() => history.back());
    await wait(() => !!document.querySelector(".workspaceRoot .wb"), "and Back returns");

    // ---- older engines, and projects without a task ----
    const older = await browser("older", { board: "older", guidelines: "older" });
    await older.project("storefront");
    await older.wait(detailsSay, "an engine from before roles says what it needs", "Restart Agent Connector to give roles");
    check(await older.c(detailsSay, "Restart Agent Connector to write guidelines"), "and for guidelines");
    check((await older.c(picker, "offers by", "missing")) && (await older.c(picker, "done needs", "missing")), "settings it doesn't keep aren't offered");
    check((await older.c(picker, "Agent claims")) === "allow", "its own setting is");
    await older.capture("parity-older");
    const contextless = await browser("contextless", { board: "contextless" }, () => document.querySelector("main.workspaceRoot")?.innerText.includes("does not provide task context") === true);
    await contextless.click("main.workspaceRoot button", "Planning board");
    await contextless.wait(() => !!document.querySelector(".board-columns"), "an engine without task context leaves the planning board");
    const settings = await browser("settings", { board: "settings" });
    await settings.project("legacy-importer");
    await settings.wait(detailsSay, "a project with settings and no task can be managed", "Project settings");
    const guided = await browser("guided", { board: "nothing", guided: GUIDED });
    await guided.project("guided-only");
    await guided.wait(detailsSay, "so can one that only has guidelines", "Kept advice.");
    check(problems === 0, "no page logged an error");
  })
  .then(
    () => app.exit(0),
    (e) => {
      console.error(e.message.replace(/pair=[^ ]+/g, "pair=..."));
      app.exit(1);
    },
  );
