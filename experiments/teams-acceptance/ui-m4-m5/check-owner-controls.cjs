// The owner's task forms and the operations waiting for the owner, seen in the page: New, Edit, Cancel and Reopen against
// the preview's engine, a task changed in another window, a lost answer, the board failing under an open form, and a file
// import. Run it with the matching private preview.mjs --workspace scratch folder, alone or after the other checks, and
// last: it adds, changes and cancels the preview's tasks and can't be repeated in one preview.
//
// Operations are fixtures only. Every request a page makes to /api/v1/operations is answered inside that page and never
// reaches the engine, so none is asked for, approved or ended. Every "browser" is a new in-memory Electron session. No
// real profile, data folder or agent is read, and no agent is started.
const { app, BrowserWindow, nativeTheme } = require("electron");
const { mkdtempSync, readFileSync, writeFileSync } = require("node:fs");
const { basename, join, resolve } = require("node:path");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const scratch = resolve(process.argv[2]);
const profile = mkdtempSync(join(tmpdir(), "ac-wb-owner-"));
app.setPath("userData", profile);
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const TASKS = "/api/v1/working-state/tasks";
const STREAMS = "/api/v1/workbench/workstreams";
const check = (ok, label) => {
  if (!ok) throw Error(label);
  console.log("PASS", label);
};

/** Runs in the page before its own code. `start` is what the page's answers are at first (window.__fake changes it). */
const fixture = (start) => `
  const real = window.fetch;
  const fake = (window.__fake = { posts: [], moves: [], decisions: [], ...${JSON.stringify(start)} });
  const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const decide = (body) => {
    fake.decisions.push(body);
    if (fake.refuse) return json({ error: fake.refuse, code: "request-expired" }, 409);
    const state = { approve: "approved", decline: "declined", revoke: "revoked" }[body.action];
    const { open, closed, ...rest } = fake.operations;
    const r = open.find((x) => x.id === body.request);
    fake.operations =
      state === "approved"
        ? { ...rest, closed, open: open.map((x) => (x === r ? { ...x, state, validUntil: Date.now() + 3600000 } : x)) }
        : { ...rest, open: open.filter((x) => x !== r), closed: [{ ...r, state, endedAt: Date.now() }, ...closed] };
    return json({ ok: true, result: { ...r, state } });
  };
  window.fetch = async (...args) => {
    const url = String(args[0]);
    const post = args[1]?.method === "POST";
    if (url.startsWith("/api/v1/operations")) {
      if (post) return decide(JSON.parse(args[1].body));
      if (fake.operations === "failing") return json({}, 503);
      if (fake.operations === "older") return json({}, 404);
      return json(fake.operations);
    }
    if (url.startsWith("/api/v1/working-state/board") && fake.board === "failing") return json({}, 503);
    if (url === "${TASKS}" && post) {
      fake.posts.push(JSON.parse(args[1].body));
      const { lose, arrive, late } = fake;
      Object.assign(fake, { lose: false, arrive: false });
      if (lose === "before") {
        fake.late = args[1].body;
        throw new TypeError("Failed to fetch");
      }
      // The request that was lost on its way arrives after all, just ahead of this one.
      if (arrive) await real(args[0], { ...args[1], body: late });
      if (lose) {
        await real(...args);
        throw new TypeError("Failed to fetch");
      }
    }
    if (url === "${STREAMS}" && post) {
      fake.moves.push(JSON.parse(args[1].body));
      while (fake.hold) await new Promise((r) => setTimeout(r, 50));
    }
    const answer = await real(...args);
    if (url.startsWith("/api/v1/working-state/board") && fake.board === "empty") return json({ ...(await answer.json()), tasks: [] });
    if (url === "${STREAMS}" && !post && fake.streams === "empty")
      return json({ ...(await answer.json()), workstreams: [], tasks: [], sessions: [], bindings: [], matches: [], suggestions: [] });
    return answer;
  };`;
