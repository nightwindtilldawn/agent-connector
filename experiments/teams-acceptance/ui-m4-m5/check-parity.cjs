// Workbench project controls and decisions: write mode, offers, reviews, roles and
// guidelines, then requests, offers, proposals and claims, with what the owner is told before and after each. Run it with
// the matching private preview.mjs --workspace scratch folder, in a fresh preview of its own: it decides, ends and revokes
// the preview's synthetic work, turns a project Off, and can't be repeated or followed by another check in one preview.
//
// Every "browser" is a new in-memory Electron session. No real profile, data folder or agent is read, and no agent is
// started. Requests to /api/v1/operations are answered inside the page and never reach the engine. So are the answers of
// an older engine, a refusal the engine has no reason to give, and a board kept still while another window decides.
//
// The preview's sessions are files, not running agents. The engine gives such a session no role, offer or claim, and
// that is what this checks of it. What the page shows when one succeeds is checked in the browser named "synthetic": its
// answers are made up in the page, its PASS lines start with that name, and they say nothing of the engine. Roles,
// claims and reservations that are removed, revoked or withdrawn are the seeded ones, in the engine. The reservation is
// made anew by offer.mjs, through the engine's own modules, because housekeeping ends one within a minute: that wait
// makes the run up to a minute longer.
const { execFileSync } = require("node:child_process");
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
// Listed by the preview's own generated Codex records (preview.mjs --workspace). Neither is open in Codex.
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
  // fake.made, in the "synthetic" browser only: successes the engine would give a running session. Nothing is sent to it.
  const opened = Date.now();
  const later = opened + 24 * 60 * 60_000;
  const make = (body) => {
    if (body.action === "designate") {
      fake.made.role = body;
      return { state: "live", designation: "synthetic-role", replaced: [] };
    }
    if (body.action === "offer") {
      fake.made.offer = body;
      return { state: "pending", offer: "synthetic-offer" };
    }
    if (body.action === "approve" && body.request === "synthetic-request") {
      fake.made.claimed = true;
      return { state: "approved", claim: "synthetic-claim" };
    }
    return null;
  };
  const withMade = (board) => {
    const { role, offer, requested, claimed } = fake.made;
    const tasks = board.tasks.map((t) => {
      if (t.id !== offer?.task) return t;
      const held = { task: t.id, trust: "routing", offer: "synthetic-offer" };
      if (claimed)
        return { ...t, column: "in_progress", claim: { ...held, id: "synthetic-claim", holder: offer.session, basis: "owner-approved", state: "active", progress: "in_progress", blocker: null, blockedOn: null, acquiredAt: opened, lapsesAt: later } };
      return {
        ...t,
        offers: [{ id: "synthetic-offer", task: t.id, revision: offer.revision, to: offer.session, from: "owner", state: "pending", reason: null, createdAt: opened, heldUntil: null, pendingAt: opened, expiresAt: later, endedAt: null, claim: null }],
        reservedFor: offer.session,
        requests: requested ? [{ ...held, id: "synthetic-request", session: offer.session, revision: offer.revision, createdAt: opened, expiresAt: later }] : [],
      };
    });
    const given = role && { id: "synthetic-role", project: role.project, session: role.session, role: role.role, label: board.roles.find((r) => r.id === role.role).label, actions: [{ action: "review", requires: "routing", usable: null }], state: "live", reason: null, createdAt: opened, endedAt: null, lastSeenAt: null, lastTrust: null };
    return { ...board, tasks, designations: [...board.designations, ...(given ? [given] : [])] };
  };
  const shape = (board) => {
    if (fake.made) return withMade(board);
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
      const body = JSON.parse(args[1].body);
      fake.posts.push({ url, body });
      if (fake.refuse) return json({ error: fake.refuse }, 409);
      if (fake.made) {
        const result = make(body);
        return result ? json({ ok: true, result }) : json({ error: "Not part of this check." }, 403);
      }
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
    const until = async (fn, label, tries = 100) => {
      for (let i = 0; i < tries; i++) {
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
    /** Reserves sf-cart-cap and ds-glossary again, the second with a claim request, for sessions that aren't running. */
    const reserve = () => {
      const empty = join(root, "empty");
      const homes = Object.fromEntries(["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GROK_HOME", "DSH_HOME", "ANTIGRAVITY_HOME", "GROK_BOT_DIR"].map((k) => [k, empty]));
      const out = execFileSync("node", [join(__dirname, "offer.mjs"), join(root, "seed.json"), "--workspace"], {
        ...{ cwd: repo, encoding: "utf8", windowsHide: true },
        env: { ...process.env, ...homes, AGENT_CONNECTOR_DATA: data },
      });
      const { cart, glossary, request } = JSON.parse(out);
      check(cart === "pending" && glossary === "pending" && request === "pending-approval", "the fixture made two reservations, one with a claim request");
    };
    const reservations = async () => (await Promise.all(["sf-cart-cap", "ds-glossary"].map(find))).flatMap((t) => [...t.offers, ...t.requests]).length;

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
    const changeSays = (text) => !!document.querySelector(".decision-sheet")?.innerText.includes(text);
    /** A project setting's picker by its label: its value, or whether it is disabled, missing or has the focus. */
    const picker = (label, what = "value") => {
      const el = [...document.querySelectorAll(".inspection button.project-row")].find((x) => x.firstChild.textContent.trim() === label);
      return what === "missing" ? !el : what === "focused" ? document.activeElement === el : what === "value" ? el.querySelector("strong").textContent.toLowerCase() : el[what];
    };
    /** The page's last change named this session, and its answer is shown where the owner made it. */
    const answered = (text, session) =>
      window.__fake.posts.at(-1)?.body.session === session && !!(document.querySelector("dialog[open]") ?? document.querySelector(".workspaceRoot"))?.innerText.includes(text);
    const isOffered = (selector, session) => !!document.querySelector(selector + ' option[value="' + session + '"]');
    const roleRow = (name) => [...document.querySelectorAll(".project-assignment")].some((li) => li.innerText.includes(name));
    const roleForm = (n) => ".project-roles .board-role-form .ui-field:nth-of-type(" + n + ") ";
    const paneTops = () => [".rail", ".stage", ".inspection"].map((selector) => document.querySelector(selector).getBoundingClientRect().top).join() +
      (document.querySelector(".workspaceRoot > .pad[role=status]")?.innerText ?? "");
    const localOutcome = (role) => document.querySelectorAll(".project-roles .roleOutcome [role=" + role + "]").length === 1 &&
      !document.querySelector(".inspectorNotice");
    const offerForm = "dialog[open] .board-role-form ";
    /** Whether a button of the open dialog is disabled; undefined when it isn't there. */
    const button = (text) => [...document.querySelectorAll("dialog[open] button")].find((b) => b.innerText === text)?.disabled;
    /** How a page opens a task and decides on it. */
    const tasksOf = ({ wait, click, choose }) => ({
      openTask: async (id, title) => {
        await choose(".search input", id);
        await wait((x) => [...document.querySelectorAll(".navScroll .wb-btn")].some((e) => e.innerText.includes(x)), id + " is found", title);
        await click(".navScroll .wb-btn", title);
        await wait((x) => !!document.querySelector(".inspection .idLine")?.innerText.includes(x), id + " is open", id + " · Rev");
      },
      decisions: async () => {
        await click(".inspection button", "Task decisions");
        await wait(() => !!document.querySelector("dialog[open] .board-card"), "its task decisions are open");
      },
      press: (text) => click("dialog[open] button", text),
      close: () => click('dialog[open] [aria-label="Close"]'),
    });
    const advice = () => document.querySelector(".inspection .board-guidelines textarea")?.value ?? null;

    nativeTheme.themeSource = "light";
    if (process.argv.includes("--suggestions")) {
      await require("./check-suggestions.cjs")({ owner, STREAMS, W, D, find, browser, says, check, nativeTheme, pause });
      check(problems === 0, "no renderer errors");
      return app.exit(0);
    }
    const a = await browser("parity");
    const { c, wait, click, choose, capture, fake, posts, project } = a;
    const set = async (label, value, preview = label === "Agent claims") => {
      await click(".inspection button.project-row",label);
      await click('.decision-sheet input[value="' + value + '"]');
      if (!preview) {
        await click(".decision-sheet button", "Confirm change");
        await wait(() => !document.querySelector(".decision-sheet"),"the policy change succeeded");
      }
    };
    const assign = async (page) => {
      await page.click(".inspection button.project-row","Project roles");
      await page.click(".project-roles .ui-dialog-foot button","Assign role");
    };
    const nested = ".project-roles .decision-sheet .ui-dialog-foot button";
    const give = async (page) => {
      await page.click(nested,"Review assignment");
      await page.click(nested,"Assign role");
    };
    const done = (page) => page.click(".project-roles .ui-dialog-foot button","Done");
    const { openTask, decisions, press, close } = tasksOf(a);

    // ---- write mode: nothing is changed by choosing, and what it ends is said first ----
    const counts = await read();
    const own = counts.tasks.filter((t) => t.project === S && t.claim?.basis === "allow-corroborated");
    check(own.length === 2 && own.filter((t) => t.proposal).length === 1, "the preview has two claims that took effect by themselves, one with a proposal");
    check((await posts()) === 0, "nothing is sent on load");
    await project("storefront");
    await wait(detailsSay, "a project's settings are in the inspector", "Collaboration");
    await wait(detailsSay, "the resting inspector shows the recorded roles", "2 assigned");
    check(await c(() => !document.querySelector(".projectDetails details[open]") && [...document.querySelectorAll(".project-row")].some(e=>e.innerText.includes("Agent claims") && e.querySelector("strong")?.textContent==="Allow")),"saved policies above collapsed editors");
    for (const theme of ["dark","light"]) {
      nativeTheme.themeSource = theme;
      await wait((t) => matchMedia("(prefers-color-scheme: dark)").matches === (t === "dark"), "the inspector follows " + theme, theme);
      await capture("project-overview-" + theme);
    }
    await click(".projectPath summary");
    // A hidden window needs focus emulation for the native Tab sequence and selection.
    a.win.webContents.debugger.attach("1.3");
    await a.win.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    await c(() => document.querySelector(".projectPath summary").focus());
    for (const type of ["keyDown", "keyUp"]) a.win.webContents.sendInputEvent({ type, keyCode: "Tab" });
    await wait((path) => {
      const e = document.querySelector(".projectPath input");
      return e === document.activeElement && e.readOnly && e.value === path && e.selectionEnd - e.selectionStart === path.length;
    }, "the exact project directory is keyboard selectable", S);
    a.win.webContents.debugger.detach();
    await click(".projectPath summary");
    await set("Agent claims", "ask");
    check((await c(picker, "Agent claims")) === "allow" && (await c(changeSays, "takes effect at once")), "with what the present mode means");
    await wait(changeSays, "what would end is said before anything is changed", "2 live claims that took effect without your approval end.");
    check(await c(changeSays, "1 completion proposal on them can’t be confirmed any more."), "the waiting proposal too");
    check((await posts()) === 0 && (await settingsOf(S)).mode === "allow", "and nothing was sent");
    check(await c(() => [...document.querySelectorAll(".project-row")].some(e=>e.innerText.includes("Agent claims") && e.querySelector("strong")?.textContent==="Allow")),"a preview leaves the saved claim mode intact");
    await capture("parity-mode");
    await click(".decision-sheet button", "Cancel");
    check(!(await c(() => !!document.querySelector(".decision-sheet"))) && (await c(picker, "Agent claims", "focused")), "keeping it puts the keyboard back on the setting");
    await set("Agent claims", "off");
    await wait(changeSays, "Off names the roles that end", "2 roles end, with any review under way.");
    check(await c(changeSays, "Turning agents on again doesn’t bring roles back."), "for good");
    await fake({ refuse: "The engine refused this, for the check." });
    await click(".decision-sheet button", "Confirm change");
    await wait(pageSays, "a refusal is shown in the engine's words", "The engine refused this, for the check.");
    check((await c(changeSays, "Current · Allow")) && (await settingsOf(S)).mode === "allow", "and the change still waits, unmade");
    await fake({ refuse: null });
    await click(".decision-sheet button", "Cancel");

    // ---- offers and reviews ----
    const led = counts.tasks.filter((t) => t.project === S).flatMap((t) => t.offers.filter((o) => o.from !== "owner")).length;
    await set("Task offers","owner",true);
    check(led === 2 && (await c(changeSays, "ends the 2 open offers such a session made")), "what returning offers to the owner ends is said beside the setting");
    await click(".decision-sheet button","Cancel");

    // ---- done after a required review: before anything else in that project is changed, removed or revoked ----
    const reviewed = (await find("ds-troubleshooting")).proposal;
    check(
      (await settingsOf(D)).acceptance === "owner-after-review" && reviewed.confirmationNeeds === null && reviewed.reviews.some((r) => r.counts && r.state === "approved"),
      "the docs project requires an approving review, and one proposal has one that counts",
    );
    await openTask("ds-troubleshooting", "Add a troubleshooting page");
    await decisions();
    check((await c(button, "Confirm done")) === false && (await c(says, "Reviews of this proposal")) && (await c(says, "Counts now")), "Confirm is offered, with the review that counts");
    await press("Confirm done");
    await until(
      async () => (({ status, claim, endedClaims }) => status === "done" && claim === null && endedClaims[0].state === "completed")(await find("ds-troubleshooting")),
      "a proposal with the required review is confirmed, and its claim completes",
    );
    await wait(closed, "and the dialog closes");
    await wait(detailsSay, "the confirmed report and its reviews stay", "Confirmed completion");

    await project("docs-site");
    await wait(detailsSay, "another project's settings", "Guidelines");
    await set("Review trust", "routing");
    await until(async () => (await settingsOf(D)).reviewTrust === "routing", "whose reviews count is changed");
    await set("Review trust", "corroborated");
    await set("Reviewer", "integration");
    await until(async () => (({ reviewTrust, reviewSeparation }) => reviewTrust === "corroborated" && reviewSeparation === "integration")(await settingsOf(D)), "and how separate a reviewer is");
    await set("Reviewer", "session");
    await set("Completion", "owner");
    await until(async () => (({ acceptance, reviewSeparation }) => acceptance === "owner" && reviewSeparation === "session")(await settingsOf(D)), "and the completion requirement");
    await set("Completion", "owner-after-review");
    await until(async () => (await settingsOf(D)).acceptance === "owner-after-review", "and back");
    await project("legacy-importer");
    await wait(detailsSay, "a project that is Off says why the rest can't be changed", "Set Ask or Allow to change");
    check((await c(picker, "Task offers", "disabled")) && (await c(picker, "Completion", "disabled")) && !(await c(picker, "Agent claims", "disabled")), "its other settings are disabled");
    check(!(await c(() => !!document.querySelector(".project-roles .board-role-form"))), "and no role can be given there");

    // ---- roles: none for a session that isn't running, and a seeded one removed ----
    await project("storefront");
    await assign(a);
    await choose(roleForm(3) + "select", "leader");
    await wait(detailsSay, "giving an exclusive role names the one it ends", "This ends: Leader, held by");
    await click(nested,"Cancel");
    await done(a);
    await project("docs-site");
    await assign(a);
    await wait(isOffered, "the picker names a session the Workbench lists", ...[roleForm(1), HANDOFF]);
    const held = JSON.stringify((await liveRoles(D)).map((d) => d.id));
    const beforeRefusal = await c(paneTops);
    await choose(roleForm(2) + "input", "  codex:nobody  ");
    await choose(roleForm(3) + "select", "reviewer");
    await give(a);
    await wait(answered, "a session nobody knows is refused a role", ...["That session isn't listed by its agent now", "codex:nobody"]);
    check(await c(localOutcome, "alert") && beforeRefusal === await c(paneTops), "one refusal beside the role form leaves all three panes in place");
    await click(nested,"Back");
    check(await c(() => document.querySelector(".board-role-form input").value === "  codex:nobody  " &&
      document.activeElement.closest(".decision-sheet .decision-sheet")!==null), "refusal preserves the exact key and focused action");
    await choose(roleForm(1) + "select", HANDOFF);
    await give(a);
    await wait(answered, "so is a listed session that isn't open in Codex", ...["That session isn't listed by its agent now", HANDOFF]);
    await click(nested,"Back");
    check(await c((key) => document.querySelector(".board-role-form [name=session]").value === key, HANDOFF), "refusal preserves the selected candidate");
    check(JSON.stringify((await liveRoles(D)).map((d) => d.id)) === held, "and no role was given or ended");
    await capture("parity-roles");
    await click(nested,"Cancel");
    const authors = (await liveRoles(D)).find((d) => d.session === AUTHOR);
    check(!!authors && (await c(roleRow, "Synthetic author")), "a seeded role is listed with its session");
    await c(() => [...document.querySelectorAll(".project-assignment")].find((li) => li.innerText.includes("Synthetic author")).querySelector("button").click());
    await click("[role=menuitem]","Remove role");
    await click(nested,"Remove role");
    await until(async () => (await read()).designations.some((d) => d.id === authors.id && d.state === "ended" && d.reason === "removed"), "it is removed");
    check((await liveRoles(D)).length === JSON.parse(held).length - 1, "and no other is");
    await wait((name) => ![...document.querySelectorAll(".project-assignment")].some((li) => li.innerText.includes(name)), "it leaves the list", "Synthetic author");
    await wait(detailsSay, "and stays readable", "Earlier roles (1)");
    await done(a);

    // ---- guidelines: a draft outlasts other views, and is never saved over a newer version ----
    await click(".inspection .board-guidelines > summary");
    await wait(() => !!document.querySelector(".inspection .board-guidelines textarea"), "the guidelines open in the same inspector");
    await choose(".inspection .board-guidelines textarea", "First words.");
    await project("storefront");
    await project("docs-site");
    await wait((t) => document.querySelector(".inspection .board-guidelines textarea")?.value === t, "unsaved text outlasts a look at another project", "First words.");
    const checkSettings = async (page) => {
      check(await page.c(() => !document.querySelector('.topbar [aria-label="Planning board"]')), "no top-level board shortcut");
      await page.c(() => document.querySelector('.topbar [aria-label="Settings"]').focus());
      const sendKey = (keyCode) => {
        for (const type of ["keyDown", "keyUp"]) page.win.webContents.sendInputEvent({ type, keyCode });
      };
      sendKey("Space");
      await page.wait(() => !!document.activeElement.closest(".settings-nav"), "Space opens Settings on its active tab");
      sendKey("Down");
      await page.wait(() => document.activeElement.id === "settings-tab-notifications", "Down selects Notifications");
      sendKey("Home");
      await page.wait(() => document.activeElement.id === "settings-tab-general", "Home returns to General");
      page.win.webContents.setBackgroundThrottling(false);
      for (const width of [680, 1420]) {
        page.win.setContentSize(width, 800);
        for (const theme of ["light", "dark"]) {
          nativeTheme.themeSource = theme;
          // Hidden windows can defer the first paint until capture. Wait for
          // the actual theme and selection paint before taking evidence.
          await page.capture("settings-first-paint");
          await page.wait((dark) => {
            const selected = document.querySelector(".settings-nav-indicator");
            const surface = getComputedStyle(document.documentElement).getPropertyValue("--color-bg-selected").trim();
            const probe = document.createElement("span");
            probe.style.backgroundColor = surface;
            document.body.appendChild(probe);
            const expected = getComputedStyle(probe).backgroundColor;
            probe.remove();
            return matchMedia("(prefers-color-scheme: dark)").matches === dark &&
              getComputedStyle(selected).backgroundColor === expected;
          }, "selection follows the active theme", theme === "dark");
          await pause(300);
          await page.capture("settings-" + width + "-" + theme);
          check(await page.c(() => {
            const tab = document.querySelector('.settings-nav [role="tab"][aria-selected="true"]');
            const r = tab?.getBoundingClientRect();
            return !!r && r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth && r.bottom <= innerHeight && r.top >= 0 &&
              tab.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) &&
              !document.querySelector('.settings-legacy, .settings-nav a[href*="view=board"]');
          }), "Settings navigation fits without a Board link at " + width + " in " + theme);
        }
      }
      nativeTheme.themeSource = "light";
      page.win.setContentSize(1420, 900);
      await pause(500);
      await page.click("#settings-tab-messaging");
      await page.wait(() => !!document.querySelector("#ms-open-limits"), "messaging settings loaded");
      check(await page.c(() => {
        const tab = document.querySelector("#settings-tab-messaging");
        tab.focus();
        const key = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
        tab.dispatchEvent(key);
        return key.defaultPrevented && document.activeElement !== tab && !!document.activeElement.closest(".settings");
      }), "Shift+Tab wraps from the active Settings category");
      await page.click("#ms-open-limits");
      await page.wait(() => !!document.querySelector(".ms-num, .ui-number input"), "limits available on synthetic engine");
      await page.choose(".ms-num, .ui-number input", "");
      await page.click('[aria-label="Close settings"]');
      await page.wait(() => !!document.querySelector(".ms-footer.held") && location.search.includes("view=workspace"), "unsaved changes prevent leaving Settings");
      await page.click(".ms-actions button", "Discard");
      sendKey("Escape");
      await page.wait(() => !document.querySelector(".settings") && document.activeElement.getAttribute("aria-label") === "Settings", "Escape returns focus to the Settings button");
    };
    await checkSettings(a);
    await wait((t) => document.querySelector(".inspection .board-guidelines textarea")?.value === t, "the project draft survives Settings", "First words.");
    const guidelinesOf = async (p) => (await owner(W + "guidelines?" + new URLSearchParams({ project: p }))).current;
    check((await guidelinesOf(D)) === null, "nothing was saved meanwhile");
    await click(".inspection .board-guidelines button", "Save");
    await until(async () => (await guidelinesOf(D))?.text === "First words.", "version 1 is saved");
    await wait(() => document.querySelector(".board-guidelines strong")?.textContent === "v1", "and shown");
    await wait(
      () => ((e) => !e.querySelector("textarea").readOnly && !e.innerText.includes("unsaved changes") && e.innerText.includes("Version 1, saved"))(document.querySelector(".inspection .board-guidelines")),
      "the editor holds nothing unsaved",
    );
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
    const shipping = await find("sf-shipping");
    check(!shipping.offers.length && shipping.reservedFor === null && shipping.endedOffers[0].state === "ended", "the offer ends and reserves nothing");
    await close();
    await openTask("w6-offer", "Ready to be offered");
    await decisions();
    await click("dialog[open] summary", "Offer this task to a session");
    const stranger = "claude:00000000-0000-4000-8000-000000000099";
    await choose(offerForm + "input", stranger);
    await click(offerForm + "button", "Offer");
    await wait(answered, "an offer to a session nobody knows is refused", ...["isn't listed by its agent now", stranger]);
    check(await c((s) => document.querySelector(s).value, offerForm + "input") === stranger, "a refusal keeps the typed recipient");
    check(await c(isOffered, ...[offerForm, AUTHOR]), "the form names the sessions the Workbench lists");
    await choose(offerForm + "select", AUTHOR);
    await click(offerForm + "button", "Offer");
    await wait(answered, "so is one to a listed session that isn't open in Codex", ...["isn't listed by its agent now", AUTHOR]);
    check(await c((s) => document.querySelector(s).value, offerForm + "select") === AUTHOR, "a refusal keeps the selected recipient");
    // A refresh can remove the selection while an offer is pending or after its refusal.
    const hideRecipient = async (page, key) => {
      await page.c((key) => {
        const normal = window.fetch;
        window.fetch = async (...args) => {
          const response = await normal(...args);
          if (args[0] !== "/api/sessions" || !response.ok) return response;
          return Response.json((await response.json()).filter(s => s.key !== key));
        };
        window.restoreList = () => { window.fetch = normal; };
      }, key);
      await poke();
      await page.wait((s, key) => {
        const form = document.querySelector(s);
        const option = form?.querySelector("option:checked");
        return option?.value === key && option.disabled && option.textContent.includes(key) && form.querySelector("button").disabled;
      }, "a missing recipient stays visible and cannot be submitted", offerForm.trim(), key);
      await page.c(() => window.restoreList());
      await poke();
      await page.wait((s, key) => document.querySelector(s)?.value === key && !document.querySelector(s).disabled, "the exact recipient is listed again", offerForm + "option:checked", key);
    };
    await hideRecipient(a, AUTHOR);
    const unoffered = await find("w6-offer");
    check(!unoffered.offers.length && !unoffered.endedOffers.length && unoffered.reservedFor === null, "and nothing was offered or reserved");
    await capture("parity-offer");
    await close();

    // ---- reservations: the engine ends one whose session isn't running, and the owner withdraws one ----
    // Seen to end, the next housekeeping pass is a minute away: what is made then is there for the steps that follow.
    if (!(await reservations())) reserve();
    await until(async () => !(await reservations()), "housekeeping ends the reservations of sessions that aren't running, and the claim request bound to one", 900);
    check(
      (await Promise.all(["sf-cart-cap", "ds-glossary"].map(find))).every((t) => t.endedOffers[0].reason === "ineligible" && !t.claim),
      "as ineligible, with no claim",
    );
    reserve();
    await poke();
    await openTask("sf-cart-cap", "Cap the quantity of one item in a cart");
    await wait(detailsSay, "a reservation is shown", "Pending reservation");
    await decisions();
    await press("Withdraw offer");
    await until(
      async () => (({ offers, reservedFor, endedOffers }) => !offers.length && reservedFor === null && endedOffers[0].state === "withdrawn")(await find("sf-cart-cap")),
      "the owner withdraws it, and the task is free",
    );
    await wait(closed, "and the dialog closes");

    // ---- a claim request of a session that isn't running, a seeded claim revoked, and its record ----
    await openTask("ds-glossary", "Add a glossary");
    await wait(detailsSay, "the request names its session", "Claim requested by Synthetic handoff");
    await decisions();
    await press("Approve this claim");
    await wait(says, "approving it is refused where it was decided", "Not applied (stale) · session ineligible");
    const glossary = await find("ds-glossary");
    check(
      !glossary.claim && !glossary.endedClaims.length && !glossary.requests.length && ![...glossary.offers, ...glossary.endedOffers].some((o) => o.state === "accepted" || o.claim),
      "the request closes, with no claim made and no offer accepted",
    );
    await capture("parity-claim-refused");
    await close();
    await openTask("ds-sitemap", "Regenerate the sitemap");
    await wait(() => document.querySelector(".inspection .owner")?.innerText.includes("Claim holder") === true, "a claim's holder is shown");
    await decisions();
    await press("Revoke claim");
    await until(
      async () => (({ claim, endedClaims }) => claim === null && endedClaims[0].holder === AUTHOR && endedClaims[0].state === "revoked")(await find("ds-sitemap")),
      "a seeded claim is revoked",
    );
    check((await find("ds-redirects")).claim?.holder === AUTHOR, "and its session's other claim goes on");
    await wait(closed, "the dialog closes");
    await wait(() => !document.querySelector(".inspection .owner"), "the task has no holder");
    await decisions();
    check(await c(says, "Earlier claims (1)"), "the ended claim stays readable");
    await close();
    await openTask("sf-returns-doc", "Support documentation");
    await click(".inspection button", "Task record");
    await wait(says, "a finished task's record keeps its claim", "Earlier claims (1)");
    check(await c(() => !/Confirm done|Revoke claim|Offer this task/.test(document.querySelector("dialog[open]").innerText)), "with nothing to decide");
    await close();

    // ---- proposals: what confirming needs, a decision that came too late, declining ----
    await openTask("ds-links", "Fix broken links in the install guide");
    await decisions();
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

    // ---- made up in the page: what it shows when a role, an offer and a claim approval succeed ----
    const b = await browser("synthetic", { made: {} });
    const synthetic = tasksOf(b);
    await b.project("docs-site");
    await assign(b);
    await b.wait(isOffered, "the picker names the session", ...[roleForm(1), HANDOFF]);
    await b.choose(roleForm(1) + "select", HANDOFF);
    await b.choose(roleForm(3) + "select", "reviewer");
    const beforeGrant = await b.c(paneTops);
    await give(b);
    await b.wait(roleRow, "a role given is listed", "Synthetic handoff");
    check(await b.c(localOutcome, "status") && beforeGrant === await b.c(paneTops), "one local success leaves all three pane tops in place");
    await b.click(".project-roles .ui-dialog-foot button","Assign role");
    check(await b.c(() => !document.querySelector(".board-role-form [name=session]").value &&
      document.activeElement.closest(".decision-sheet .decision-sheet")!==null), "success clears the submitted key and leaves focus in the form");
    await b.click(nested,"Cancel");
    await b.wait(detailsSay, "with what isn't known of it yet", "Not seen since it was designated");
    await b.capture("parity-synthetic-role");
    await done(b);
    await synthetic.openTask("w6-offer", "Ready to be offered");
    await synthetic.decisions();
    await b.click("dialog[open] summary", "Offer this task to a session");
    await b.choose(offerForm + "select", HANDOFF);
    // Reopening the same task must survive the old response, without hiding a failure.
    for (const outcome of ["success", "refusal", "error"]) {
      await b.c((outcome) => {
        const normal = window.fetch;
        window.fetch = (...args) => {
          if (args[0] !== "/api/v1/working-state/offers" || args[1]?.method !== "POST") return normal(...args);
          window.fetch = normal;
          const result = outcome === "refusal" ? { state: "ended", reason: "late-refusal" } : { state: "pending" };
          const reply = outcome === "error" ? Response.json({ error: "late error" }, { status: 409 }) : Response.json({ ok: true, result });
          return new Promise(resolve => { window.finishOffer = () => resolve(reply); });
        };
      }, outcome);
      await b.click(offerForm + "button", "Offer");
      if (outcome === "success") await hideRecipient(b, HANDOFF);
      await synthetic.close();
      await synthetic.decisions();
      await b.click("dialog[open] summary", "Offer this task to a session");
      await b.choose(offerForm + "select", HANDOFF);
      await b.c(() => window.finishOffer());
      if (outcome === "success") await pause(170);
      else await b.wait((text) => document.querySelector('.pad[role="status"]')?.textContent.includes(text), "a late " + outcome + " is reported on the page", "late " + outcome);
      check(await b.c((s) => document.querySelector(s)?.value, offerForm + "select") === HANDOFF, "a delayed " + outcome + " leaves a reopened editor intact");
    }
    await b.click(offerForm + "button", "Offer");
    await b.wait(closed, "an offer made closes the dialog");
    await b.wait(detailsSay, "and the reservation is shown", "Pending reservation");
    await b.c(() => void (window.__fake.made.requested = true));
    await poke();
    await b.wait(detailsSay, "a claim request for it is shown", "Claim requested by Synthetic handoff");
    await synthetic.decisions();
    await synthetic.press("Approve this claim");
    await b.wait(closed, "an approval closes the dialog");
    await b.wait(() => document.querySelector(".inspection .owner")?.innerText.includes("Claim holder") === true, "and the claim's holder is shown");
    await b.capture("parity-synthetic-claim");
    const sent = await b.c(() => window.__fake.posts.map((p) => p.body.action).join());
    check(sent === "designate,offer,approve", "the synthetic page asked for those three alone");
    const untouched = await find("w6-offer");
    check(
      !untouched.claim && !untouched.offers.length && !untouched.endedOffers.length && !(await liveRoles(D)).some((d) => d.session === HANDOFF),
      "and the engine has none of it",
    );
    b.win.destroy();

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
    check((await c(picker, "Task offers")) === "owner + designated", "a designated session may offer here");
    await set("Task offers", "owner");
    await until(async () => (await settingsOf(S)).offers === "owner", "offers are returned to the owner");
    await wait(() => !document.querySelector(".inspection").innerText.includes("Returning offers to you alone"), "and nothing more is said of returning them");

    // ---- dark, then narrow ----
    nativeTheme.themeSource = "dark";
    await project("docs-site");
    await set("Agent claims", "allow");
    await capture("parity-project-dark");
    await click(".decision-sheet button", "Cancel");
    // A focused inspector follows the keyboard into its drawer. Here we want both drawers closed first.
    await c(() => document.querySelector(".crumb button").focus());
    a.win.setContentSize(680, 800);
    await pause(650);
    await click('[aria-label="Open navigation"]');
    await project("docs-site");
    await click('[aria-label="Open inspector"]');
    await click(".inspection button.project-row","Project roles");
    await done(a);
    if ((await c(advice)) === null) await click(".inspection .board-guidelines > summary");
    await wait(() => !!document.querySelector(".inspection .board-guidelines textarea"), "the controls are in the narrow inspector");
    check(await c(() => ((e) => e.scrollWidth <= e.clientWidth)(document.querySelector(".inspection .detailScroll"))), "and fit its width");
    await set("Agent claims", "allow");
    await fake({ refuse: "The engine refused this, for the check." });
    await click(".decision-sheet button", "Confirm change");
    await wait(() => document.querySelector(".decision-sheet [role=alert]")?.innerText.includes("The engine refused this") === true &&
      !document.querySelector(".inspectorNotice") && !document.querySelector(".workspaceRoot > .pad")?.innerText.includes("The engine refused this"),
      "the narrow inspector shows the refusal once, beside the policy");
    await capture("parity-narrow-dark");
    nativeTheme.themeSource = "light";
    await capture("parity-narrow-light");
    await fake({ refuse: null });
    await click(".decision-sheet button", "Cancel");
    a.win.setContentSize(1420, 900);
    await pause(650);

    // ---- Off, made after its effects were read, and on again ----
    await project("docs-site");
    const ending = (await read()).tasks.filter((t) => t.project === D && t.claim).length;
    await set("Agent claims", "off");
    await wait(changeSays, "the effects name what the engine has now", ending + " live claims end.");
    await click(".decision-sheet button", "Confirm change");
    await until(async () => (await settingsOf(D)).mode === "off", "agents are Off");
    await until(async () => !(await liveRoles(D)).length && !(await read()).tasks.some((t) => t.project === D && (t.claim || t.offers.length || t.requests.length)), "what was named has ended");
    await wait(() => !document.querySelector(".decision-sheet"), "and the note goes");
    check(await c(picker, "Agent claims", "focused"), "the keyboard stays on the setting");
    await set("Agent claims", "ask");
    await wait(changeSays, "turning agents on says the roles don't come back", "Roles that ended here don’t come back");
    await click(".decision-sheet button", "Confirm change");
    await until(async () => (await settingsOf(D)).mode === "ask" && !(await liveRoles(D)).length, "and they don't");

    // ---- reload and saved controls ----
    await a.load();
    await wait(() => !!document.querySelector(".workspaceRoot .wb"), "a reload keeps the Workbench");
    await project("docs-site");
    await wait(() => [...document.querySelectorAll(".inspection button.project-row")].some(e=>e.textContent.includes("Agent claims")&&e.querySelector("strong")?.textContent==="Ask"), "with the setting as saved");
    check(await c(()=> !document.querySelector(".inspection")?.innerText.includes("Manage on planning board")),"project controls have no routine board shortcut");
    check(await c(() => !document.querySelector(".board-columns, .board-cancelled")), "only Workbench renders after reload");

    // ---- older engines, and projects without a task ----
    const older = await browser("older", { board: "older", guidelines: "older" });
    await older.project("storefront");
    await older.wait(detailsSay, "an engine from before roles says what it needs", "Restart Agent Connector to give roles");
    check(await older.c(detailsSay, "Restart Agent Connector to write guidelines"), "and for guidelines");
    check((await older.c(picker, "Task offers", "missing")) && (await older.c(picker, "Completion", "missing")), "settings it doesn't keep aren't offered");
    check((await older.c(picker, "Agent claims")) === "allow", "its own setting is");
    await older.capture("parity-older");
    const contextless = await browser("contextless", { board: "contextless" }, () => document.querySelector("main.workspaceRoot")?.innerText.includes("does not provide task context") === true);
    await contextless.click("main.workspaceRoot button", "Sessions");
    await contextless.wait(() => !document.querySelector(".workspaceRoot") && !!document.querySelector("main.conversation"), "Sessions remains available without task context");
    const settings = await browser("settings", { board: "settings" });
    await settings.project("legacy-importer");
    await settings.wait(detailsSay, "a project with settings and no task can be managed", "Collaboration");
    const guided = await browser("guided", { board: "nothing", guided: GUIDED });
    await guided.project("guided-only");
    await guided.wait(()=>document.querySelector(".board-guidelines strong")?.textContent==="v1", "a guidelines-only project shows its current version");
    await guided.click(".board-guidelines > summary");
    await guided.wait(() => document.querySelector(".board-guidelines textarea")?.value === "Kept advice.", "the saved guidance is available on request");
    check(problems === 0, "no page logged an error");
  })
  .then(
    () => app.exit(0),
    (e) => {
      console.error(e.message.replace(/pair=[^ ]+/g, "pair=..."));
      app.exit(1);
    },
  );
