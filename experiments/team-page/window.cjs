// The preview window for capture.mjs: a hidden window that opens the workbench on a private engine, presses what the
// owner would press, saves what it shows, and checks it: nothing of Team while Team is off, nothing wider than the
// page, and every control usable from the keyboard.
const { app, BrowserWindow, session } = require("electron");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

const OUT = process.env.TEAM_PREVIEW_OUT;
const ONLY = process.env.TEAM_PREVIEW_ONLY.split(",");
const ALL = ["run", "no-run", "no-leader", "leader-closed", "reappoint", "subscription-only", "paused", "paused-all", "limit", "nothing", "ended"];
const STATES = process.env.TEAM_PREVIEW_STATES ? process.env.TEAM_PREVIEW_STATES.split(",") : ALL;
const WIDTHS = [1440, 1024, 390];
const THEMES = ["light", "dark"];
const HEIGHT = 900;

app.setPath("userData", process.env.TEAM_PREVIEW_PROFILE);
app.disableHardwareAcceleration();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const waiting = new Map();
let asked = 0;
process.on("message", ({ id, answer, error }) => {
  const { done, fail } = waiting.get(id);
  waiting.delete(id);
  if (error) fail(Error(error));
  else done(answer);
});
const ask = (message) =>
  new Promise((done, fail) => {
    waiting.set(++asked, { done, fail });
    process.send({ id: asked, ...message });
  });