const operation = (id, state, more = {}) => ({
  ...{ id: id + "-0000-4000-8000-000000000000", operation: "synthetic", title: "Synthetic run " + id, summary: "A made-up operation. It runs nothing." },
  ...{ billing: "Included usage only. Nothing is bought.", digest: "sha256-synthetic-" + id, state, uses: [{ name: "synthetic.probe", label: "One made-up probe" }] },
  ...{ binds: [{ name: "revision", label: "Revision", value: "0123abc" }], approvalMs: 3600000, createdAt: Date.now() - 60000, expiresAt: Date.now() + 1800000 },
  ...{ decidedAt: null, validUntil: null, endedAt: null, steps: [] },
  ...more,
});
const operations = (canApprove = false) => ({
  canApprove,
  open: [operation("11111111", "pending"), operation("22222222", "approved", { validUntil: Date.now() + 1800000 })],
  closed: [operation("33333333", "expired", { endedAt: Date.now() - 30000 })],
});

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
    const tasks = async () => (await owner("/api/v1/working-state/board?context=workbench")).tasks;
    const find = async (id) => (await tasks()).find((t) => t.id === id);
    const elsewhere = async (id, change) => {
      const { title, objective, acceptance, assignee, dependencies, status, blocker, evidence, project, revision } = await find(id);
      const task = { id, title, objective, acceptance, assignee, dependencies, status, blocker, evidence, project, ...change };
      await owner(TASKS, { action: "update", task, expectedRevision: revision });
    };
    let ticks = 0;
    /** Has every open page read everything again: a task of no project is edited, which no check looks at. */
    const poke = () => elsewhere("w5-tick", { title: "Synthetic tick " + ++ticks });

    let problems = 0;
    async function browser(name, start, path = "/?view=workspace", ready = () => !!document.querySelector(".workspaceRoot .wb")) {
      const preload = join(profile, name + ".js");
      writeFileSync(preload, fixture({ operations: { canApprove: false, open: [], closed: [] }, ...start }));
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
        console.log(await c(() => (document.querySelector("dialog[open]") ?? document.body).innerText.slice(0, 1200)));
        await capture("error-" + name);
        throw Error(name + ": " + label);
      };
      const click = async (selector, text = "", label) => {
        const hit = await c(
          (s, t, l) => {
            const el = [...document.querySelectorAll(s)].find((e) => e.innerText.includes(t) && (l === null || e.getAttribute("aria-label") === l));
            el?.focus();
            el?.click();
            return !!el;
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
      await win.loadURL(await pairingLink(engine, readWorkbenchKey(data)));
      await wait(() => !!document.querySelector(".topbar"), "signed in");
      const load = (to = path) => win.loadURL(origin + to);
      await load();
      await wait(ready, "the page is read");
      return { win, c, wait, click, choose, capture, fake, posts, load };
    }
    const closed = () => !document.querySelector("dialog[open]");
    const says = (text) => !!document.querySelector("dialog[open]")?.innerText.includes(text);
    const pageSays = (text) => !!document.querySelector(".workspaceRoot")?.innerText.includes(text);
    const detailsSay = (text) => !!document.querySelector(".inspection")?.innerText.includes(text);
    const off = () => document.querySelector("dialog[open] .taskForm button.ui-button--primary")?.getAttribute("aria-disabled") === "true";
    const value = (name) => document.querySelector(`dialog[open] [name="${name}"]`)?.value ?? null;

    const board = await tasks();
    const docs = board.find((t) => t.id === "ds-faq").project;
    const plain = { objective: "Synthetic.", acceptance: ["It is there"] };
    await owner(TASKS, { action: "import", file: { schema: "tasks/1", tasks: [{ id: "w5-tick", title: "Synthetic tick", ...plain }] } });
    const { revision } = await owner(STREAMS);
    const { workstream } = await owner(STREAMS, { action: "create", project: docs, name: "Owner forms", expectedRevision: revision });

    nativeTheme.themeSource = "light";
    const a = await browser("owner", { operations: operations() });
    const { c, wait, click, choose, capture, fake, posts } = a;
    const field = (name, text) => choose(`dialog[open] [name="${name}"]`, text);
    const submit = (text) => click("dialog[open] button", text);
    const close = () => click('dialog[open] [aria-label="Close"]');
    const openTask = async (id, title) => {
      await choose(".search input", id);
      await wait((x) => [...document.querySelectorAll(".navScroll .wb-btn")].some((e) => e.innerText.includes(x)), id + " is found", title);
      await click(".navScroll .wb-btn", title);
      await wait((x) => !!document.querySelector(".inspection .idLine")?.innerText.includes(x), id + " is open", id + " · Rev");
    };
    const openForm = (text) => click(".inspection .taskActions button", text);

    // ---- New ----
    check((await posts()) === 0, "nothing is sent on load");
    await click(".newTask", "New task");
    await wait(says, "an empty form says what is missing", "Give the task an ID.");
    await submit("Add task");
    check((await c(off)) && (await posts()) === 0, "and sends nothing");
    await field("id", "ds-faq");
    await field("title", "Write the owner page");
    await field("objective", "Say how the owner's forms work.\nOne paragraph each.");
    await field("acceptance", "Each form is named\nEach refusal is shown");
    await field("project", docs);
    await submit("Add task");
    await wait(says, "an ID that is taken is refused in the engine's words", "Task ds-faq already exists");
    check((await c(value, "title")) === "Write the owner page", "and what was typed stays");
    // A refused form takes no typing until the board was read again.
    await wait(() => document.querySelector("dialog[open] .taskForm").dataset.step === "open", "it can be corrected once the board is read again");
    await field("id", "w5-new");
    await field("dependency", "ds-faq");
    await field("workstream", workstream);
    await field("milestone", "Forms");
    await wait(says, "Waiting is said to follow from the dependency", "It will show as Waiting, until ds-faq is done");
    await capture("task-new");
    await submit("Add task");
    await wait(closed, "the task is added");
    await wait(() => document.querySelector(".titleLine h1")?.textContent === "Owner forms", "and opened in the chosen workstream");
    await wait(detailsSay, "with its details", "w5-new · Rev 1");
    let now = await find("w5-new");
    check(now.column === "waiting" && now.project === docs && now.acceptance.length === 2 && now.objective.includes("\n"), "the engine has it as typed");
    const { tasks: places } = await owner(STREAMS);
    check(places.some((p) => p.task === "w5-new" && p.workstream === workstream && p.milestone === "Forms"), "and its place");

    // ---- Edit, with a change in another window ----
    await openForm("Edit…");
    await wait(says, "nothing is changed yet", "Nothing is changed.");
    await field("title", "Write the owner's page");
    await elsewhere("w5-new", { title: "Their title", assignee: "Someone else" });
    await wait(() => !!document.querySelector("dialog[open] [data-stale]"), "a change elsewhere stops the edit");
    let sent = await posts();
    await submit("Save changes");
    check((await posts()) === sent && (await c(value, "title")) === "Write the owner's page", "nothing is sent, and the draft stays");
    await capture("task-stale");
    await submit("Load the latest record");
    await wait(() => document.querySelectorAll("dialog[open] [data-conflict]").length === 1, "only the field changed on both sides is asked about");
    check((await c(says, "Their title")) && (await c(says, "Taken from the latest record: Assigned to")) && (await c(off)), "both values are shown, and it waits");
    await capture("task-conflict");
    await submit("Keep mine");
    await submit("Save changes");
    await wait(closed, "saved once reconciled");
    now = await find("w5-new");
    check(now.revision === 3 && now.title === "Write the owner's page" && now.assignee === "Someone else", "over nothing that wasn't seen");

    // ---- what an agent reported is never written into the owner's record ----
    const claimed = await find("sf-translate");
    check(claimed.claim.blocker && claimed.blocker === null, "the preview has a blocker only an agent reported");
    await openTask("sf-translate", claimed.title);
    check(await c(detailsSay, claimed.claim.blocker), "the details show it");
    await openForm("Edit…");
    check((await c(value, "status")) === claimed.status && (await c(value, "blocker")) === null && !(await c(says, claimed.claim.blocker)), "the form doesn't");
    check(await c(says, "The active claim continues."), "and it says what becomes of the claim");
    await close();
    check((await c(closed)) && !(await c(() => !!document.querySelector("[data-task-form]"))), "an untouched form is simply gone");
    const confirmed = await find("sf-returns-doc");
    await openTask("sf-returns-doc", confirmed.title);
    check(await c(() => !document.querySelector(".inspection .taskActions").innerText.includes("Cancel task")), "a done task has no Cancel");
    await openForm("Edit…");
    check((await c(value, "status")) === null && (await c(says, "Status: Done. Reopen the task to change it.")), "nor a status to edit");
    await close();
    await openForm("Reopen…");
    check((await c(says, "The confirmed completion no longer stands")) && (await c(says, "No earlier claim, offer or approval comes back")), "reopening says what is lost");
    await submit("Don't reopen it");
    check((await find("sf-returns-doc")).revision === confirmed.revision, "and leaving it changes nothing");

    // ---- Cancel and Reopen ----
    await openTask("ds-faq", "Write the FAQ");
    await openForm("Cancel task…");
    await wait(says, "cancelling names the claim and its proposal", "The active claim ends. Its waiting proposal closes without your confirmation.");
    check(await c(says, "w5-new) will keep waiting"), "and the task that depends on it");
    await capture("task-cancel");
    await submit("Don't cancel it");
    check((await find("ds-faq")).status !== "cancelled", "nothing is cancelled without the confirmation");
    const sitemap = await find("ds-sitemap");
    check(!!sitemap.claim, "a claimed task");
    await openTask("ds-sitemap", sitemap.title);
    await openForm("Cancel task…");
    await submit("Cancel this task");
    await wait(closed, "it is cancelled");
    now = await find("ds-sitemap");
    check(now.status === "cancelled" && now.claim === null && now.endedClaims.length === sitemap.endedClaims.length + 1, "the engine ended its claim, and keeps it as history");

    await openTask("w5-new", "Write the owner's page");
    await openForm("Edit…");
    await field("status", "blocked");
    check((await c(off)) && (await c(says, "Say what blocks the task.")), "Blocked needs a blocker");
    await field("blocker", "A decision of the owner");
    await submit("Save changes");
    await wait(closed, "blocked");
    await wait(detailsSay, "its blocker is shown", "A decision of the owner");
    await openForm("Cancel task…");
    await submit("Cancel this task");
    await wait(closed, "a blocked task is cancelled");
    now = await find("w5-new");
    check(now.status === "cancelled" && now.blocker === null, "its blocker goes with the status");
    await choose('select[aria-label="Filter tasks"]', "Cancelled");
    await wait(() => document.querySelectorAll(".taskItem").length === 1 && !!document.querySelector("#w5-new"), "the Cancelled filter finds it");
    await choose('select[aria-label="Filter tasks"]', "Open");
    await wait(() => !document.querySelector("#w5-new"), "and Open doesn't");
    await choose('select[aria-label="Filter tasks"]', "All tasks");
    await openForm("Reopen…");
    await submit("Reopen this task");
    await wait(closed, "reopened");
    now = await find("w5-new");
    check(now.column === "waiting" && now.claim === null, "it waits again for what it depends on");
    await wait(detailsSay, "the page shows it", "w5-new · Rev " + now.revision);
    await openForm("Edit…");
    await field("status", "done");
    check((await c(off)) && (await c(says, "Add completion evidence")), "Done needs evidence");
    await submit("Add evidence");
    await choose('dialog[open] [aria-label="Evidence 1 label"]', "Note");
    await choose('dialog[open] [aria-label="Evidence 1 reference"]', "synthetic/owner#1");

    // ---- a lost answer ----
    sent = await posts();
    await fake({ lose: true });
    await submit("Save changes");
    await wait(closed, "a save whose answer is lost is settled by the board");
    check((await posts()) === sent + 1, "and was sent once");
    now = await find("w5-new");
    check(now.status === "done" && now.evidence.length === 1, "it is recorded once");
    await wait(detailsSay, "the page shows it done", "w5-new · Rev " + now.revision);
    await openForm("Reopen…");
    await submit("Reopen this task");
    await wait(closed, "reopened from Done");
    check((await find("w5-new")).evidence.length === 1, "with its evidence");

    // ---- the board fails under an open form ----
    await wait(detailsSay, "open again", "w5-new · Rev " + (now.revision + 1));
    await openForm("Edit…");
    await field("title", "Typed before the failure");
    await fake({ board: "failing" });
    await poke();
    await wait(pageSays, "the tasks stay, marked as not updated", "Tasks not updated");
    check((await c(value, "title")) === "Typed before the failure", "the form stays open, with what was typed");
    await capture("board-failing");
    await fake({ board: null });
    // Nothing tells the page that the board can be read again: it asks by itself.
    await wait(() => !document.querySelector(".workspaceRoot")?.innerText.includes("Tasks not updated"), "the tasks are read again by themselves");
    await close();
    await wait(() => !!document.querySelector("[data-task-form]"), "the unfinished form is offered again");
    await click("[data-task-form] button", "Discard");
    check(!(await c(() => !!document.querySelector("[data-task-form]"))), "until it is discarded");

    // ---- a whole file, a task of no project and a cancelled one ----
    const pickFile = (content) =>
      c((text) => {
        const input = document.querySelector('input[aria-label="Task file"]');
        const held = new DataTransfer();
        held.items.add(new File([text], "tasks.json", { type: "application/json" }));
        input.files = held.files;
        input.dispatchEvent(new Event("change", { bubbles: true }));
      }, content);
    const file = JSON.stringify({
      schema: "tasks/1",
      tasks: [
        { id: "w5-loose", title: "Belongs to no project", ...plain },
        { id: "w5-dropped", title: "Dropped before it began", status: "cancelled", ...plain },
      ],
    });
    await pickFile("{");
    await wait(pageSays, "a file that isn't JSON is said to be so", "That file isn’t JSON.");
    await pickFile(file);
    await wait(pageSays, "a file is imported", "Added 2 tasks.");
    await pickFile(file);
    await wait(pageSays, "and not twice", "Nothing was added.");
    await openTask("w5-dropped", "Dropped before it began");
    check((await c(detailsSay, "Cancelled")) && (await c(() => document.querySelector(".crumb").innerText.includes("No project"))), "a cancelled task of no project can be opened");
    await openForm("Reopen…");
    await submit("Reopen this task");
    await wait(closed, "and reopened");
    check((await find("w5-dropped")).project === null, "still of no project");

    // ---- a new task's place: neither another window's task nor the place it chose is overruled unseen ----
    const at = (await owner(STREAMS)).revision;
    const { workstream: other } = await owner(STREAMS, { action: "create", project: docs, name: "Other place", expectedRevision: at });
    const placeOf = async (id) => (await owner(STREAMS)).tasks.find((p) => p.task === id && p.applies)?.workstream;
    const placeElsewhere = async (id, to) => {
      const { project, createdAt, revision: expectedTaskRevision } = await find(id);
      const { revision: expectedRevision } = await owner(STREAMS);
      await owner(STREAMS, { action: "place-tasks", tasks: [{ project, id, createdAt, expectedTaskRevision }], workstream: to, expectedRevision });
    };
    const moves = () => c(() => window.__fake.moves.length);
    const unreviewed = () => !!document.querySelector("dialog[open] [data-review]");
    const reviewed = (text) => !!document.querySelector("dialog[open] [data-reviewed]")?.innerText.includes(text);
    const fill = async (id, title) => {
      await click(".newTask", "New task");
      for (const [name, text] of Object.entries({ id, title, objective: plain.objective, acceptance: plain.acceptance[0], project: docs })) await field(name, text);
      await wait((w) => !!document.querySelector(`dialog[open] [name="workstream"] option[value="${w}"]`), id + " can go to a workstream", workstream);
      await field("workstream", workstream);
    };
    const twin = { id: "w5-twin", title: "Added by another window", project: docs, ...plain };
    await owner(TASKS, { action: "import", file: { schema: "tasks/1", tasks: [twin] } });
    await placeElsewhere("w5-twin", other);
    await fill(twin.id, twin.title);
    let moved = await moves();
    await fake({ lose: "before" });
    await submit("Add task");
    await wait(unreviewed, "a lost answer and the same record don't prove that this form added the task");
    check((await c(off)) && (await c(says, "another window added it isn't known")), "it is said, and nothing can be placed yet");
    await capture("task-unproven");
    await submit("Show where it is now");
    await wait(reviewed, "its present place is shown", "Other place");
    await submit("Leave it where it is");
    await wait(closed, "and it can stay there");
    check((await moves()) === moved && (await placeOf("w5-twin")) === other, "no move was sent");

    await fill("w5-raced", "Placed meanwhile");
    moved = await moves();
    await fake({ hold: true });
    await submit("Add task");
    await wait((n) => window.__fake.moves.length > n, "a new task's placement is on its way", moved);
    await placeElsewhere("w5-raced", other);
    await fake({ hold: false });
    await wait(unreviewed, "a place chosen in another window meanwhile stops it");
    check((await c(off)) && (await c(says, "w5-raced was added")) && (await placeOf("w5-raced")) === other, "that place stands");
    await capture("task-place-changed");
    await submit("Show where it is now");
    await wait(reviewed, "the owner sees it", "Other place");
    await submit("Place the task");
    await wait(closed, "and places the task after all");
    check((await placeOf("w5-raced")) === workstream, "where they chose");

    // ---- a lost edit that arrives late, after another one was typed ----
    await openTask("w5-raced", "Placed meanwhile");
    await openForm("Edit…");
    await field("title", "First try");
    await fake({ lose: "before" });
    await submit("Save changes");
    await wait(says, "an edit that never arrived isn't said to be saved", "the Workbench doesn't show the change");
    await field("title", "Second try");
    await fake({ arrive: true });
    await submit("Save changes");
    await wait(
      () => document.querySelector("dialog[open] .taskForm")?.dataset.step === "open" && !!document.querySelector("dialog[open] [data-stale]"),
      "the first one arrives late, and the second is refused for it",
    );
    check((await c(value, "title")) === "Second try" && (await find("w5-raced")).title === "First try", "what was typed since stays");
    await submit("Load the latest record");
    await wait(() => !!document.querySelector('dialog[open] [data-conflict="title"]'), "and is compared");
    await submit("Keep mine");
    await submit("Save changes");
    await wait(closed, "then saved");
    check((await find("w5-raced")).title === "Second try", "as the owner decided");

    // ---- another folder of a claimed task: only the engine knows whether it is another project ----
    await openTask("sf-translate", claimed.title);
    await openForm("Edit…");
    await field("project", "other:");
    await field("folder", join(claimed.project, "pages"));
    await wait(says, "both outcomes for the claim are named", "If this folder is in another project: The active claim ends");
    check(await c(says, "If this folder is in the task's present project: Nothing is saved"), "and that a folder of the same project changes nothing");
    await submit("Discard");

    // ---- operations, in a browser ----
    const counts = () => ["operationsEntry", "attentionList"].map((x) => Number(document.querySelector("." + x + " .count").innerText));
    await choose(".search input", "");
    const [waiting, decisions] = await c(counts);
    check(waiting === 1 && decisions > 1, "one operation is counted, apart from the task decisions and the approval that runs");
    await click(".operationsEntry", "Operations");
    await wait(says, "a browser is told where to approve", "open the Workbench in the Agent Connector app");
    check(!(await c(says, "Approve this run")), "and isn't offered to");
    check((await c(says, "Included usage only")) && (await c(says, "Once approved, it lasts 1 h")) && (await c(says, "Earlier (1)")), "billing, time and earlier ones are shown");
    await click("dialog[open] summary", "Exact scope");
    check((await c(says, "sha256-synthetic-11111111")) && (await c(says, "11111111-0000-4000-8000-000000000000")), "with the exact scope and number");
    await capture("operations-browser");
    await fake({ refuse: "That request has expired." });
    await submit("Decline");
    await wait(says, "a refusal is said in the engine's words", "Nothing changed. That request has expired.");
    await fake({ refuse: null });
    await submit("Revoke approval");
    await wait(says, "an approval is revoked", "Revoked.");
    await submit("Decline");
    await wait(says, "a request is declined", "Declined.");
    const decided = await c(() => window.__fake.decisions.at(-1));
    check(decided.action === "decline" && decided.digest === "sha256-synthetic-11111111" && decided.operation === "synthetic", "the decision names exactly what was shown");
    await fake({ operations: "failing" });
    await poke();
    await wait(says, "a failed refresh is said", "Couldn’t refresh these.");
    await close();

    // ---- dark, as the desktop app's page, then narrow ----
    nativeTheme.themeSource = "dark";
    await fake({ operations: operations(true) });
    await poke();
    await wait(() => document.querySelector(".operationsEntry .count")?.innerText === "1", "the operations are read again");
    await click(".operationsEntry", "Operations");
    await wait(says, "where approving is possible it is offered", "Approve only a request you expect");
    await capture("operations-app-dark");
    await submit("Approve this run");
    await wait(() => [...document.querySelectorAll("dialog[open] button")].filter((b) => b.innerText === "Revoke approval").length === 2, "approved, and revocable");
    await close();
    check((await c(counts))[0] === 0, "nothing waits any more, and the entry stays");
    await openTask("w5-new", "Write the owner's page");
    await openForm("Edit…");
    await capture("task-edit-dark");
    await close();
    a.win.setContentSize(680, 800);
    await pause(650);
    await click('[aria-label="Open navigation"]');
    const fits = (selector) => {
      const body = document.querySelector("dialog[open] .reading");
      return !!body?.querySelector(selector) && body.scrollWidth <= body.clientWidth;
    };
    await click(".newTask", "New task");
    await submit("Add evidence");
    await wait(fits, "the whole form fits a narrow window", ".evidenceRow");
    await capture("task-narrow-dark");
    nativeTheme.themeSource = "light";
    await capture("task-narrow-light");
    await submit("Discard");
    await click(".operationsEntry", "Operations");
    await wait(fits, "and so do the operations", ".board-operations");
    await capture("operations-narrow");
    await close();

    // Saved links replace the current entry, including on same-document Back and Forward.
    a.win.setContentSize(1420, 900);
    for (const view of ["board", "board-legacy"]) {
      const old = "/?view=" + view + "&source=saved#plan";
      const ready = () => location.search === "?view=workspace&source=saved" && location.hash === "#plan" &&
        !!document.querySelector(".workspaceRoot .wb .operationsEntry") && !document.querySelector(".board-columns");
      await a.load(old);
      await wait(ready, view + " redirects to the Workbench with the query and fragment intact");
      await a.load("/?view=workspace&source=saved#plan");
      await wait(ready, "the canonical link reloads");
      await c((url) => {
        history.replaceState({ marker: "saved" }, "", url);
        history.pushState(null, "", "/?view=stats");
        history.back();
      }, old);
      await wait(() => history.state?.marker === "saved" && location.search === "?view=workspace&source=saved", "Back preserves history state on a retired link");
      await c(() => history.forward());
      await wait(() => location.search === "?view=stats" && !!document.querySelector(".stats-head"), "Forward still reaches Statistics");
      await c(() => history.back());
      await wait(ready, "Back reaches the canonical Workbench again");
    }

    const session = "codex:019b8f3e-7c21-7a40-9d5e-3f6a1c2b4d74";
    await a.load("/?view=board-legacy&session=" + encodeURIComponent(session));
    await wait((key) => new URLSearchParams(location.search).get("session") === key &&
      !!document.querySelector(".workspaceRoot .sessionTitle")?.innerText.includes("Synthetic handoff"), "the saved session still opens in Workbench", session);
    const empty = await browser("empty", { board: "empty", streams: "empty" }, "/?view=board");
    await empty.wait(() => location.search === "?view=workspace" && !!document.querySelector(".content .newTask"), "a saved Board link opens an empty workspace with task creation");

    // ---- other pages: nothing but an operation, a board that never answers, an engine without operations ----
    const bare = await browser("bare", { operations: operations(), board: "empty", streams: "empty" }, "/");
    await bare.wait(() => document.querySelector(".operationsEntry .count")?.innerText === "1", "an operation alone opens the Workbench, with no task");
    check(await bare.c(() => document.querySelector(".content")?.innerText.includes("No tasks yet") && !!document.querySelector(".content .newTask")), "where a first task can be made");
    await bare.capture("no-tasks");
    await bare.click(".content .newTask", "New task");
    await bare.wait(says, "its form opens", "A task record describes work");

    const unread = () => document.querySelector("main.workspaceRoot")?.innerText.includes("Workspace unavailable") === true;
    const failing = await browser("failing", { operations: operations(), board: "failing" }, undefined, unread);
    await failing.wait(pageSays, "an operation is shown without any board", "Synthetic run 11111111");
    await failing.click("main.workspaceRoot button", "Decline");
    await failing.wait(pageSays, "and can be decided", "Declined.");
    await failing.click('.topbar [aria-label="Settings"]');
    await failing.wait(() => !!document.querySelector(".settings-nav") && !document.querySelector(".settings-legacy"), "Settings remains available without the compatibility entry during a task read failure");

    const silent = await browser("silent", { operations: "failing" });
    await silent.wait(() => document.querySelector(".operationsEntry")?.innerText.includes("Unavailable") === true, "operations that can't be read aren't taken for none");
    const older = await browser("older", { operations: "older" });
    await pause(400);
    check(!(await older.c(() => !!document.querySelector(".operationsEntry"))), "an engine without operations shows no entry");
    check(problems === 0, "no page logged an error");
  })
  .then(
    () => app.exit(0),
    (e) => {
      console.error(e.message.replace(/pair=[^ ]+/g, "pair=..."));
      app.exit(1);
    },
  );
