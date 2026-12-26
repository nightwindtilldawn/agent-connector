// The preview window for `capture.mjs --only setup`: setting Team up from the Team destination (docs/team.md, "Setting
// Team up") in a hidden window on a private engine with two made-up projects. It presses what the owner would press and
// checks what the setup promises: Team is in the top bar with Team off everywhere; opening the setup, and leaving it,
// saves nothing and sends nothing; each step is saved only when it is confirmed, and what is shown afterwards is what
// the engine saved; the room opens without a reload; a project with Team off stays reachable beside one with Team on,
// and shows nothing of the other's room; and with Team off again the button stays and opens the setup.
const { app, BrowserWindow, session } = require("electron");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

const OUT = process.env.TEAM_PREVIEW_OUT;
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
    // Every request of the page that isn't a read, by its route and what it asks for: what the page wrote, whatever it shows.
    let writes = [];
    session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
      if (!["GET", "HEAD", "OPTIONS"].includes(details.method)) {
        let body = {};
        try {
          body = JSON.parse(Buffer.concat((details.uploadData ?? []).map((part) => part.bytes ?? Buffer.alloc(0))).toString("utf8"));
        } catch {}
        const { project: _project, token: _token, ...asked } = body;
        writes.push(`${details.method} ${new URL(details.url).pathname} ${JSON.stringify(asked)}`);
      }
      callback({});
    });
    session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
      const bearer = bearers.get(new URL(details.url).origin);
      if (bearer) details.requestHeaders.Authorization = `Bearer ${bearer}`;
      callback({ requestHeaders: details.requestHeaders });
    });
    const w = new BrowserWindow({ show: false, width: 1440, height: 900, useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false } });
    w.webContents.setFrameRate(30);
    const run = (code) =>
      w.webContents.executeJavaScript(code).catch((e) => {
        throw Error(`${e.message}\n  in: ${code.slice(0, 200)}`);
      });
    const wait = async (code, what = code) => {
      for (let i = 0; i < 150; i++) {
        if (await run(`Boolean(${code})`)) return;
        await sleep(80);
      }
      throw Error(`Timed out: ${what}. The page shows: ${await run("document.body.innerText.slice(0, 1800)")}`);
    };
    const failures = [];
    const saved = [];
    const check = (ok, what) => {
      if (!ok) failures.push(what);
    };
    const same = (got, want, what) => check(JSON.stringify(got) === JSON.stringify(want), `${what}: ${JSON.stringify(got)}, not ${JSON.stringify(want)}`);
    // Paths under the preview's temporary folder or the user's profile never reach a picture.
    const mask = () =>
      run(`(() => {
        const swap = (s) => s.split(${JSON.stringify(process.env.TEAM_PREVIEW_TEMP)}).join("C:\\\\Example").split(${JSON.stringify(process.env.TEAM_PREVIEW_HOME)}).join("%USERPROFILE%").replace(/Example\\\\\\d+\\\\Example/g, "Example");
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.nodeValue.includes(":\\\\")) n.nodeValue = swap(n.nodeValue);
        for (const el of document.querySelectorAll("[title]")) if (el.title.includes(":\\\\")) el.title = swap(el.title);
      })()`);
    const size = async ([width, height]) => {
      w.setContentSize(width, height);
      await sleep(150);
    };
    const theme = (name) => run(`localStorage.setItem("theme", ${JSON.stringify(name)}); document.documentElement.dataset.theme = ${JSON.stringify(name)}; void 0`);
    const fits = async (name) => {
      const scrolls = await run("document.documentElement.scrollWidth > document.documentElement.clientWidth + 1");
      const wide = await run(`(() => { const limit = document.documentElement.clientWidth + 1;
        return [...document.querySelectorAll(".team *, dialog[open] *")].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.right > limit && getComputedStyle(el).position !== "fixed" && !el.closest("[hidden]"); }).slice(0, 4).map((el) => el.className || el.tagName);
      })()`);
      if (wide.length || scrolls) failures.push(`${name}: wider than the window: ${wide.join(", ") || "the page scrolls sideways"}`);
    };
    const shot = async (name) => {
      await mask();
      await sleep(300);
      await fits(name);
      writeFileSync(join(OUT, `${name}.png`), (await w.webContents.capturePage()).toPNG());
      saved.push(name);
    };
    /** One state of the page in both themes, wide and narrow. It is left wide and light. */
    const pictures = async (name) => {
      for (const t of ["light", "dark"]) {
        await theme(t);
        for (const at of [
          [1440, 900],
          [390, 800],
        ]) {
          await size(at);
          await shot(`setup-${name}-${t}-${at[0]}x${at[1]}`);
        }
      }
      await theme("light");
      await size([1440, 900]);
    };

    // ---- the page's parts ----
    const TEAM = `document.querySelector('.topbar [aria-label="Team"]')`;
    const WORKSPACE = `document.querySelector('.topbar [aria-label="Task workspace"]')`;
    const SETUP = `document.querySelector(".team-setup")`;
    const ROOM = `document.querySelector(".team[data-state]")`;
    const button = (text, inside = ".team") => `[...document.querySelectorAll(${JSON.stringify(`${inside} button`)})].find((b) => b.textContent.trim() === ${JSON.stringify(text)} && !b.disabled)`;
    const says = (text, inside = ".team") => `document.querySelector(${JSON.stringify(inside)})?.textContent.includes(${JSON.stringify(text)})`;
    const click = async (code, what = code) => {
      await wait(code, what);
      await run(`${code}.click(); void 0`);
    };
    const choose = async (code, value, what) => {
      await wait(code, what);
      await run(`(() => { const el = ${code}; Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value").set.call(el, ${JSON.stringify(value)}); el.dispatchEvent(new Event("change", { bubbles: true })); })()`);
    };
    const status = (label) => `[...document.querySelectorAll(".team-setup .ui-status")].find((li) => li.querySelector(".ui-status-label")?.textContent === ${JSON.stringify(label)})?.querySelector(".ui-status-value")?.textContent`;
    const kept = () => run(`Object.keys(localStorage).filter((k) => k.includes("team")).join(",")`);
    const key = async (keyCode) => {
      w.webContents.sendInputEvent({ type: "keyDown", keyCode });
      if (keyCode.length === 1 || keyCode === "Enter" || keyCode === "Space") w.webContents.sendInputEvent({ type: "char", keyCode: keyCode === "Enter" ? "\r" : keyCode === "Space" ? " " : keyCode });
      w.webContents.sendInputEvent({ type: "keyUp", keyCode });
      await sleep(120);
    };
    const focused = () => run(`document.activeElement?.textContent?.trim().slice(0, 40) || document.activeElement?.tagName`);

    // ---- getting there ----
    let origin = "";
    const open = async (options) => {
      const opened = await ask({ world: options });
      origin = opened.origin;
      bearers.set(origin, opened.bearer);
      await size([1440, 900]);
      await w.loadURL(`${origin}/?view=workspace#pair=${opened.pair}`);
      await wait("document.querySelector('[aria-label=Settings]')", "the workbench");
    };
    const load = async (query) => {
      await w.loadURL(`${origin}/${query}`);
      await wait("document.querySelector('[aria-label=Settings]')", "the app");
    };

    // ---- before: the build this change is compared with, with Team off everywhere ----
    if (process.env.TEAM_PREVIEW_AGAINST) {
      await open({ web: "against", replies: true });
      await ask({ step: "claims-off" });
      await ask({ step: "second-project" });
      await load("?view=workspace");
      await sleep(600);
      await shot("before-workspace-team-off-light-1440x900");
      await load("?view=team");
      await sleep(600);
      await shot("before-team-address-team-off-light-1440x900");
    }

    // ---- Team off everywhere: a cold launch ----
    await open({ web: "this", replies: true });
    await ask({ step: "claims-off" });
    await ask({ step: "second-project" });
    const start = await ask({ step: "saved" });
    same([start.first.mode, start.first.team, start.second.mode, start.second.team], ["off", "off", "ask", "off"], "the two projects at the start");
    await load("?view=workspace");
    writes = [];
    await wait(TEAM, "Team in the top bar with Team off everywhere");
    same(
      await run(`[...document.querySelectorAll(".topbar [aria-label]")].map((b) => b.getAttribute("aria-label")).filter((l) => ["Task workspace", "Team", "Statistics"].includes(l))`),
      ["Task workspace", "Team", "Statistics"],
      "Team stands between the task workspace and the statistics",
    );
    same(await run(`[${TEAM}.tagName, ${TEAM}.getAttribute("aria-pressed"), ${TEAM}.title]`), ["BUTTON", "false", "Team"], "the Team button, named and not pressed");
    await shot("setup-workspace-team-off-light-1440x900");

    // The button and the address open the same setup, of the same project.
    await click(TEAM, "Team, in the top bar");
    await wait(SETUP, "the setup, from the top bar");
    same(await run(`${TEAM}.getAttribute("aria-pressed")`), "true", "the Team button says Team is open");
    const fromButton = await run(`[${SETUP}.dataset.teamSetup, ${SETUP}.textContent]`);
    await load("?view=team");
    await wait(SETUP, "the setup, from the address");
    same(await run(`[${SETUP}.dataset.teamSetup, ${SETUP}.textContent]`), fromButton, "the address and the button open the same setup");
    same(fromButton[0], start.first.project, "the setup is the current project's");
    check(await run(says("Set up Team for this project")), "the setup doesn't say what it is");
    check(!(await run(`Boolean(document.querySelector(".team-main, .team-rail, .team-compose"))`)), "Team off: a part of the room is drawn");
    same(await kept(), "", "Team off: the browser kept something of Team");
    same(await run(`[${status("Agent claims")}, ${status("Team")}]`), ["Off", "Off"], "what the setup shows as saved");
    await pictures("claims-off");

    // ---- opening, pressing a step and keeping what is saved: nothing is saved, nothing is sent ----
    await click(button("Set agent claims to Ask"), "Set agent claims to Ask");
    await wait(says("Not changed yet · Agent claims: Off to Ask"), "what setting claims to Ask would do");
    await shot("setup-claims-confirm-light-1440x900");
    await click(button("Keep Off"), "Keep Off");
    await wait(`!${says("Not changed yet")}`, "the note gone");
    same(await focused(), "Set agent claims to Ask", "after Keep Off, the keyboard is on the step it came from");
    await click(button("Enable Team"), "Enable Team");
    await wait(says("Not changed yet · Team: Off to Ask"), "what turning Team on would do");
    check(await run(says("Agent claims are Off here. A run also needs them on Ask or Allow.")), "turning Team on with claims off doesn't say a run needs them");
    await click(button("Keep Off"), "Keep Off, for Team");
    await wait(`!${says("Not changed yet")}`, "the note gone");
    await click(WORKSPACE, "Task workspace, in the top bar");
    await wait(`!document.querySelector(".team")`, "the workspace again");
    same(writes, [], "opening the setup and backing out wrote to the engine");
    same(await ask({ step: "saved" }), start, "opening the setup and backing out changed a policy");
    same(await kept(), "", "backing out: the browser kept something of Team");

    // ---- one step confirmed, the next one kept: what is shown is what is saved ----
    await click(TEAM, "Team again");
    await wait(SETUP, "the setup again");
    // By keyboard: the step is reached with Tab and pressed with Enter, and so is its confirmation.
    await run(`${button("Set agent claims to Ask")}.focus(); void 0`);
    await key("Enter");
    await wait(says("Not changed yet · Agent claims: Off to Ask"), "the step, pressed with Enter");
    await run(`${button("Change to Ask")}.focus(); void 0`);
    await key("Enter");
    await wait(`${status("Agent claims")} === "Ask"`, "agent claims saved as Ask, shown without a reload");
    same(writes, ['POST /api/v1/working-state/projects {"mode":"ask"}'], "confirming one step made one write");
    await wait(`document.activeElement === ${button("Enable Team")}`, "the keyboard on the next step");
    await click(button("Enable Team"), "Enable Team");
    await wait(says("Not changed yet · Team: Off to Ask"), "what turning Team on would do");
    await shot("setup-team-confirm-light-1440x900");
    await click(button("Keep Off"), "Keep Off, for Team");
    await wait(`!${says("Not changed yet")}`, "the note gone");
    same(await run(`[${status("Agent claims")}, ${status("Team")}]`), ["Ask", "Off"], "one step confirmed and the next kept: what the setup shows");
    const half = await ask({ step: "saved" });
    same(half, { first: { ...start.first, mode: "ask" }, second: start.second }, "one step confirmed and the next kept: what is saved");
    same(writes.length, 1, "keeping Off for Team wrote to the engine");
    await pictures("claims-on");

    // ---- Team confirmed: the room opens, without a reload, and nothing else changed ----
    await run(`window.teamSetupLoaded = true; void 0`);
    await click(button("Enable Team"), "Enable Team");
    await click(button("Change to Ask"), "Change to Ask");
    await wait(ROOM, "the room, once Team is on");
    check(await run(`window.teamSetupLoaded === true`), "the page was loaded again to show the room");
    same(writes, ['POST /api/v1/working-state/projects {"mode":"ask"}', 'POST /api/v1/working-state/projects {"team":"ask"}'], "what the whole setup wrote");
    same(await ask({ step: "saved" }), { first: { ...start.first, mode: "ask", team: "ask" }, second: start.second }, "what the whole setup saved");
    await wait(`document.querySelector(".team-leader-name")?.textContent.includes("Choose a leader")`, "Choose a leader, where nobody leads");
    // Nobody leads: nothing can be sent, and the room says who it would go to.
    check(!(await run(`Boolean([...document.querySelectorAll(".team-compose button")].find((b) => /^Send/.test(b.textContent.trim()) && !b.disabled && b.getAttribute("aria-disabled") !== "true"))`)), "with no leader, the room offers to send");
    await pictures("room-no-leader");

    // ---- two projects, one with Team off: both reachable, and nothing of one shown for the other ----
    const picker = `document.querySelector(".team-rail-head select")`;
    await wait(picker, "the room's project choice");
    same(await run(`[...${picker}.options].map((o) => o.textContent)`), ["my-app", "Second shop · Team off"], "the room lists the project with Team off");
    writes = [];
    await choose(picker, start.second.project, "the second project, chosen in the room");
    await wait(`${SETUP}?.dataset.teamSetup === ${JSON.stringify(start.second.project)}`, "the second project's setup");
    check(!(await run(`Boolean(document.querySelector(".team-main, .team-rail, .team-compose, .team-scroll"))`)), "the second project's setup shows a part of the first one's room");
    same(await run(`document.activeElement === document.querySelector(".team-setup-project select")`), true, "after choosing a project, the keyboard is on the project choice");
    same(await run(`[${status("Agent claims")}, ${status("Team")}]`), ["Ask", "Off"], "the second project's own settings");
    same(await run(`[...document.querySelectorAll(".team-setup button")].map((b) => b.textContent.trim())`), ["Enable Team"], "with claims on, Team is the one step");
    await pictures("second-project");
    await choose(`document.querySelector(".team-setup-project select")`, start.first.project, "the first project, chosen in the setup");
    await wait(ROOM, "the first project's room again");
    same(writes, [], "switching between a room and a setup wrote to the engine");
    await choose(picker, start.second.project, "the second project again");
    await wait(SETUP, "the second project's setup again");

    // ---- the second project: Team on, and no session of its own to lead ----
    await click(button("Enable Team"), "Enable Team, for the second project");
    await click(button("Change to Ask"), "Change to Ask");
    await wait(`${ROOM} && document.querySelector(".team-rail-head select")?.value === ${JSON.stringify(start.second.project)}`, "the second project's room");
    const both = await ask({ step: "saved" });
    same([both.first.team, both.second.team, both.second.mode, both.second.organize], ["ask", "ask", "ask", start.second.organize], "the second project's setup saved Team alone");
    check(!(await run(says("Lead the login work", ".team-scroll"))), "the second project's room shows the first one's conversation");
    await click(`document.querySelector(".team-leader-menu")`, "the leader menu");
    await click(`[...document.querySelectorAll("[role=menu] button")].find((b) => b.textContent.includes("Leader details"))`, "Leader details…");
    await wait(`document.querySelector("dialog[open]")?.textContent.includes("No session of this project is listed.")`, "that the project has no session");
    await shot("setup-room-no-session-light-1440x900");
    writes = [];
    await click(button("Start a session", "dialog[open]"), "Start a session");
    await wait(`[...document.querySelectorAll("dialog[open]")].some((d) => d.textContent.includes("New session") && d.querySelector("select"))`, "the app's New session dialog");
    same(await run(`document.querySelectorAll("dialog[open]").length`), 1, "one dialog at a time");
    same(await run(`document.querySelector("dialog[open] select").value`), start.second.project, "the session would be started in the room's project");
    await shot("setup-start-session-light-1440x900");
    await click(`document.querySelector('dialog[open] [aria-label="Close"]')`, "Close");
    await wait(`!document.querySelector("dialog[open]")`, "the dialog closed");
    // The dialog asks for what can be started in the project, as it does in the workspace. Nothing is created by opening it.
    check(writes.length > 0 && writes.every((x) => x === 'POST /api/v1/workbench/native-sessions {"action":"preview"}'), `opening the session-start dialog asked for more than its options: ${JSON.stringify(writes)}`);

    // ---- configured: a leader chosen in the first project ----
    await choose(`document.querySelector(".team-rail-head select")`, start.first.project, "the first project");
    await wait(`${ROOM} && document.querySelector(".team-rail-head select")?.value === ${JSON.stringify(start.first.project)}`, "the first project's room");
    await click(`document.querySelector(".team-leader-menu")`, "the leader menu");
    await click(`[...document.querySelectorAll("[role=menu] [role^=menuitem]")].find((b) => b.textContent.includes("Lead the login work"))`, "the session to lead");
    await wait(`document.querySelector(".team-leader-name")?.textContent.includes("Lead the login work")`, "the leader, chosen");
    await pictures("room-configured");

    // ---- Team off again, everywhere: the button stays, and opens the setup ----
    await ask({ step: "team-off-everywhere" });
    await wait(SETUP, "the setup, once the room's project has Team off");
    check(await run(`Boolean(${TEAM})`), "with the last project off, the top bar lost Team");
    await click(WORKSPACE, "Task workspace");
    await wait(`!document.querySelector(".team")`, "the workspace");
    await wait(TEAM, "Team in the top bar, with Team off everywhere again");
    await click(TEAM, "Team");
    await wait(SETUP, "the setup, from the top bar, after Team was turned off");
    same(await run(`[${status("Agent claims")}, ${status("Team")}]`), ["Ask", "Off"], "the setup after Team was turned off");
    await shot("setup-team-off-again-light-1440x900");

    // ---- the session-start dialog where it always was: the workspace's own, with the same buttons ----
    await click(WORKSPACE, "Task workspace");
    await click(`document.querySelector('.workspaceRoot [aria-label="New session"]')`, "New session, in the workspace");
    await wait(`document.querySelector("dialog[open]")?.textContent.includes("New session")`, "the workspace's New session dialog");
    await sleep(500);
    await shot("setup-workspace-new-session-light-1440x900");

    if (failures.length) {
      console.error(failures.join("\n"));
      return app.exit(1);
    }
    console.log(`Team setup checks passed. ${saved.length} pictures.`);
    app.exit(0);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