app
  .whenReady()
  .then(async () => {
    const bearers = new Map();
    session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const bearer = bearers.get(new URL(details.url).origin);
      if (bearer) details.requestHeaders.Authorization = `Bearer ${bearer}`;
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
      // On the Team page, what it says first and its right side: a card or the run's status is what most steps wait for.
      const shown = `[...document.querySelectorAll(".team > .ui-notice, .team-side")].map((e) => e.textContent).join(" | ") || document.body.innerText.slice(0, 1500)`;
      throw Error(`Timed out: ${what}. The page shows: ${await run(shown)}`);
    };
    const failures = [];
    const saved = [];
    // Paths under the preview's temporary folder or the user's profile never reach a picture.
    const mask = () =>
      run(`(() => {
        const swap = (s) => s.split(${JSON.stringify(process.env.TEAM_PREVIEW_TEMP)}).join("C:\\\\Example").split(${JSON.stringify(process.env.TEAM_PREVIEW_HOME)}).join("%USERPROFILE%").replace(/Example\\\\\\d+\\\\Example/g, "Example");
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.nodeValue.includes(":\\\\")) n.nodeValue = swap(n.nodeValue);
        for (const el of document.querySelectorAll("[title]")) if (el.title.includes(":\\\\")) el.title = swap(el.title);
        for (const el of document.querySelectorAll("input[readonly]")) if (el.value.includes(":\\\\")) el.value = swap(el.value);
      })()`);
    const picture = async (full = true) => {
      await mask();
      const [width] = w.getSize();
      // The whole page, not only what fits the window: the content column grows to its full height for the picture.
      const height = full
        ? Math.min(
            6000,
            Math.max(
              HEIGHT,
              (await run(
                "(() => { const c = document.querySelector('.team')?.closest('.content'); return c ? c.scrollHeight + c.getBoundingClientRect().top + 24 : document.documentElement.scrollHeight; })()",
              )) | 0,
            ),
          )
        : HEIGHT;
      w.setSize(width, height);
      await sleep(350);
      const image = await w.webContents.capturePage();
      w.setSize(width, HEIGHT);
      return image;
    };
    const save = (name, image) => {
      writeFileSync(join(OUT, `${name}.png`), image.toPNG());
      saved.push(name);
    };
    const shot = async (name, full = true) => save(name, await picture(full));

    // ---- the page's parts ----
    const button = (text, inside = "") => `[...document.querySelectorAll(${JSON.stringify(`${inside} button`)})].find((b) => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled)`;
    const radio = (group, text) => `[...document.querySelectorAll('[aria-label=${JSON.stringify(group)}] [role=radio]')].find((b) => b.textContent === ${JSON.stringify(text)})`;
    const field = (label, inside = ".team") =>
      `(() => { const l = [...document.querySelectorAll(${JSON.stringify(`${inside} label`)})].find((x) => x.textContent.trim() === ${JSON.stringify(label)}); return l && document.getElementById(l.htmlFor); })()`;
    const click = async (code, what) => {
      await wait(code, what);
      await run(`${code}.click(); void 0`);
    };
    /** Types into a field as a person's input reaches React: the native setter, then the event. */
    const type = async (code, text, what) => {
      await wait(code, what);
      await run(`(() => { const el = ${code}; const proto = { TEXTAREA: HTMLTextAreaElement, SELECT: HTMLSelectElement }[el.tagName] ?? HTMLInputElement;
        Object.getOwnPropertyDescriptor(proto.prototype, "value").set.call(el, ${JSON.stringify(text)}); el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true })); })()`);
    };
    const option = (label, text, inside) => `(() => { const f = ${field(label, inside)}; return f && [...f.options].find((o) => o.textContent.startsWith(${JSON.stringify(text)}))?.value; })()`;
    const choose = async (label, text, inside) => {
      await wait(option(label, text, inside), `${text} in ${label}`);
      await type(field(label, inside), await run(option(label, text, inside)), label);
    };
    const says = (text, inside = ".team") => `document.querySelector(${JSON.stringify(inside)})?.textContent.includes(${JSON.stringify(text)})`;

    const card = (title) => `[...document.querySelectorAll(".team-side .ui-card")].find((c) => c.textContent.includes(${JSON.stringify(title)}))`;
    const inCard = (title, text) => `[...(${card(title)}?.querySelectorAll("button") ?? [])].find((b) => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled)`;

    // ---- getting there ----
    let origin = "";
    const open = async (options) => {
      const opened = await ask({ world: options });
      origin = opened.origin;
      bearers.set(origin, opened.bearer);
      w.setSize(1440, HEIGHT);
      await w.loadURL(`${origin}/?view=workspace#pair=${opened.pair}`);
      await wait("document.querySelector('[aria-label=Settings]')", "the workbench");
    };
    const load = async (query, theme) => {
      await run(`localStorage.setItem("theme", ${JSON.stringify(theme)}); void 0`).catch(() => {});
      await w.loadURL(`${origin}/?view=workspace${query}`);
      await wait("document.querySelector('[aria-label=Settings]')", "the workbench");
    };
    const projectButton = `[...document.querySelectorAll("button.wb-btn")].find((b) => b.title && b.textContent.trim() === "my-app")`;
    const openProject = async () => {
      // A narrow window shows the navigation as a drawer: open it, choose the project, and it closes again.
      if (w.getSize()[0] < 760 && !(await run(`Boolean(${projectButton})`))) await click(`document.querySelector('[aria-label="Open navigation"]')`, "Open navigation");
      await click(projectButton, "the project in the navigation");
      await wait(`[...document.querySelectorAll("h1")].some((h) => h.textContent === "my-app")`, "the project's page");
    };
    const openTeam = async () => {
      await openProject();
      await click(radio("Project view", "Team"), "Team");
      await wait(`document.querySelector(".team-body")`, "the Team page");
    };
    const tab = (name) => click(radio("What to show", name), name);
    const tooWide = async (name) => {
      const wide = await run(`(() => {
        const page = document.querySelector(".team"); const limit = page.getBoundingClientRect().right + 1;
        return [...page.querySelectorAll("*")].filter((el) => el.getBoundingClientRect().right > limit && el.getBoundingClientRect().width > 0).slice(0, 5).map((el) => el.className || el.tagName);
      })()`);
      if (wide.length) failures.push(`${name}: wider than the page: ${wide.join(", ")}`);
    };
    /** One state of the engine, in each theme and width. `prepare` brings the page to what the picture is of. */
    const real = async (name, prepare = async () => {}) => {
      for (const theme of THEMES)
        for (const width of WIDTHS) {
          w.setSize(width, HEIGHT);
          await load("", theme);
          await openTeam();
          await prepare();
          await sleep(150);
          await tooWide(`real-${name}-${theme}-${width}`);
          if (await run(`Boolean(document.querySelector(".team[data-sample]")) || ${says("made-up")}`)) failures.push(`${name}: the engine's own data is marked as made up`);
          await shot(`real-${name}-${theme}-${width}`);
        }
      w.setSize(1440, HEIGHT);
      await load("", "light");
      await openTeam();
    };

    // ---- the keyboard's parts ----
    const keyed = async (on) => {
      if (!on) return w.webContents.debugger.detach();
      w.webContents.debugger.attach("1.3");
      await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    };
    const key = async (keyCode, modifiers = []) => {
      w.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      // Enter activates a button or a disclosure on its character, as a keyboard sends it.
      if (keyCode === "Return") w.webContents.sendInputEvent({ type: "char", keyCode: "\r", modifiers });
      w.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
      await sleep(60);
    };
    /** Tab from the page's first button to its end: each control named here is reached, and every one shows a focus outline. */
    const walk = async (wanted) => {
      await run(`document.querySelector(".team button").focus(); void 0`);
      const seen = [];
      let unringed = 0;
      for (let i = 0; i < 120; i++) {
        const at = await run(`(() => { const el = document.activeElement; if (!el || !el.closest(".team")) return null;
          const s = getComputedStyle(el); const label = el.id && document.querySelector('label[for="' + el.id + '"]');
          return { name: (el.getAttribute("aria-label") || label?.textContent || el.textContent || el.tagName).trim().slice(0, 60), ring: s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0 }; })()`);
        if (!at) break;
        seen.push(at.name);
        if (!at.ring) unringed++;
        await key("Tab");
      }
      for (const name of wanted) if (!seen.some((s) => s.startsWith(name))) failures.push(`Keyboard: Tab never reached "${name}" (reached: ${seen.join(" | ")})`);
      if (unringed) failures.push(`Keyboard: ${unringed} focused controls showed no focus outline`);
      return seen;
    };

    // ---- Team off ----
    if (ONLY.includes("off")) {
      /** The same pages in each build: the project, its details with every part opened but the policies, and the plan. */
      const pages = async () => {
        const out = {};
        for (const theme of THEMES)
          for (const width of WIDTHS) {
            w.setSize(width, HEIGHT);
            await load("", theme);
            await sleep(200);
            out[`home-${theme}-${width}`] = (await picture(false)).toBitmap();
            await openProject();
            await sleep(200);
            const team = await run(`Boolean(document.querySelector('[aria-label="Project view"]') || document.querySelector(".team") || document.querySelector(".policyEditor")?.open)`);
            if (team) failures.push(`Team off, ${theme} ${width}: something of Team is shown`);
            const image = await picture(false);
            out[`project-${theme}-${width}`] = image.toBitmap();
            if (theme === "light" && width === 1440) out.shown = image;
            // The same with "Edit policies" open, whole. The one thing Team adds there is its own control: it must be the
            // only difference, so it is taken out before the two builds are compared.
            if (!(await run(`Boolean(document.querySelector(".policyEditor > summary"))`))) await click(`document.querySelector('[aria-label="Open inspector"]')`, "the project's details");
            await click(`document.querySelector(".policyEditor > summary")`, "Edit policies");
            await run(`document.querySelector(".policyEditor").scrollIntoView({ block: "start" }); void 0`);
            const own = await run(`(() => { const l = [...document.querySelectorAll(".policyEditor label")].filter((x) => x.textContent.trim() === "Team"); for (const x of l) x.closest(".ui-field").style.display = "none"; return l.length; })()`);
            (out.controls ??= []).push(own);
            await sleep(200);
            out[`policies-${theme}-${width}`] = (await picture(false)).toBitmap();
          }
        return out;
      };
      await open({ web: "this" });
      const mine = await pages();
      save("team-off-light-1440", mine.shown);
      // The switch for made-up data shows nothing where Team is off.
      w.setSize(1440, HEIGHT);
      await load("&team-sample=run", "light");
      await openProject();
      if (await run(`Boolean(document.querySelector('[aria-label="Project view"]') || document.querySelector(".team"))`)) failures.push("Team off: the sample switch shows a Team control");
      if (process.env.TEAM_PREVIEW_AGAINST) {
        await open({ web: "other" });
        const other = await pages();
        const names = Object.keys(mine).filter((n) => n !== "shown" && n !== "controls");
        if (mine.controls.some((n) => n !== 1) || other.controls.some((n) => n !== 0)) failures.push(`Team off: Edit policies has ${mine.controls} Team controls here and ${other.controls} in the other build`);
        const differ = names.filter((n) => !mine[n].equals(other[n]));
        if (differ.length) failures.push(`Team off: not the same pixels as the other build: ${differ.join(", ")}`);
        else console.log(`Team off: ${names.length} pages are the same as in the other build, pixel for pixel. In "Edit policies" that is with the Team control taken out: it is the one thing added.`);
      }

      // Pause all holds every project's messages, so it shows, and can be lifted, with Team off everywhere.
      await open({ web: "this" });
      await ask({ step: "paused-team-off" });
      const paused = `document.querySelector(".app-paused")`;
      /** Under the top bar, across the window, covered by nothing, and the view fills what is left below it. */
      const inPlace = async (name, view) => {
        const bar = await run(`(() => {
          const el = ${paused}; const r = el.getBoundingClientRect(); const shown = document.querySelector(${JSON.stringify(view)})?.getBoundingClientRect();
          const free = [0.1, 0.5, 0.9].every((x) => el.contains(document.elementFromPoint(innerWidth * x, r.top + r.height / 2)));
          return { across: r.left === 0 && Math.round(r.right) === innerWidth, under: r.top >= document.querySelector(".topbar").getBoundingClientRect().bottom - 1, free, below: shown && Math.round(shown.top - r.bottom), end: shown && Math.round(shown.bottom - innerHeight) };
        })()`);
        if (!bar.across || !bar.under || !bar.free || Math.abs(bar.below ?? 9) > 1 || Math.abs(bar.end ?? 9) > 1) failures.push(`Pause all, ${name}: out of place: ${JSON.stringify(bar)}`);
      };
      for (const theme of THEMES)
        for (const width of WIDTHS) {
          w.setSize(width, HEIGHT);
          await load("", theme);
          await wait(paused, "Pause all at the top of the workbench");
          await openProject();
          if (await run(`Boolean(document.querySelector('[aria-label="Project view"]'))`)) failures.push("Team off: the pause brings the Team view back");
          await inPlace(`${theme} ${width}`, ".workspaceRoot");
          await shot(`paused-team-off-${theme}-${width}`, false);
        }
      w.setSize(1440, HEIGHT);
      await load("", "light");
      for (const view of ["messages", "stats", "sessions"]) {
        await w.loadURL(`${origin}/?view=${view}`);
        await wait(paused, `Pause all on ${view}`);
        await sleep(200);
        await inPlace(view, ".sidebar");
        await shot(`paused-${view}-light-1440`, false);
      }
      await load("", "light");
      await click(button("Resume all", ".app-paused"), "Resume all");
      await wait(`!${paused}`, "the pause gone");
      await ask({ step: "resumed" });

      // An engine with the setting and without the Team routes.
      await open({ team: false });
      await ask({ step: "team-on" });
      await load("", "light");
      await openProject();
      await click(radio("Project view", "Team"), "Team");
      await wait(says("Team isn't in this engine yet"), "the notice of an engine without Team");
      if (await run(`document.body.innerText.includes("Fix the reset")`)) failures.push("No Team routes: made-up data is shown");
      await shot("team-unbuilt-light-1440", false);
    }

    // ---- the engine's own data, the owner's part pressed in the page ----
    if (ONLY.includes("real") || ONLY.includes("keys")) {
      const pictures = ONLY.includes("real") ? real : async () => {};
      await open({ web: "this" });
      await load("", "light");
      await openProject();
      const policies = ".policyEditor";
      const openPolicies = async () => {
        if (!(await run(`document.querySelector("${policies}")?.open`))) await click(`document.querySelector("${policies} > summary")`, "Edit policies");
      };
      await openPolicies();
      await choose("Team", "Ask", policies);
      await wait(says("Not changed yet · Off to Ask", policies), "what turning Team on does");
      await run(`document.querySelector("${policies} .ui-notice").scrollIntoView({ block: "center" }); void 0`);
      if (ONLY.includes("real")) await shot("real-setting-light-1440", false);
      await click(button("Change to Ask", policies), "Change to Ask");
      await wait(`document.querySelector('[aria-label="Project view"]')`, "the Team control after turning Team on");
      if (await run(`Boolean(document.querySelector(".team"))`)) failures.push("Team on: the Team view opened by itself");
      if ((await run(`document.querySelector('[aria-label="Project view"] [aria-checked=true]').textContent`)) !== "Workstreams") failures.push("Team on: Workstreams is not the view shown first");
      await openTeam();
      await wait(says("A run needs a leader. Choose one under Leader first."), "why no run can start");
      await pictures("no-leader");

      await choose("Choose a leader", "Claude Code · Lead the login work");
      await click(button("Make leader", ".team"), "Make leader");
      await wait(`document.querySelector(".team-leader").textContent.includes("Ready")`, "the leader appointed");
      await type(field("Start a run"), "Get login stable by Friday, and keep the mobile build moving.", "the goal");
      await type(field("Turn limit"), "20", "the turn limit");
      await click(button("Start run", ".team"), "Start run");
      await wait(says("This run needs a plan"), "the started run");
      await ask({ step: "talk" });
      await wait(says("Login comes first."), "the leader's own words");
      // Nothing says who typed into the leader's conversation, so only the goal is the owner's.
      const authors = await run(`[...document.querySelectorAll(".team-talk .team-meta")].map((m) => m.textContent.split(" · ")[0])`);
      if (JSON.stringify(authors) !== JSON.stringify(["You", "Message to the leader", "Leader"])) failures.push(`The conversation names ${authors.join(", ")}`);
      await pictures("needs-plan");

      await ask({ step: "propose" });
      await wait(says("Approve the plan?"), "the plan under Needs you");
      await pictures("plan", () => tab("Plan"));
      await tab("Plan");
      await click(button("Edit", ".team-main"), "Edit");
      await type(field("Title", ".team-task-fields"), "Fix the reset email bug everywhere", "a task's title");
      const editing = async () => {
        await tab("Plan");
        await click(button("Edit", ".team-main"), "Edit");
        await type(field("Title", ".team-task-fields"), "Fix the reset email bug everywhere", "a task's title");
      };
      await pictures("plan-edit", editing);
      if (ONLY.includes("real")) await editing();
      // The owner's text stays while the page reads its data again, and while another part of it is looked at.
      await ask({ step: "talk" });
      await tab("Conversation");
      await tab("Plan");
      if ((await run(`${field("Title", ".team-task-fields")}.value`)) !== "Fix the reset email bug everywhere") failures.push("The unsaved edit was lost when the page changed");
      // It outlasts an engine that stops answering, which takes the page away, and the page opens on it again.
      await ask({ step: "away" });
      await wait(`document.body.innerText.includes("Workspace unavailable") && !document.querySelector(".team")`, "the page taken away");
      await ask({ step: "back" });
      await wait(projectButton, "the workbench back");
      if (!(await run(`Boolean(document.querySelector(".team-body"))`))) await openTeam();
      await wait(field("Title", ".team-task-fields"), "the unsaved edit, open again");
      if ((await run(`${field("Title", ".team-task-fields")}.value`)) !== "Fix the reset email bug everywhere") failures.push("The unsaved edit was lost when the engine went away");
      if (ONLY.includes("real")) await shot("real-edit-kept-light-1440");
      await click(button("Save as the next revision", ".team"), "Save as the next revision");
      await wait(says("Approve revision 2 of the plan?", ".team-main"), "the owner's revision");

      // Decline is opened on revision 2 while another window saves revision 3: nothing is declined, and the page says so.
      await click(button("Decline", ".team-main"), "Decline");
      await wait(`document.querySelector(".team-main .ui-confirm")`, "the question about revision 2");
      await ask({ step: "other-window" });
      await wait(says("Approve revision 3 of the plan?", ".team-main"), "the other window's revision");
      await wait(`!document.querySelector(".team-main .ui-confirm")`, "the question about revision 2 closed");
      if (!(await run(says("so the question was closed. Nothing was done.", ".team-main")))) failures.push("Decline: the page doesn't say why its question closed");
      await ask({ step: "still-waits" });
      if (ONLY.includes("real")) await shot("real-plan-moved-light-1440");

      await ask({ step: "take-name" });
      await wait(says("This revision can't be approved as it is"), "the conflict");
      if (await run(`Boolean(${button("Approve", ".team-main")})`)) failures.push("A plan with a conflict can be approved");
      await pictures("plan-conflict", () => tab("Plan"));
      await tab("Plan");
      await click(button("Edit", ".team-main"), "Edit");
      await choose("Workstream", "Login fixes");
      await click(button("Save as the next revision", ".team"), "Save as the next revision");
      await wait(says("Approve revision 4 of the plan?", ".team-main"), "the revision in the existing workstream");
      await click(button("Approve", ".team-main"), "Approve");
      // The engine offers the first task by itself: nobody is told to start it.
      await tab("Tasks and rubrics");
      await wait(says("Offered", ".team-tasks"), "the approved plan's first task, offered");
      await tab("Conversation");

      await ask({ step: "work" });
      await wait(says("Changed after approval"), "the work under way");
      await ask({ step: "interrupted" });
      // A good turn followed it, and it is still there.
      await wait(says("was interrupted", ".team-run"), "the turn that didn't finish");
      await pictures("working");
      await pictures("working-tasks", async () => {
        await click(button("View task and rubric", ".team-side"), "View task and rubric");
        await wait(`document.querySelector(".team-task[open]")`, "the opened task");
        await run(`for (const d of document.querySelectorAll(".team-task, .team-task details")) d.open = true; void 0`);
      });

      await pictures("working-reports", async () => {
        await wait(`document.querySelector(".team-updates details")`, "an update to open");
        await run(`for (const d of document.querySelectorAll(".team-updates details")) d.open = true; void 0`);
      });

      if (ONLY.includes("keys")) await keyboard();

      // The board has the new work and its approval, and the run's answer is still the one from before: for that moment
      // there is nothing to press.
      await run(`(() => {
        const real = window.fetch; let before = null;
        window.fetch = async (input, init) => {
          const runs = String(input?.url ?? input).includes("working-state/runs?") && (init?.method ?? "GET") === "GET";
          if (runs && window.holdRuns && before) return new Response(before, { status: 200, headers: { "content-type": "application/json" } });
          const answer = await real(input, init);
          if (runs && answer.ok) before = await answer.clone().text();
          return answer;
        };
      })()`);
      await ask({ step: "talk" });
      await sleep(400);
      await run("window.holdRuns = true; void 0");
      await ask({ step: "fixed" });
      await tab("Tasks and rubrics");
      await click(`document.querySelector(".team-task > summary")`, "the first task");
      await wait(says("This task just changed.", ".team-task"), "the task read two ways");
      if (await run(`Boolean(${button("Confirm it's done", ".team")})`)) failures.push("Work the owner isn't shown yet can be confirmed");
      if (ONLY.includes("real")) await shot("real-settling-light-1440");
      await run("window.holdRuns = false; void 0");
      await ask({ step: "talk" });
      await wait(`!${says("This task just changed.")}`, "both readings the same again");
      await wait(says("Sent back once, then approved.", ".team-task"), "what an earlier review did");
      if (ONLY.includes("real")) await shot("real-sent-back-light-1440");
      await tab("Conversation");
      // A turn of its worker didn't finish and what it changed wasn't measured, so the review doesn't complete it.
      await wait(says("A reviewer approved it."), "the approved work");
      await wait(says("What a turn of Codex · Auth changed wasn't measured.", ".team-side"), "why it is the owner's");
      await click(button("Pause this run", ".team"), "Pause this run");
      await wait(says("This run is paused"), "the paused run");
      await click(button("Resume this run", ".team"), "Resume this run");
      await ask({ step: "leader-gone" });
      await wait(says("This run lost its leader."), "the run without its leader");
      await wait(says("Choose who leads this run", ".team-side"), "the missing leader under Needs you");
      await pictures("lost-leader");
      await click(button("Choose a leader", ".team-side"), "Choose a leader");
      if (!(await run(`document.activeElement === ${field("Choose a leader", ".team-leader")}`))) failures.push("Choose a leader doesn't bring the list of sessions into focus");
      await choose("Choose a leader", "Claude Code · Lead the login work");
      await click(button("Make leader", ".team"), "Make leader");
      await wait(`document.querySelector(".team-leader").textContent.includes("Ready")`, "the run's new leader");
      await wait(says("Leader changed to Claude Code · Lead the login work."), "the new leader's line in the conversation");
      for (const kept of ["Login comes first.", "The run lost its leader."]) if (!(await run(says(kept)))) failures.push(`A new leader took "${kept}" out of the conversation`);
      await click(button("Stop run", ".team"), "Stop run");
      await click(`[...document.querySelectorAll(".team .ui-confirm button")].find((b) => b.textContent.trim() === "Stop run")`, "Stop run, confirmed");
      await wait(says("You stopped it."), "the stopped run");
      await wait(says("was interrupted", ".team-run"), "the turn that didn't finish, after the run");
      await pictures("ended");
      await ask({ step: "earlier-run" });
      await wait(says("Appoint the leader again", ".team-side"), "the prompt to appoint a leader from before Team again");
      await pictures("reappoint");
      await click(button("Appoint again as Team leader", ".team-side"), "Appoint again");
      await wait(`!${says("Appoint the leader again", ".team-side")}`, "the prompt gone");
      await wait(`document.querySelector(".team-leader").textContent.includes("Ready")`, "the leader appointed again");
      // A run led for one workstream has lost its leader: the project's leaders and sessions can't take it.
      await ask({ step: "lane-run" });
      await wait(says("This run is led for Login fixes only.", ".team-leader"), "the workstream's run without a leader");
      const pick = async () => {
        await choose("Choose a leader", "Claude Code · Docs and reviews");
        await wait(says("Give the session its role for that workstream first", ".team-leader"), "why the session can't take the run");
      };
      await pictures("lane-lost-leader", pick);
      await pick();
      if (await run(`Boolean(${button("Make leader", ".team-leader")})`)) failures.push("A workstream's run: a project leader can be appointed for it");
      console.log("Team page: Team on, a leader, a run, an edited plan, its approval, a pause, a new leader and a stop were all pressed in the page.");
    }

    // ---- what the engine does with a run's tasks by itself, and what it leaves to the owner ----
    if (ONLY.includes("work")) {
      await open({ web: "this" });
      await ask({ step: "rules-plan" });
      await load("", "light");
      await openProject();
      // Ask says that each claim waits for the owner. A run's own offers don't, and it is said there and beside Approve.
      await click(`document.querySelector(".policyEditor > summary")`, "Edit policies");
      await wait(says("In a team run, approving the plan is your approval", ".policyEditor"), "what Ask doesn't cover");
      await shot("real-ask-setting-light-1440", false);
      // Turning agent claims Off ends the run, which nothing on the board shows: it is named before the owner changes it.
      const claims = `[...document.querySelectorAll(".policyEditor label")].find((l) => l.textContent.trim().startsWith("Agent claims")).querySelector("select")`;
      await type(claims, "off", "Agent claims");
      await wait(says("The team run “Make signing in simpler.” ends, and can't be started again.", ".policyEditor"), "the run that Off ends");
      await run(`document.querySelector("[data-mode-change]").scrollIntoView({ block: "center" }); void 0`);
      await shot("real-claims-off-light-1440", false);
      await click(button("Keep Ask", ".policyEditor"), "Keep Ask");
      await openTeam();
      await tab("Plan");
      await wait(says("this approval counts for those claims, though agent claims are on Ask"), "the same beside Approve");
      await real("plan-ask", () => tab("Plan"));
      await ask({ step: "rules-run" });
      await tab("Conversation");
      const state = (title) => `[...document.querySelectorAll(".team-task")].find((t) => t.querySelector(".team-task-title").textContent.includes(${JSON.stringify(title)}))?.querySelector(".ui-badge").textContent`;
      await wait(says("A wake-up may not have arrived"), "the uncertain wake-up under Needs you");
      const shown = { sessions: "Yours to confirm", form: "Sent back twice", reset: "Done, after its review", hint: "In review", tablet: "Couldn't be offered", texts: "Nobody is acting on it", mail: "Offer declined" };
      const titles = { sessions: "Keep people signed in", form: "Shorten the sign-in form", reset: "Fix the reset email bug", hint: "strong password", tablet: "tablet layout", texts: "Translate the new texts", mail: "in the person's language" };
      await tab("Tasks and rubrics");
      // The last thing the step does to a task. The page reads the run before the wake-ups, so one read made meanwhile has the first without the second.
      await wait(`${state(titles.hint)} === ${JSON.stringify(shown.hint)}`, "the last task of the step in review");
      for (const [key, label] of Object.entries(shown)) if ((await run(state(titles[key]))) !== label) failures.push(`${titles[key]} reads "${await run(state(titles[key]))}", not "${label}"`);
      for (const text of ["“Accept the changed files”: its review can then complete it.", "db/migrations/0007_sessions.sql (migrations)", "src/mail/links.ts", "Waits a short while, to go with other events"]) if (!(await run(says(text)))) failures.push(`The page doesn't show "${text}"`);
      await real("yours");
      await real("yours-tasks", async () => {
        await tab("Tasks and rubrics");
        await run(`for (const d of document.querySelectorAll(".team-task")) d.open = true; void 0`);
      });
      await tab("Tasks and rubrics");

      // Every control that settles something is reached with Tab.
      await keyed(true);
      await walk(["Offer it again", "Confirm it's done", "Accept the changed files", "Decline it", "Let them go on", "Open its worker's conversation", "Accept the change", "Dismiss, and wake it again if needed", "Open its conversation", "View task and rubric", "Open in Plan"]);
      await keyed(false);

      // What can't be taken back is asked first, and Cancel does nothing.
      await click(inCard(titles.sessions, "Decline it"), "Decline it");
      await wait(`${card(titles.sessions)}.querySelector(".ui-confirm")`, "the question before declining");
      await shot("real-yours-decline-light-1440");
      await click(inCard(titles.sessions, "Cancel"), "Cancel");
      // Each is settled by its own card's control, and the card goes.
      const settles = async (title, text, then) => {
        await click(inCard(title, text), `${text}, for ${title}`);
        await wait(`!(${card(title)})`, `the card of ${title} gone`);
        if (then) await wait(`${state(title)} === ${JSON.stringify(then)}`, `${title} as ${then}`);
      };
      await settles("A wake-up may not have arrived", "Dismiss, and wake it again if needed");
      await settles(titles.sessions, "Confirm it's done", "Done");
      await settles(titles.form, "Let them go on", "Changes requested");
      await settles(titles.reset, "Accept the change", "Done, after its review");
      await settles(titles.mail, "Offer it again", "Offered");
      await ask({ step: "held-by-billing" });
      await wait(says("Billing holds some agents"), "what billing holds");
      await wait(says("Billing would refuse it", ".team-run"), "the wake-up billing holds");
      await real("settled");

      // What the owner set aside themselves keeps the run open, and each opens in Plan, also one that left the project.
      await ask({ step: "aside" });
      await wait(`${card(titles.tablet)}?.textContent.includes("You cancelled it")`, "the cancelled task under Needs you");
      await wait(`${card(titles.texts)}?.textContent.includes("You moved it out of this project")`, "the moved task under Needs you");
      await real("aside");
      await click(inCard(titles.texts, "Open in Plan"), "Open in Plan, for the moved task");
      await wait(`!document.querySelector(".team") && document.body.innerText.includes("Translate the new texts")`, "the moved task in Plan");
      await shot("real-aside-in-plan-light-1440", false);
      await load("", "light");
      await openTeam();

      // A session that no list has can be named by its key to lead.
      await run(`[...document.querySelectorAll(".team-leader details")].at(-1).open = true; void 0`);
      await type(field("Its key"), "codex:not-in-any-list", "Its key");
      await wait(says("Agent Connector checks this session when you make it leader", ".team-leader"), "that the session is checked");
      await wait(button("Make it leader", ".team-leader"), "Make it leader");
      await shot("real-leader-key-light-1440");
      await click(button("Make it leader", ".team-leader"), "Make it leader");
      await wait(`document.querySelector(".team-leader .ui-field-message[data-tone=danger], .team-leader .ui-message--danger, .team-leader [role=alert]")`, "why it couldn't be made leader");
      await shot("real-leader-key-refused-light-1440");

      await ask({ step: "hidden-run" });
      await wait(says("The leader can't propose a plan"), "the run whose workstream is hidden");
      await real("hidden");
      await click(button("Show Login fixes to agents", ".team-side"), "Show Login fixes to agents");
      await wait(`!${says("The leader can't propose a plan")}`, "the workstream shown again");
      await wait(says("This run needs a plan"), "the leader asked for a plan");

      // The leader ends its turns without a plan; then sessions end theirs without doing their part.
      await ask({ step: "no-plan" });
      await wait(card("The leader stopped without a plan"), "the leader without a plan");
      if (await run(says("This run needs a plan"))) failures.push("The page says the leader is asked for a plan, and that it stopped without one");
      await real("no-plan");
      await ask({ step: "stopped" });
      const left = { errors: "Say what went wrong", strings: "Move the sign-in texts", buttons: "Use one button" };
      const why = { errors: "ended its turns without a verdict", strings: "ended its turns with this unfinished", buttons: "ended its turns without answering the offer" };
      const stopped = (key) => wait(`${card(left[key])}?.textContent.includes(${JSON.stringify(why[key])})`, `${left[key]}: ${why[key]}`);
      await stopped("strings");
      await stopped("buttons");
      // Its reviewer's role is for the whole project. The page gives it the one for this workstream.
      await wait(`${card(left.errors)}?.textContent.includes("hasn't the role to review in Login fixes")`, "the reviewer without the role there");
      await real("give-role");
      await tab("Tasks and rubrics");
      await settles(left.errors, "Give its reviewer the role", "In review");
      // The run that was stopped left an uncertain wake-up to the reviewer, which holds this run's.
      await wait(`${card("A wake-up may not have arrived")}?.textContent.includes("It was for another run.")`, "the earlier run's uncertain wake-up");
      await real("earlier-wake");
      await settles("A wake-up may not have arrived", "Dismiss it");
      await ask({ step: "unreviewed" });
      await stopped("errors");
      if (await run(card("The leader stopped without a plan"))) failures.push("The leader wrote its plan, and its card is still there");
      await tab("Tasks and rubrics");
      for (const [key, label] of Object.entries({ errors: "Not reviewed", strings: "Stopped before it was done", buttons: "Offer not answered" }))
        if ((await run(state(left[key]))) !== label) failures.push(`${left[key]} reads "${await run(state(left[key]))}", not "${label}"`);
      await real("stopped");
      await real("stopped-tasks", () => tab("Tasks and rubrics"));
      await ask({ step: "folder-busy" });
      await wait(says("is in a turn in the same folder", ".team-run"), "the wake-up that waits for a session's turn");
      await real("folder-busy", () => run(`for (const d of document.querySelectorAll(".team-run details")) d.open = true; void 0`));

      // A blocked worker is its leader's to answer first, and the owner's alone once nobody leads.
      await ask({ step: "blocked" });
      await wait(`${card(left.strings)}?.textContent.includes("Its leader is asked first.")`, "the blocker its leader is asked about");
      if (await run(`!!${inCard(left.strings, "End its claim")}`)) failures.push("Ending the claim is offered beside a blocker its leader is asked about");
      await real("blocked");
      await ask({ step: "blocked-alone" });
      await wait(`${card(left.strings)}?.textContent.includes("No leader is asked about it")`, "the blocker only the owner can answer");
      await wait(inCard(left.strings, "End its claim"), "End its claim, for the blocked task");
      await real("blocked-alone");

      // Its workstream suspended, a task is delegated to it again, approved as it then stands, and offered.
      await ask({ step: "suspended" });
      await wait(`${card(left.buttons)}?.textContent.includes("Login fixes was suspended for its tasks")`, "the task whose workstream was suspended");
      await real("suspended");
      await click(inCard(left.buttons, "Delegate it again"), "Delegate it again");
      await wait(`${card(left.buttons)} && !${inCard(left.buttons, "Delegate it again")} && ${inCard(left.buttons, "Approve as it now stands")}`, "the task to approve, delegated again");
      await click(inCard(left.buttons, "Approve as it now stands"), "Approve as it now stands");
      await wait(inCard(left.buttons, "Offer it again"), "the task whose offer the suspension ended");
      await tab("Tasks and rubrics");
      await settles(left.buttons, "Offer it again", "Offered");

      // Agent messaging off, the app's default: said while a run is open and before one starts, and turned on in Settings only.
      await ask({ step: "messaging-off" });
      await wait(card("Agent messaging is off"), "agent messaging off under Needs you");
      await real("messaging-off");
      await click(button("Stop run", ".team"), "Stop run");
      await click(`[...document.querySelectorAll(".team .ui-confirm button")].find((b) => b.textContent.trim() === "Stop run")`, "Stop run, confirmed");
      const before = `[...document.querySelectorAll(".team-run .ui-notice")].find((n) => n.textContent.includes("Agent messaging is off"))`;
      await wait(before, "agent messaging off, before a run starts");
      await run(`${before}.scrollIntoView({ block: "center" }); void 0`);
      await real("messaging-off-start");
      await click(button("Open Messaging settings", ".team-run"), "Open Messaging settings");
      await wait(`document.querySelector("#ms-enabled")`, "Settings, at Messaging");
      if (await run(`document.querySelector('[role=switch][aria-labelledby="ms-enabled"]').getAttribute("aria-checked") === "true"`)) failures.push("Opening Settings turned agent messaging on");
      await sleep(200);
      await shot("real-messaging-settings-light-1440", false);
      await click(`document.querySelector('[role=switch][aria-labelledby="ms-enabled"]')`, "the setting");
      await wait(`!${before}`, "the notice gone once agent messaging is on");
      // Billing would refuse the leader's agent, none of whose sessions is listed: said before the run starts all the same.
      await ask({ step: "billing-first" });
      await load("", "light");
      await openTeam();
      await wait(says("That includes this leader.", ".team-run"), "what billing would hold, before a run starts");
      await real("billing-start");
      console.log("Team page: a dismissed wake-up, a confirmed task, a settled disagreement, an accepted late change, a second offer, a hidden workstream, a reviewer's role, a delegation and agent messaging were all pressed in the page.");
    }

    // ---- what changes between a choice or a press and the engine's answer ----
    if (ONLY.includes("moves")) {
      await open({ web: "this" });
      await ask({ step: "rules-plan" });
      await ask({ step: "rules-run" });
      await load("", "light");
      await openTeam();
      // A session is chosen and closes before it is saved: the page says so and has nothing to save, also once it is back.
      const texts = ".team-task[open]";
      const save = `[...document.querySelectorAll("${texts} button")].find((b) => (b.getAttribute("aria-label") ?? "").startsWith("Save the worker of"))`;
      const chosen = async () => {
        await ask({ step: "auth-open" });
        await tab("Tasks and rubrics");
        await click(`[...document.querySelectorAll(".team-task > summary")].find((s) => s.textContent.includes("Translate the new texts"))`, "the task nobody has");
        await run(`for (const d of document.querySelectorAll("${texts} details")) d.open = true; void 0`);
        await choose("Worker", "Codex · Auth", texts);
        await wait(`!${save}.disabled`, "the choice, ready to be saved");
        await ask({ step: "auth-closed" });
        await wait(says("What was chosen here isn't offered any more. Choose again.", texts), "the choice said to be gone");
        const shows = await run(`(() => { const f = ${field("Worker", texts)}; return [f.selectedOptions[0].textContent, ${save}.disabled]; })()`);
        if (JSON.stringify(shows) !== '["Choose again",true]') failures.push(`A chosen worker that closed: the page shows and can save ${JSON.stringify(shows)}`);
      };
      await real("choice-gone", chosen);
      await chosen();
      await ask({ step: "auth-open" });
      await wait(option("Worker", "Codex · Auth", texts), "the session in the list again");
      if (!(await run(`${save}.disabled`))) failures.push("A choice that was gone can be saved without choosing it again");
      await choose("Worker", "Codex · Auth", texts);
      await click(save, "Save the worker");
      await wait(`${save}.disabled && !${save}.getAttribute("aria-busy")`, "the worker saved");
      await ask({ step: "named-auth" });

      // The next run starts. What waits in the one before is still under Needs you, with the run it belongs to.
      await ask({ step: "next-run" });
      const late = "Fix the reset email bug";
      await wait(says("This run needs a plan"), "the next run");
      const before = "Earlier run “Make signing in simpler.”";
      for (const title of [late, "Shorten the sign-in form", "Keep people signed in"])
        await wait(`${card(title)}?.textContent.includes(${JSON.stringify(before)})`, `${title}, of the earlier run, under Needs you`);
      await real("earlier-run");
      await real("earlier-run-tasks", () => tab("Tasks and rubrics"));

      // A press is under way when another window settles the same thing: its card goes, and why nothing was done is said at the top.
      await run(`(() => { const real = window.fetch; window.fetch = async (input, init) => {
        while (window.holdPosts && (init?.method ?? "GET") !== "GET") await new Promise((r) => setTimeout(r, 40));
        return real(input, init);
      }; window.holdPosts = true; })()`);
      await click(inCard(late, "Accept the change"), "Accept the change");
      await wait(`[...document.querySelectorAll(".team-side button")].every((b) => b.disabled || b.getAttribute("aria-busy") === "true" || !/^(Accept|Let them|Confirm)/.test(b.textContent))`, "every other change waiting");
      await ask({ step: "accepted-elsewhere" });
      await wait(`!(${card(late)})`, "the card of the task settled elsewhere gone");
      await run("window.holdPosts = false; void 0");
      await wait(`document.querySelector(".team-refused")?.textContent.includes(${JSON.stringify(`Not done, for “${late}”`)})`, "why the press did nothing, at the top");
      await tooWide("refused");
      await shot("real-refused-light-1440");
      await click(button("OK", ".team-refused"), "OK");
      await wait(`!document.querySelector(".team-refused")`, "the refusal read");
      // What is left of the run before is settled from the new one.
      await click(inCard("Shorten the sign-in form", "Let them go on"), "Let them go on");
      await wait(`!(${card("Shorten the sign-in form")})`, "the disagreement of the earlier run settled");
      // Proposed work of a run that ended is the project's own again: it is confirmed in Plan, and the card opens it there.
      await click(inCard("Keep people signed in", "Open in Plan"), "Open in Plan, for the earlier run's work");
      await wait(`!document.querySelector(".team") && document.body.innerText.includes("Keep people signed in after an update")`, "the earlier run's work in Plan");
      console.log("Team page: a choice that was gone wasn't saved, a press on something already settled said so, and an earlier run's work was settled, or opened in Plan, from the next.");
    }

    // ---- the keyboard, on the engine's own data ----
    async function keyboard() {
      w.setSize(1440, HEIGHT);
      await load("", "light");
      await openTeam();
      await keyed(true);
      // "Make leader" and "Set limit" are disabled until the choice or the number changes, so Tab passes them by.
      const wanted = ["Pause all", "All workstreams", "Change leader", "What leaders can read", "Conversation", "View rubric", "Findings", "Reply in the leader's conversation"];
      const seen = await walk([...wanted, "Approve as it now stands", "View task and rubric", "Turn limit", "Pause this run", "Stop run", "Wake-ups"]);
      // Arrow keys move the workstream filter, and the heading follows.
      const heading = (text) => `document.querySelector(".team-main-head h2").textContent === ${JSON.stringify(text)}`;
      await run(`document.querySelector(".team-streams [role=radio][aria-checked=true]").focus(); void 0`);
      await key("Down");
      await wait(heading("Login fixes"), "the filter moved by the arrow key");
      await key("Up");
      await wait(heading("All workstreams"), "the filter moved back");
      // Arrow keys move between Conversation, Plan and Tasks and rubrics.
      await run(`document.querySelector(".team-main-head [role=radio][aria-checked=true]").focus(); void 0`);
      await key("Right");
      await wait(heading("The run's plan"), "Plan by the arrow key");
      await key("Right");
      await wait(`document.querySelector(".team-tasks")`, "Tasks and rubrics by the arrow key");
      // Enter opens a task's rubric.
      await run(`document.querySelector(".team-task > summary").focus(); void 0`);
      await key("Return");
      await wait(`document.querySelector(".team-task").open`, "a task opened with Enter");
      // Switching the project's view with the arrows keeps the focus in the selector.
      const focused = (code) => `document.activeElement === ${code}`;
      await run(`${radio("Project view", "Team")}.focus(); void 0`);
      await key("Left");
      await wait(`!document.querySelector(".team") && ${focused(radio("Project view", "Workstreams"))}`, "Workstreams by an arrow, with the focus on it");
      await key("Right");
      await wait(`document.querySelector(".team-body") && ${focused(radio("Project view", "Team"))}`, "Team by an arrow, with the focus on it");
      // A press acts only if the button means the same at its end as at its start.
      const send = (type, keyCode, modifiers = []) => w.webContents.sendInputEvent({ type, keyCode, modifiers });
      const paused = button("Resume all", ".team-head");
      const running = button("Pause all", ".team-head");
      await run(`${running}.focus(); void 0`);
      send("keyDown", "Space");
      await ask({ step: "pause-elsewhere" });
      await wait(paused, "Resume all, under a key that went down on Pause all");
      send("keyUp", "Space");
      await sleep(700);
      await ask({ step: "still-paused" });
      if (!(await run(focused(paused)))) failures.push("Keyboard: the button lost the focus when it became Resume all");
      await key("Space");
      await wait(running, "everything resumed by a press of its own");
      // Enter presses as it goes down, and goes on pressing while it is held.
      send("keyDown", "Return");
      send("char", "\r");
      await wait(paused, "everything paused by Enter");
      for (let i = 0; i < 3; i++) {
        send("keyDown", "Return", ["isautorepeat"]);
        send("char", "\r", ["isautorepeat"]);
        await sleep(100);
      }
      send("keyUp", "Return");
      await sleep(700);
      await ask({ step: "still-paused" });
      await key("Return");
      await wait(running, "everything resumed by Enter");
      // Stop asks first; Escape cancels and focus returns to the button that asked.
      await run(`${button("Stop run", ".team-side")}.focus(); void 0`);
      await key("Return");
      await wait(`document.querySelector(".team-side .ui-confirm") && document.activeElement.textContent === "Cancel"`, "the confirmation, with focus on Cancel");
      await shot("real-stop-confirm-light-1440");
      await key("Escape");
      await wait(`!document.querySelector(".team-side .ui-confirm") && document.activeElement.textContent === "Stop run"`, "focus back on Stop run after Escape");
      // One column: Tab goes through the page's parts in the order they are shown.
      w.setSize(390, HEIGHT);
      await load("", "light");
      await openTeam();
      await run(`document.querySelector(".team-head button").focus(); void 0`);
      const narrow = [];
      for (let i = 0; i < 80; i++) {
        await key("Tab");
        const at = await run(`(() => { const part = document.activeElement?.closest(".team-side, .team-main, .team-streams"); return part && { name: part.className, top: Math.round(part.getBoundingClientRect().top + part.closest(".content").scrollTop) }; })()`);
        if (!at) break;
        if (narrow.at(-1)?.name !== at.name) narrow.push(at);
      }
      const order = narrow.map((p) => p.name).join(", ");
      if (order !== "team-side, team-main, team-streams") failures.push(`Keyboard at 390: Tab goes through ${order}`);
      if (narrow.some((p, i) => i > 0 && p.top < narrow[i - 1].top)) failures.push(`Keyboard at 390: Tab goes back up the page: ${JSON.stringify(narrow)}`);
      // What a control shows can be several cards further down: the focus goes there, and it is in sight.
      const inSight = (code) => `(() => { const at = ${code}; const top = at?.getBoundingClientRect().top; return at && document.activeElement === at && top >= at.closest(".content, .detailScroll").getBoundingClientRect().top && top < ${HEIGHT} / 2; })()`;
      const shownTask = `document.querySelector(".team-task[open] > summary")`;
      const view = `[...document.querySelectorAll(".team-side button")].find((b) => b.textContent === "View task and rubric")`;
      await run(`${view}.focus(); void 0`);
      // Held down, Enter goes on pressing: what it opened stays open.
      send("keyDown", "Return");
      send("char", "\r");
      await wait(inSight(shownTask), "the task's own title, in sight and with the focus, at 390");
      for (let i = 0; i < 3; i++) {
        send("keyDown", "Return", ["isautorepeat"]);
        send("char", "\r", ["isautorepeat"]);
        await sleep(100);
      }
      send("keyUp", "Return");
      if (!(await run(inSight(shownTask)))) failures.push("Keyboard at 390: a held Enter folded the task it had opened");
      // Folded by hand, it opens again.
      await key("Return");
      await wait(`!${shownTask}`, "the task folded with Enter");
      await run(`${view}.focus(); void 0`);
      await key("Return");
      await wait(inSight(shownTask), "the same task, opened and in sight again");
      await run(`[...document.querySelectorAll(".team-task[open] button")].find((b) => b.textContent === "Open in Plan").focus(); void 0`);
      const title = await run(`${shownTask}.querySelector(".team-task-title").textContent`);
      await key("Return");
      await wait(inSight(`[...document.querySelectorAll(".inspection h2")].find((h) => h.textContent === ${JSON.stringify(title)})`), "the task's heading in Plan, in sight and with the focus, at 390");
      w.setSize(1440, HEIGHT);
      await load("", "light");
      await openTeam();
      await keyed(false);
      console.log(`Team page: Tab reached ${seen.length} controls, each with a focus outline; arrows, Enter and Escape work.`);
    }

    // ---- made-up data ----
    if (ONLY.includes("files")) {
      await open({ web: "this" });
      await ask({ step: "rules-plan" });
      await ask({ step: "rules-run" });
      await ask({ step: "many-files" });
      await load("", "light");
      await openTeam();
      // More files than a sentence names: it says how many, and one press shows each of them.
      const task = "strong password";
      const files = `${card(task)}?.querySelector(".team-reasons details")`;
      await wait(`${files} && ${card(task)}.textContent.includes("changed 21 files (20 billing, 1 migrations) and deleted 1 file")`, "how many files need the owner");
      const listed = `[...${files}.querySelectorAll("li")].filter((li) => li.checkVisibility()).length`;
      if (await run(listed)) failures.push("The list of files is open before it is pressed");
      await real("many-files");
      const all = async () => {
        await click(`${files}?.querySelector("summary")`, "All 22 files");
        await wait(`${listed} === 22`, "every one of the files");
      };
      await real("many-files-open", all);
      await load("", "light");
      await openTeam();
      await all();
      await click(inCard(task, "Accept the changed files"), "Accept the changed files");
      await wait(`!(${card(task)})`, "the card gone, once they are accepted");
      console.log("Team page: a long list of files said how many there are, showed each of them, and was accepted as shown.");
    }

    if (ONLY.includes("sample")) {
      await open({ web: "this" });
      await ask({ step: "team-on" });
      for (const state of STATES)
        for (const theme of THEMES)
          for (const width of WIDTHS) {
            w.setSize(width, HEIGHT);
            await load(`&team-sample=${state}`, theme);
            await openTeam();
            await sleep(150);
            await tooWide(`${state} ${theme} ${width}`);
            const marked = `document.querySelector(".team[data-sample] h1")?.textContent === "Sample project" && ${says("Nothing on this page is real")}`;
            if (!(await run(marked))) failures.push(`${state}: the made-up data isn't marked as made up`);
            await shot(`team-${state}-${theme}-${width}`);
          }
      for (const theme of THEMES) {
        w.setSize(1440, HEIGHT);
        await load("&team-sample=run", theme);
        await openTeam();
        await click(button("View task and rubric", ".team-side"), "View task and rubric");
        await wait(`document.querySelector(".team-task[open]")`, "the opened task");
        await shot(`team-run-tasks-${theme}-1440`);
      }
      // Pressing a control on made-up data sends nothing and says so.
      await click(button("Pause this run", ".team"), "Pause this run");
      await wait(says("This is sample data. Nothing was changed."), "the notice after a press on made-up data");
    }

    if (failures.length) {
      console.error(failures.join("\n"));
      return app.exit(1);
    }
    console.log(`Team page checks passed. ${saved.length} pictures.`);
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
