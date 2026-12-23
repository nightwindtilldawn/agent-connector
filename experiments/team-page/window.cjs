// The preview window for capture.mjs: opens the Team page on its sample data in every state, in light and dark, at
// three widths, and saves what it shows. It checks that the Team view is absent while Team is off, that nothing is
// wider than the page, and that the page can be used from the keyboard.
const { app, BrowserWindow, session } = require("electron");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

const OUT = process.env.TEAM_PREVIEW_OUT;
const ORIGIN = process.env.TEAM_PREVIEW_ORIGIN;
const ALL = ["run", "no-run", "no-leader", "leader-closed", "reappoint", "subscription-only", "paused", "paused-all", "limit", "nothing", "ended"];
const STATES = process.env.TEAM_PREVIEW_STATES ? process.env.TEAM_PREVIEW_STATES.split(",") : ALL;
const WIDTHS = [1440, 1024, 390];
const HEIGHT = 900;

app.setPath("userData", process.env.TEAM_PREVIEW_PROFILE);
app.disableHardwareAcceleration();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app
  .whenReady()
  .then(async () => {
    session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
      if (details.url.startsWith(ORIGIN + "/")) details.requestHeaders.Authorization = `Bearer ${process.env.TEAM_PREVIEW_BEARER}`;
      callback({ requestHeaders: details.requestHeaders });
    });
    const w = new BrowserWindow({ show: false, width: 1440, height: HEIGHT, webPreferences: { offscreen: true, backgroundThrottling: false } });
    w.webContents.setFrameRate(30);
    const run = (code) =>
      w.webContents.executeJavaScript(code).catch((e) => {
        throw Error(`${e.message}\n  in: ${code.slice(0, 200)}`);
      });
    const wait = async (code, what = code) => {
      for (let i = 0; i < 120; i++) {
        if (await run(`Boolean(${code})`)) return;
        await sleep(80);
      }
      throw Error(`Timed out: ${what}. The page shows: ${await run("document.body.innerText.slice(0, 600)")}`);
    };
    // Paths under the preview's temporary folder or the user's profile never reach a picture.
    const mask = () =>
      run(`(() => {
        const swap = (s) => s.split(${JSON.stringify(process.env.TEAM_PREVIEW_TEMP)}).join("C:\\\\Example").split(${JSON.stringify(process.env.TEAM_PREVIEW_HOME)}).join("%USERPROFILE%");
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.nodeValue.includes(":\\\\")) n.nodeValue = swap(n.nodeValue);
        for (const el of document.querySelectorAll("[title]")) if (el.title.includes(":\\\\")) el.title = swap(el.title);
      })()`);
    const shot = async (name, full = true) => {
      await mask();
      const [width] = w.getSize();
      // The whole page, not only what fits the window: the content column grows to its full height for the picture.
      const height = full ? Math.min(6000, Math.max(HEIGHT, (await run("(() => { const c = document.querySelector('.team')?.closest('.content'); return c ? c.scrollHeight + c.getBoundingClientRect().top + 24 : document.documentElement.scrollHeight; })()")) | 0)) : HEIGHT;
      w.setSize(width, height);
      await sleep(350);
      writeFileSync(join(OUT, `${name}.png`), (await w.webContents.capturePage()).toPNG());
      w.setSize(width, HEIGHT);
    };
    const failures = [];
    const click = (code, what) => run(`(() => { const el = ${code}; if (!el) throw Error("Nothing to click: ${what}"); el.click(); })()`);
    const projectButton = `[...document.querySelectorAll("button.wb-btn")].find((b) => b.title && b.textContent.trim() === "my-app")`;
    const openProject = async () => {
      await wait(projectButton, "the project in the navigation");
      await click(projectButton, "the project");
      await wait(`[...document.querySelectorAll("h1")].some((h) => h.textContent === "my-app")`, "the project's page");
    };
    const load = async (query, theme) => {
      await run(`localStorage.setItem("theme", ${JSON.stringify(theme)}); void 0`).catch(() => {});
      await w.loadURL(`${ORIGIN}/?view=workspace${query}`);
      await wait("document.querySelector('[aria-label=Settings]')", "the workbench");
    };

    // 1. Team off: the project's page has no Team control and no Team page, sample switch or not.
    await w.loadURL(`${ORIGIN}/?view=workspace&team-sample=run#pair=${process.env.TEAM_PREVIEW_PAIR}`);
    await wait("document.querySelector('[aria-label=Settings]')", "the workbench");
    await openProject();
    if (await run(`Boolean(document.querySelector('[aria-label="Project view"]') || document.querySelector(".team"))`)) failures.push("Team off: the project's page shows a Team control");
    await shot("team-off-light-1440", false);

    // 2. The owner turns Team on (the engine's settings decision); the control appears, and Team is not where the page opens.
    process.send("team-on");
    await wait(`document.querySelector('[aria-label="Project view"]')`, "the Team control after turning Team on");
    if (await run(`Boolean(document.querySelector(".team"))`)) failures.push("Team on: the Team view opened by itself");
    if ((await run(`document.querySelector('[aria-label="Project view"] [aria-checked=true]').textContent`)) !== "Workstreams") failures.push("Team on: Workstreams is not the view shown first");

    const openTeam = async () => {
      await openProject();
      await wait(`document.querySelector('[aria-label="Project view"]')`, "the project view control");
      await click(`[...document.querySelectorAll('[aria-label="Project view"] [role=radio]')].find((b) => b.textContent === "Team")`, "Team");
      await wait(`document.querySelector(".team-body")`, "the Team page");
    };

    // 3. Without the switch, this engine has no Team routes: the page says so, and shows no sample data.
    await load("", "light");
    await openProject();
    await click(`[...document.querySelectorAll('[aria-label="Project view"] [role=radio]')].find((b) => b.textContent === "Team")`, "Team");
    await wait(`document.querySelector(".team .ui-notice")?.textContent.includes("Team isn't in this engine yet")`, "the notice of an engine without Team");
    if (await run(`document.body.innerText.includes("Login fixes")`)) failures.push("No switch: sample data is shown");
    await shot("team-unbuilt-light-1440", false);

    // 4. Every state, theme and width.
    for (const state of STATES) {
      for (const theme of ["light", "dark"]) {
        for (const width of WIDTHS) {
          w.setSize(width, HEIGHT);
          await load(`&team-sample=${state}`, theme);
          if (width < 760) {
            // A narrow window shows the navigation as a drawer: open it, choose the project, and it closes again.
            if (!(await run(`Boolean(${projectButton})`))) await click(`document.querySelector('[aria-label="Open navigation"]')`, "Open navigation");
          }
          await openTeam();
          await sleep(150);
          const wide = await run(`(() => {
            const page = document.querySelector(".team"); const limit = page.getBoundingClientRect().right + 1;
            return [...page.querySelectorAll("*")].filter((el) => el.getBoundingClientRect().right > limit && el.getBoundingClientRect().width > 0).slice(0, 5).map((el) => el.className || el.tagName);
          })()`);
          if (wide.length) failures.push(`${state} ${theme} ${width}: wider than the page: ${wide.join(", ")}`);
          await shot(`team-${state}-${theme}-${width}`);
        }
      }
    }

    // 5. The other tab, with a task opened from Needs you, in both themes.
    for (const theme of ["light", "dark"]) {
      w.setSize(1440, HEIGHT);
      await load("&team-sample=run", theme);
      await openTeam();
      await click(`[...document.querySelectorAll(".team-side button")].find((b) => b.textContent === "View task and rubric")`, "View task and rubric");
      await wait(`document.querySelector(".team-task[open]")`, "the opened task");
      await shot(`team-run-tasks-${theme}-1440`);
    }

    // 6. Keyboard: Tab reaches the page's controls in order with a visible focus outline, arrows move the filter and
    // the tabs, Enter opens a disclosure, and a confirmation takes Escape.
    w.setSize(1440, HEIGHT);
    await load("&team-sample=run", "light");
    await openTeam();
    w.webContents.debugger.attach("1.3");
    await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    const key = async (keyCode, modifiers = []) => {
      w.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      // Enter activates a button or a disclosure on its character, as a keyboard sends it.
      if (keyCode === "Return") w.webContents.sendInputEvent({ type: "char", keyCode: "\r", modifiers });
      w.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
      await sleep(60);
    };
    await run(`document.querySelector(".team .ui-btn, .team button").focus(); void 0`);
    const seen = [];
    let unringed = 0;
    for (let i = 0; i < 60; i++) {
      const at = await run(`(() => { const el = document.activeElement; if (!el || !el.closest(".team")) return null;
        const s = getComputedStyle(el); return { name: (el.getAttribute("aria-label") || el.textContent || el.tagName).trim().slice(0, 40), ring: s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0 }; })()`);
      if (!at) break;
      seen.push(at.name);
      if (!at.ring) unringed++;
      await key("Tab");
    }
    // "Make leader" and "Set limit" are disabled until the choice or the number changes, so Tab passes them by.
    for (const wanted of ["Pause all", "All workstreams", "Claude Code · Lead the login work", "Conversation", "View rubric", "Original reply", "Approve", "Decline", "Approve as it now stands", "Dismiss", "INPUT", "Pause this run", "Stop run", "Wake-ups waiting"])
      if (!seen.some((name) => name.startsWith(wanted))) failures.push(`Keyboard: Tab never reached "${wanted}" (reached: ${seen.join(" | ")})`);
    if (unringed) failures.push(`Keyboard: ${unringed} focused controls showed no focus outline`);
    // Arrow keys move the workstream filter, and the heading follows.
    await run(`document.querySelector(".team-streams [role=radio][aria-checked=true]").focus(); void 0`);
    await key("Down");
    await wait(`document.querySelector(".team-main-head h2").textContent === "Login fixes"`, "the filter moved by the arrow key");
    await key("Up");
    await wait(`document.querySelector(".team-main-head h2").textContent === "All workstreams"`, "the filter moved back");
    // Arrow keys move between Conversation and Tasks and rubrics.
    await run(`document.querySelector(".team-main-head [role=radio][aria-checked=true]").focus(); void 0`);
    await key("Right");
    await wait(`document.querySelector(".team-tasks")`, "Tasks and rubrics by the arrow key");
    // Enter opens a task's rubric.
    await run(`document.querySelector(".team-task > summary").focus(); void 0`);
    await key("Return");
    await wait(`document.querySelector(".team-task").open`, "a task opened with Enter");
    // Decline asks first; Escape cancels and focus returns to the button that asked.
    await run(`[...document.querySelectorAll(".team-side button")].find((b) => b.textContent === "Decline").focus(); void 0`);
    await key("Return");
    await wait(`document.querySelector(".team-side .ui-confirm") && document.activeElement.textContent === "Cancel"`, "the confirmation, with focus on Cancel");
    await shot("team-run-confirm-light-1440");
    await key("Escape");
    await wait(`!document.querySelector(".team-side .ui-confirm") && document.activeElement.textContent === "Decline"`, "focus back on Decline after Escape");
    // Pressing a control on sample data sends nothing and says so.
    await run(`[...document.querySelectorAll(".team-side button")].find((b) => b.textContent === "Approve").focus(); void 0`);
    await key("Return");
    await wait(`[...document.querySelectorAll(".team .ui-field-message, .team [class*=message]")].some((m) => m.textContent.includes("This is sample data. Nothing was changed."))`, "the sample notice after Approve");
    console.log(`Team page: Tab reached ${seen.length} controls, each with a focus outline; arrows, Enter and Escape work.`);

    if (failures.length) {
      console.error(failures.join("\n"));
      return app.exit(1);
    }
    console.log("Team page checks passed.");
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
