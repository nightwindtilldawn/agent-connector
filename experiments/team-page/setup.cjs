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
    const key = async (keyCode, modifiers = []) => {
      w.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
      if (keyCode === "Enter" || keyCode === "Space") w.webContents.sendInputEvent({ type: "char", keyCode: keyCode === "Enter" ? "\r" : " ", modifiers });
      w.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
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
      await open({ web: "against", replies: true, bare: true });
      await load("?view=workspace");
      await sleep(600);
      await shot("before-workspace-team-off-light-1440x900");
      await load("?view=team");
      await sleep(600);
      await shot("before-team-address-team-off-light-1440x900");
    }

    // ---- a first launch: Team off everywhere, and no project's settings ever saved ----
    await open({ web: "this", replies: true, bare: true });
    const start = await ask({ step: "saved" });
    same([start.rows, start.first.mode, start.first.team], [0, "off", "off"], "a first launch: nothing saved, and the project Off in both");
    /** What is saved once these changed, with everything else as it was at the start. */
    const after = (change) => ({ ...start, ...change });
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
    // On a first launch nothing is saved, so the setup asks the engine whether it keeps Team before it offers a step.
    await wait(`${SETUP} && ${button("Enable Team")}`, "the setup with its steps, from the top bar");
    same(await run(`${TEAM}.getAttribute("aria-pressed")`), "true", "the Team button says Team is open");
    const fromButton = await run(`[${SETUP}.dataset.teamSetup, ${SETUP}.textContent]`);
    await load("?view=team");
    await wait(`${SETUP} && ${button("Enable Team")}`, "the setup with its steps, from the address");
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
    const claimsFirst = 'POST /api/v1/working-state/projects {"mode":"ask","expectedMode":"off"}';
    const enableTeam = 'POST /api/v1/working-state/projects {"team":"ask","expectedTeam":"off"}';
    const claimsInRoom = 'POST /api/v1/working-state/projects {"mode":"ask","expectedMode":"off","expectedTeam":"ask"}';
    await click(TEAM, "Team again");
    await wait(SETUP, "the setup again");
    // By keyboard alone: Tab reaches the steps in their order, after everything above them, and Enter presses one.
    await run(`document.activeElement?.blur(); void 0`);
    const reached = [];
    for (let i = 0; i < 40 && reached.length < 2; i++) {
      await key("Tab");
      if (await run(`Boolean(document.activeElement?.closest(".team-setup"))`)) reached.push(await focused());
    }
    same(reached, ["Set agent claims to Ask", "Enable Team"], "Tab reaches the setup's steps in their order");
    await key("Tab", ["shift"]);
    same(await focused(), "Set agent claims to Ask", "Shift+Tab goes back a step");
    await key("Enter");
    await wait(says("Not changed yet · Agent claims: Off to Ask"), "the step, pressed with Enter");
    await key("Tab");
    same(await focused(), "Change to Ask", "Tab from where the step was reaches its confirmation");
    await key("Enter");
    await wait(`${status("Agent claims")} === "Ask"`, "agent claims saved as Ask, shown without a reload");
    same(writes, [claimsFirst], "confirming one step made one write");
    await wait(`document.activeElement === ${button("Enable Team")}`, "the keyboard on the next step");
    await click(button("Enable Team"), "Enable Team");
    await wait(says("Not changed yet · Team: Off to Ask"), "what turning Team on would do");
    await shot("setup-team-confirm-light-1440x900");
    await click(button("Keep Off"), "Keep Off, for Team");
    await wait(`!${says("Not changed yet")}`, "the note gone");
    same(await run(`[${status("Agent claims")}, ${status("Team")}]`), ["Ask", "Off"], "one step confirmed and the next kept: what the setup shows");
    const half = await ask({ step: "saved" });
    same(half, after({ rows: 1, first: { ...start.first, mode: "ask" } }), "one step confirmed and the next kept: what is saved");
    same(writes.length, 1, "keeping Off for Team wrote to the engine");
    await pictures("claims-on");

    // ---- Team confirmed: the room opens, without a reload, and nothing else changed ----
    await run(`window.teamSetupLoaded = true; void 0`);
    await click(button("Enable Team"), "Enable Team");
    await click(button("Change to Ask"), "Change to Ask");
    await wait(ROOM, "the room, once Team is on");
    check(await run(`window.teamSetupLoaded === true`), "the page was loaded again to show the room");
    same(writes, [claimsFirst, enableTeam], "what the whole setup wrote");
    same(await ask({ step: "saved" }), after({ rows: 1, first: { ...start.first, mode: "ask", team: "ask" } }), "what the whole setup saved");
    await wait(`document.querySelector(".team-leader-name")?.textContent.includes("Choose a leader")`, "Choose a leader, where nobody leads");
    // Nobody leads: the message field and "Message leader" are there, and neither can be used.
    same(
      await run(`(() => { const send = [...document.querySelectorAll(".team-compose button")].find((b) => b.textContent.trim() === "Message leader"); const field = document.querySelector(".team-compose textarea");
        return [Boolean(send), send?.disabled || send?.getAttribute("aria-disabled") === "true", Boolean(field), field?.disabled]; })()`),
      [true, true, true, true],
      "with no leader: Message leader and the message field, each there and disabled",
    );
    await pictures("room-no-leader");

    // ---- more projects, with Team off: each reachable, and nothing of one shown for another ----
    // One whose claims were set to Ask before, and one that was only ever registered: the board has no row for it.
    await ask({ step: "second-project" });
    await ask({ step: "fresh-project" });
    const picker = `document.querySelector(".team-rail-head select")`;
    await wait(`${picker}?.options.length === 3`, "the room's project choice, with the two new projects");
    same(await run(`[...${picker}.options].map((o) => o.textContent).sort()`), ["Fresh shop · Team off", "Second shop · Team off", "my-app"], "the room lists the projects with Team off");
    const listed = await ask({ step: "saved" });
    same([listed.rows, listed.second.mode, listed.fresh.mode, listed.fresh.team], [2, "ask", "off", "off"], "the two new projects, one of them without saved settings");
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
    same(both, { ...listed, second: { ...listed.second, team: "ask" } }, "the second project's setup saved Team alone");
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

    // ---- a project whose settings were never saved: set up like any other, Team first, then claims in its room ----
    writes = [];
    await choose(`document.querySelector(".team-rail-head select")`, start.fresh.project, "the fresh project");
    await wait(`${SETUP}?.dataset.teamSetup === ${JSON.stringify(start.fresh.project)}`, "the fresh project's setup");
    check(!(await run(says("Team isn't available yet"))), "a project without saved settings is taken for an older engine");
    same(await run(`[${status("Agent claims")}, ${status("Team")}]`), ["Off", "Off"], "a project without saved settings is Off in both");
    same(await run(`[...document.querySelectorAll(".team-setup button")].map((b) => b.textContent.trim())`), ["Set agent claims to Ask", "Enable Team"], "a project without saved settings has both steps");
    await pictures("fresh-project");
    await click(button("Enable Team"), "Enable Team, with claims still Off");
    await click(button("Change to Ask"), "Change to Ask");
    await wait(`${ROOM} && document.querySelector(".team-rail-head select")?.value === ${JSON.stringify(start.fresh.project)}`, "the fresh project's room");
    same(writes, [enableTeam], "Team confirmed first: one write, and claims not touched");
    same(await ask({ step: "saved" }), { ...both, rows: 3, fresh: { ...both.fresh, team: "ask" } }, "Team confirmed first: what is saved");
    // The claims step is in the room, where the setup left off: nothing sends the owner to Project details.
    await wait(says("Agent claims are Off for this project"), "the claims step, in the room");
    await pictures("room-claims-off");
    await click(WORKSPACE, "Task workspace");
    await wait(`!document.querySelector(".team")`, "the workspace");
    // The workspace's current project is the one its location is in: the first project is chosen there.
    await click(`[...document.querySelectorAll(".projectNav .line button")].find((b) => !b.getAttribute("aria-label") && b.textContent.trim().startsWith("my-app"))`, "my-app, in the workspace's list");
    await wait(`document.querySelector(".projectNav .line.chosen")?.textContent.includes("my-app")`, "my-app as the workspace's current project");
    await click(TEAM, "Team");
    // Team opens on the workspace's current project, before the room the owner was in last (the fresh project's).
    await wait(`${ROOM} && document.querySelector(".team-rail-head select")?.value === ${JSON.stringify(start.first.project)}`, "the current project's room, on returning to Team");
    check(!(await run(says("Agent claims are Off for this project"))), "the current project's room shows another project's claims step");
    await choose(`document.querySelector(".team-rail-head select")`, start.fresh.project, "the fresh project, again");
    await wait(`${ROOM} && ${says("Agent claims are Off for this project")}`, "the claims step again, after leaving and returning");
    await click(button("Set agent claims to Ask"), "Set agent claims to Ask, in the room");
    await wait(says("Not changed yet · Agent claims: Off to Ask"), "what setting claims to Ask would do, in the room");
    check(await run(says("In a team run, approving the plan is your approval")), "with Team on, the claims confirmation doesn't say what Ask leaves out in a run");
    await shot("setup-room-claims-confirm-light-1440x900");
    await click(button("Keep Off"), "Keep Off, in the room");
    await wait(`!${says("Not changed yet")}`, "the note gone");
    same(await focused(), "Set agent claims to Ask", "after Keep Off in the room, the keyboard is on the step");
    same(writes.length, 1, "keeping claims Off in the room wrote to the engine");
    await click(button("Set agent claims to Ask"), "Set agent claims to Ask, again");
    await click(button("Change to Ask"), "Change to Ask, in the room");
    // The confirmation stays until the room has read that claims are on: then the step is gone, with its note.
    await wait(`${ROOM} && !${says("Not changed yet")} && !${says("Agent claims are Off for this project")}`, "the claims step gone once claims are on");
    same(writes, [enableTeam, claimsInRoom], "Team first, then claims: the two writes");
    same(await ask({ step: "saved" }), { ...both, rows: 3, fresh: { ...both.fresh, team: "ask", mode: "ask" } }, "Team first, then claims: what is saved");

    // ---- configured: a leader chosen in the first project ----
    await choose(`document.querySelector(".team-rail-head select")`, start.first.project, "the first project");
    await wait(`${ROOM} && document.querySelector(".team-rail-head select")?.value === ${JSON.stringify(start.first.project)}`, "the first project's room");
    await click(`document.querySelector(".team-leader-menu")`, "the leader menu");
    await click(`[...document.querySelectorAll("[role=menu] [role^=menuitem]")].find((b) => b.textContent.includes("Lead the login work"))`, "the session to lead");
    await wait(`document.querySelector(".team-leader-name")?.textContent.includes("Lead the login work")`, "the leader, chosen");
    await pictures("room-configured");

    // ---- a room that fell behind: claims set to Allow elsewhere while its "Off to Ask" confirmation is open ----
    await ask({ step: "claims-off" });
    await wait(`${ROOM} && ${says("Agent claims are Off for this project")}`, "the claims step in the first project's room, once its claims are Off");
    await click(button("Set agent claims to Ask"), "Set agent claims to Ask, in the first project's room");
    await wait(says("Not changed yet · Agent claims: Off to Ask"), "the confirmation, in the first project's room");
    const { claim } = await ask({ step: "allow-and-claim-unseen" });
    same(await ask({ step: "claim", claim }), { state: "active", basis: "allow-corroborated" }, "a claim made under Allow, elsewhere");
    check(await run(says("Not changed yet · Agent claims: Off to Ask")), "the room that wasn't told still shows its confirmation");
    writes = [];
    await click(button("Change to Ask"), "Change to Ask, on what the room showed before");
    await wait(says("Not changed: agent claims are Allow for this project now."), "why it wasn't changed");
    same(writes, [], "a confirmation that fell behind wrote to the engine");
    same((await ask({ step: "saved" })).first.mode, "allow", "Allow, set elsewhere, after the room's stale confirmation");
    same(await ask({ step: "claim", claim }), { state: "active", basis: "allow-corroborated" }, "the claim made under Allow, after the room's stale confirmation");
    // The room has read again: claims are on, so the step is gone, and why nothing changed stays until it is read.
    await wait(`!${says("Agent claims are Off for this project")} && !${says("Not changed yet")}`, "the claims step gone, once the room read that claims are on");
    check(await run(says("Not changed: agent claims are Allow for this project now.")), "why it wasn't changed is gone before the owner read it");
    await shot("setup-room-claims-stale-light-1440x900");

    // ---- Team off again, everywhere: the button stays, and opens the setup ----
    await ask({ step: "team-off-everywhere" });
    await wait(SETUP, "the setup, once the room's project has Team off");
    check(await run(`Boolean(${TEAM})`), "with the last project off, the top bar lost Team");
    await click(WORKSPACE, "Task workspace");
    await wait(`!document.querySelector(".team")`, "the workspace");
    await wait(TEAM, "Team in the top bar, with Team off everywhere again");
    await click(TEAM, "Team");
    await wait(SETUP, "the setup, from the top bar, after Team was turned off");
    same(await run(`[${status("Agent claims")}, ${status("Team")}]`), ["Allow", "Off"], "the setup after Team was turned off");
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
