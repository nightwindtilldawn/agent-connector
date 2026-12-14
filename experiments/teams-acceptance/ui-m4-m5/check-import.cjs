// The import of a browser's grouping, seen in the page. Run it with the matching private preview.mjs --workspace
// scratch folder, after check-workspace.cjs when both are run: this one changes the preview's shared grouping.
// Every "browser" here is a new in-memory Electron session with a grouping this script makes up. No real profile,
// data folder or agent is read, and no agent is started.
const { app, BrowserWindow } = require("electron");
const { readFileSync, mkdtempSync, writeFileSync } = require("node:fs");
const { join, resolve, basename } = require("node:path");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const scratch = resolve(process.argv[2]);
app.setPath("userData", mkdtempSync(join(tmpdir(), "ac-wb-import-")));
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY = "agent-connector.workspace.v1";
const ROUTE = "/api/v1/workbench/workstreams";
const check = (ok, label) => {
  if (!ok) throw Error(label);
  console.log("PASS", label);
};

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
    const owner = async (path, body) => {
      const authorization = "Bearer " + appBearer(readWorkbenchKey(data), readServerFile(data));
      const r = await fetch(origin + path, {
        method: body ? "POST" : "GET",
        headers: { authorization, "content-type": "application/json" },
        body: body && JSON.stringify(body),
      });
      if (!r.ok) throw Error(path + " " + r.status);
      return r.json();
    };
    const board = await owner("/api/v1/working-state/board");
    const task = (id) => board.tasks.find((t) => t.id === id);
    const key = (id) => JSON.stringify([task(id).project, id, task(id).createdAt]);
    const storefront = task("sf-email").project;
    const docs = task("ds-glossary").project;
    const author = "codex:019b8f3e-7c21-7a40-9d5e-3f6a1c2b4d76";

    /** One made-up browser. `raw` is in its storage before the Workbench first reads it. */
    async function browser(name, raw) {
      const win = new BrowserWindow({ show: false, width: 1420, height: 900, webPreferences: { sandbox: true, backgroundThrottling: false, partition: name } });
      const web = win.webContents;
      const posts = [];
      const net = { redirect: "" };
      web.session.webRequest.onBeforeRequest({ urls: [origin + "/*"] }, (details, done) => {
        const ours = new URL(details.url).pathname === ROUTE;
        if (ours && details.method === "POST") posts.push(details.url);
        done(ours && net.redirect ? { redirectURL: origin + net.redirect } : {});
      });
      const c = (fn, ...args) => web.executeJavaScript("(" + fn.toString() + ")(..." + JSON.stringify(args) + ")");
      const b = {
        ...{ win, c, posts, net },
        wait: async (fn, label, ...args) => {
          for (let i = 0; i < 100; i++) {
            if (await c(fn, ...args)) return console.log("PASS", name + ": " + label);
            await pause(100);
          }
          console.log(await c(() => (document.querySelector("dialog[open]") ?? document.body).innerText.slice(0, 900)));
          throw Error(name + ": " + label);
        },
        click: async (selector, text = "") => {
          const hit = await c(
            (s, t) => {
              const el = [...document.querySelectorAll(s)].find((e) => e.innerText.includes(t) && !e.disabled);
              el?.click();
              return !!el;
            },
            selector,
            text,
          );
          if (!hit) throw Error(name + ": " + selector + " " + text);
          await pause(170);
        },
        choose: async (selector, value) => {
          await c(
            (s, v) => {
              const el = document.querySelector(s);
              const type = el.tagName === "SELECT" ? HTMLSelectElement : HTMLInputElement;
              Object.getOwnPropertyDescriptor(type.prototype, "value").set.call(el, v);
              el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }));
            },
            selector,
            value,
          );
          await pause(170);
        },
        stored: () => c((k) => localStorage.getItem(k), KEY),
        reload: async () => {
          await win.loadURL(origin + "/?view=workspace");
          await b.wait(() => !!document.querySelector(".workspaceRoot .wb"), "workspace");
        },
        capture: async (file) => {
          web.invalidate();
          await pause(140);
          await web.capturePage();
          await pause(120);
          writeFileSync(join(scratch, file + ".png"), (await web.capturePage()).toPNG());
        },
      };
      await win.loadURL(await pairingLink(engine, readWorkbenchKey(data)));
      await b.wait(() => !!document.querySelector(".workspaceRoot .wb"), "signed in");
      if (raw !== undefined) await c((k, v) => localStorage.setItem(k, v), KEY, raw);
      await b.reload();
      return b;
    }
    const grouping = (tasks, sessions = {}, more = {}) =>
      JSON.stringify({ tasks: { ...Object.fromEntries(tasks.map(([id, stream, milestone]) => [key(id), { stream, milestone }])), ...more }, sessions });
    const importButton = '.orgNotice[data-pending="true"] button';
    const ready = () => !!document.querySelector('dialog[open] .importGrouping[data-step="ready"]');
    const inNav = (name) => [...document.querySelectorAll(".streamLink")].some((e) => e.innerText === name);

    // An existing workstream whose name the first browser's grouping also uses.
    const before = await owner(ROUTE);
    const existing = (await owner(ROUTE, { action: "create", project: storefront, name: "Orders", expectedRevision: before.revision })).workstream;

    const first = grouping(
      [
        ["sf-email", "Launch notes", "Before launch"],
        ["sf-cart-cap", "Orders", "Tasks"],
        ["sf-shipping", "Launch notes", "Tasks"],
      ],
      { [author]: JSON.stringify([docs, "Handoffs"]) },
      { [JSON.stringify([storefront, "sf-removed", 1])]: { stream: "Old work", milestone: "Tasks" }, broken: { stream: "Launch notes", milestone: "Tasks" } },
    );
    const a = await browser("first", first);
    await a.wait(() => !!document.querySelector('.orgNotice[data-pending="true"]'), "its own grouping waits for a choice");
    await a.wait(inNav, "its own grouping is still shown", "Launch notes");
    check(a.posts.length === 0 && (await a.stored()) === first, "nothing was sent or stored on load");
    await a.capture("import-pending");

    await a.click(importButton, "Import this browser's grouping");
    await a.wait(ready, "preview in the Workbench's dialog");
    check((await a.stored()) === first && a.posts.length === 1, "the preview sent one request and changed nothing here");
    check((await owner(ROUTE)).workstreams.every((w) => w.name !== "Launch notes"), "the preview made nothing in the engine");
    await a.wait(() => {
      const at = (name) => document.querySelector(`dialog[open] [data-group="${name}"]`);
      const row = (id) => document.querySelector(`dialog[open] [data-entry="${id}"]`);
      return (
        at("Launch notes").dataset.outcome === "created" &&
        at("Orders").dataset.outcome === "skipped" &&
        at("Old work").innerText.includes("no workstream is made") &&
        row("sf-email").innerText.includes("Milestone Before launch") &&
        row("sf-email").innerText.includes("Send an order-confirmation email") &&
        row("sf-removed").innerText.includes("doesn't exist any more") &&
        document.querySelector("dialog[open] [data-problems]").innerText.includes("broken")
      );
    }, "groups, milestones, an unknown task and an unreadable entry are explained");
    await a.choose('dialog[open] [data-group="Orders"] select', existing);
    await a.wait(() => [...document.querySelectorAll("dialog[open] .actions button")].find((b) => b.innerText === "Import").disabled, "a choice needs a new preview");
    await a.click("dialog[open] .actions button", "Update preview");
    await a.wait(() => document.querySelector('dialog[open] [data-group="Orders"]')?.dataset.outcome === "used", "the chosen workstream takes the group");
    await a.capture("import-preview");
    await a.click("dialog[open] .actions button.primary", "Import");
    await a.wait(() => !!document.querySelector('dialog[open] .importGrouping[data-step="done"]'), "recorded");
    await a.click('dialog[open] [aria-label="Close"]');
    await a.wait(() => !document.querySelector(".orgNotice"), "no choice is pending any more");
    await a.wait(inNav, "the shared grouping is shown", "Launch notes");
    await a.wait(inNav, "a workstream that only a session names", "Handoffs");
    check((await a.stored()) === first, "this browser's copy is as it was");
    const launch = (await owner(ROUTE)).workstreams.find((w) => w.name === "Launch notes").id;

    // A rename elsewhere reaches this window, and the choice survives a reload.
    await owner(ROUTE, { action: "rename", workstream: launch, name: "Launch", expectedRevision: (await owner(ROUTE)).revision });
    await a.wait(inNav, "a rename elsewhere is shown", "Launch");
    await a.reload();
    await a.wait(inNav, "the shared grouping after a reload", "Launch");
    check((await a.stored()) === first, "the copy survives the reload");

    // A second browser disagrees: the engine's placement stays unless replaced, and a lost answer is asked for again.
    const second = grouping([
      ["sf-email", "Emails", "Tasks"],
      ["sf-search", "Launch notes", "Tasks"],
    ]);
    const b = await browser("second", second);
    await b.click(importButton, "Import this browser's grouping");
    await b.wait(ready, "preview");
    await b.wait(() => {
      const row = document.querySelector('dialog[open] [data-entry="sf-email"]');
      return row.dataset.outcome === "kept" && row.innerText.includes("“Launch”") && !row.querySelector("input").checked;
    }, "the shared placement is kept by default, and named as it is now");
    await b.click('dialog[open] [data-entry="sf-email"] input');
    await b.click("dialog[open] .actions button", "Update preview");
    await b.wait(() => document.querySelector('dialog[open] [data-entry="sf-email"]')?.innerText.includes("replacing the shared placement"), "a confirmed replacement");
    await b.c(() => {
      const real = window.fetch;
      window.fetch = async (...args) => {
        const answer = await real(...args);
        if (!String(args[1]?.body).includes('"fingerprint"')) return answer;
        window.fetch = real;
        throw new TypeError("The answer was lost (test)");
      };
    });
    await b.click("dialog[open] .actions button.primary", "Import");
    await b.wait(() => !!document.querySelector('dialog[open] .importGrouping[data-step="unknown"]'), "a lost answer isn't taken for a result");
    const recorded = await owner(ROUTE);
    await b.click('dialog[open] [aria-label="Close"]');
    await b.click(".orgNotice button", "Show the import");
    await b.click("dialog[open] .actions button.primary", "Check the result");
    await b.wait(() => !!document.querySelector('dialog[open] .importGrouping[data-step="done"]'), "the repeat answers what was recorded");
    const after = await owner(ROUTE);
    check(after.revision === recorded.revision && after.workstreams.length === recorded.workstreams.length, "the repeat changed nothing");
    check(after.tasks.find((t) => t.task === "sf-search").workstream === launch, "the label goes to the renamed workstream, not to a second one");
    check((await b.stored()) === second, "the second browser's copy is as it was");
    await b.click('dialog[open] [aria-label="Close"]');

    // Save grouping and Display under write the ledger, and a taken name is refused in words.
    await b.click(".projectNav>.line button[title]", "storefront");
    await b.click(".listing", "Launch");
    await b.click("#sf-search .selectTask");
    const submit = (stream) =>
      b.c((name) => {
        document.querySelector("input[name=stream]").value = name;
        document.querySelector(".detailScroll form").requestSubmit();
      }, stream);
    await submit("Orders");
    await b.wait(() => !!document.querySelector(".workspaceRoot")?.innerText.includes("“Orders” exists already"), "a taken name isn't matched");
    await submit("History");
    await b.wait(() => document.querySelector(".titleLine h1")?.textContent === "History", "a new workstream from Save grouping");
    await b.click(".streamNav .person", "Synthetic author");
    await b.wait(() => document.querySelector('select[aria-label="Display under"]')?.selectedOptions[0].text.includes("Handoffs"), "the imported choice in Display under");
    await b.choose('select[aria-label="Display under"]', "");
    check((await owner(ROUTE)).sessions.find((s) => s.session === author)?.target.kind === "workstream", "choosing a place only shows what it does");
    await b.click(".placing button", "Save placement");
    await b.wait(() => /Unassigned\s*1$/.test(document.querySelector(".collections summary")?.innerText.trim() ?? ""), "Display under saves Unassigned");
    check((await owner(ROUTE)).sessions.find((s) => s.session === author)?.target.kind === "unassigned", "the choice is in the ledger");
    check((await b.stored()) === second, "nothing was written to the browser's copy");

    // A browser that follows the engine becomes read-only when the route fails, and the conversation stays usable.
    for (const [redirect, what] of [
      ["/api/v1/none", "an engine without the route"],
      ["/", "an answer that can't be read"],
    ]) {
      b.net.redirect = redirect;
      await b.reload();
      await b.wait(() => !!document.querySelector(".orgNotice")?.innerText.includes("can't be changed now"), what + " leaves it read-only");
      check((await b.stored()) === second, "nothing local was written");
    }
    b.net.redirect = "";
    await b.click(".orgNotice button", "Try again");
    await b.wait(() => !document.querySelector(".orgNotice"), "it recovers");

    // An older engine: a browser that never followed one keeps its own grouping, writable, with a notice.
    const own = grouping([["sf-email", "Mine", "Tasks"]]);
    const old = await browser("older", own);
    old.net.redirect = "/api/v1/none";
    await old.reload();
    await old.wait(() => !!document.querySelector(".orgNotice")?.innerText.includes("saved in this browser only"), "the older engine's notice");
    await old.click(".projectNav>.line button[title]", "storefront");
    await old.click(".listing", "Mine");
    await old.click("#sf-email .selectTask");
    await old.c(() => {
      document.querySelector("input[name=stream]").value = "Still mine";
      document.querySelector(".detailScroll form").requestSubmit();
    });
    await old.wait(() => document.querySelector(".titleLine h1")?.textContent === "Still mine", "it saves as before");
    check((await old.stored()).includes("Still mine") && old.posts.length === 0, "in this browser only");
    // The same browser with the newer engine: the choice is offered, and the shared grouping can be used as it is.
    old.net.redirect = "";
    await old.reload();
    await old.click('.orgNotice[data-pending="true"] button', "Use the shared grouping");
    await old.wait(inNav, "the shared grouping without an import", "Launch");
    check((await old.stored()).includes("Still mine") && old.posts.length === 0, "its own grouping is kept and wasn't sent");
  })
  .then(
    () => app.exit(0),
    (e) => {
      console.error(e.message.replace(/pair=[^ ]+/g, "pair=..."));
      app.exit(1);
    },
  );
