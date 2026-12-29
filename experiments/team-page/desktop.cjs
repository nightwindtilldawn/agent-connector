// The Team room on the desktop, as the app shows it (docs/team-conversation.md, "On the desktop").
// Run with capture.mjs --only room --room desktop. The window is made with the app's own options (app/titlebar.mjs,
// as app/main.mjs createWindow does): the title bar is hidden, Windows draws its minimize, maximize and close over the
// page, and the page's top bar is the region that moves the window. Every request goes to the private, synthetic
// engine: three workstreams with their own leaders and runs, and one free session.
//
// Two things are asked here that no hidden window can answer:
// - Of Windows itself, for every control the page shows in every state: is a press there the page's, or is it the
//   title bar's or one of Windows' own controls' (WM_NCHITTEST)? A control under the region that moves the window
//   looks pressable and takes no press.
// - Of the real pointer and keyboard (SendInput): rows, tabs, the composer, Enter and Shift+Enter, the recipient
//   picker and each way out of it, drawers and their scrim, Escape, the receipt, the title bar dragged, and Windows'
//   maximize. A press counts when the page received a press a person made, at that point.
//
// It is run at the app's sizes: its default window, its smallest, maximized, and each enlarged to 150 and 200 percent.
// The window is shown and kept in front while it runs, and the pointer is put back after every press.
//
// The pointer and the keyboard are one person's. The run takes them only on a desktop nobody is using: nothing was
// pressed or moved for a while, and no other window covers this one. Otherwise it presses nothing and says so.
// TEAM_DESKTOP_HANDS=none is the part that needs neither: the same window, shown without being brought to the front,
// the same walk made with scripted presses, and Windows asked the same question about every control. It says nothing
// about whether a real press arrives, and its record says which of the two it was.
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

module.exports = async ({ ask, room, run, wait, check, sleep, w, screen, desk, type, enter, button, labelled, says, row, radio, composer, OUT }) => {
  const TO = ".team-compose-to";
  const SIDE = ".team-side";
  const ESCAPE = 0x1b;
  const ENTER = 0x0d;
  const POINTER = process.env.TEAM_DESKTOP_HANDS !== "none";
  const record = { window: "app/titlebar.mjs titleBarOptions, app/workbench-preload.cjs", hands: POINTER ? "the real pointer and keyboard" : "none: scripted presses, Windows' hit-test only", layouts: [] };
  let now;

  // ---- what the page shows that can be pressed, and where ----
  const CONTROLS = `(() => {
    const any = 'button, a[href], input, select, textarea, summary, [role=radio], [role=menuitem], [role=menuitemradio], [role=tab], [tabindex]:not([tabindex="-1"])';
    const mine = (el, x, y) => { const top = document.elementFromPoint(x, y); return Boolean(top) && (el === top || el.contains(top)); };
    const out = [];
    for (const el of document.querySelectorAll(any)) {
      const r = el.getBoundingClientRect();
      if (r.width < 2 || r.height < 2) continue;
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (x < 0 || y < 0 || x >= innerWidth || y >= innerHeight || !mine(el, x, y)) continue;
      const edge = r.top + Math.min(3, r.height / 2);
      out.push({
        x, y, edge: edge >= 0 && mine(el, x, edge) ? edge : null,
        name: (el.getAttribute("aria-label") || el.textContent || el.getAttribute("placeholder") || "").trim().replace(/\\s+/g, " ").slice(0, 48) || el.tagName.toLowerCase(),
        tag: el.tagName.toLowerCase(),
        where: el.closest("dialog[open]") ? "dialog" : el.closest(".topbar") ? "top bar" : el.closest(".team-rail") ? "navigation" : el.closest(".team-side") ? "overview" : el.closest(".team-main") ? "conversation" : "elsewhere",
      });
    }
    return out;
  })()`;
  /** Every control the page shows now is asked of Windows: at its middle, and just inside its upper edge. */
  const sweep = async (state) => {
    const controls = await run(CONTROLS);
    const points = controls.flatMap((c) => [[c.x, c.y], [c.x, c.edge ?? c.y]]);
    const hits = await desk.probe(points);
    const refused = [];
    // A window with no frame of its own is resized by the first pixels inside its upper edge (Windows' answers 10 to
    // 17). A control that reaches that edge gives them up there and is pressed everywhere else: said, and no failure.
    const edges = [];
    let covered = 0;
    controls.forEach((c, i) => {
      const [[middle, overMiddle], [edge, overEdge]] = [hits[2 * i], hits[2 * i + 1]];
      // What Windows answers for a point of this window doesn't depend on what is in front of it. A real press does.
      if (POINTER && !(overMiddle && overEdge)) covered++;
      const what = `"${c.name}" (${c.tag}, ${c.where})`;
      if (middle !== 1) refused.push(`${what} is under ${desk.HIT[middle] ?? `something of Windows' (${middle})`}`);
      else if (edge >= 10 && edge <= 17) edges.push(c.name);
      else if (edge !== 1) refused.push(`${what} is under ${desk.HIT[edge] ?? `something of Windows' (${edge})`} along its upper edge`);
    });
    // A dialog is the page's all over: its upper edge, where it reaches up beside the top bar, moves no window, and
    // Windows' own controls are drawn over no part of it.
    const dialog = await run(`(() => {
      const d = document.querySelector("dialog[open]");
      if (!d) return null;
      const r = d.getBoundingClientRect(), a = navigator.windowControlsOverlay?.getTitlebarAreaRect?.();
      const y = r.top + 3;
      return { points: [[r.left + 16, y], [r.left + r.width / 2, y], [r.right - 16, y]], under: Boolean(a) && r.right > a.x + a.width && r.top < a.y + a.height, top: Math.round(r.top), bar: a ? Math.round(a.height) : 0 };
    })()`);
    if (dialog) {
      const got = (await desk.probe(dialog.points)).map(([hit]) => hit);
      if (got.some((hit) => hit !== 1)) refused.push(`the dialog's upper edge is under ${desk.HIT[got.find((hit) => hit !== 1)] ?? "something of Windows'"} (it begins ${dialog.top} pixels down; the title bar is ${dialog.bar} tall)`);
      if (dialog.under) refused.push(`Windows' controls are drawn over the dialog's upper corner (it begins ${dialog.top} pixels down; the title bar is ${dialog.bar} tall)`);
    }
    now.sweeps.push({ state, controls: controls.length, refused, ...(edges.length && { resizeEdge: edges }), ...(covered && { covered }) });
    for (const each of refused) check(false, `${now.name}, ${state}: ${each}`);
    check(covered === 0, `${now.name}, ${state}: another window covered ${covered} of the points, which were not asked`);
    check(controls.length > 0, `${now.name}, ${state}: the page shows nothing that can be pressed`);
  };
  /** A press of the real pointer, kept in the record with whether the page took it. */
  const real = async (code, what, options) => {
    if (!POINTER) {
      await wait(code, what);
      await run(`${code}.click(); void 0`);
      await sleep(200);
      return true;
    }
    const why = await desk.press(code, options);
    now.presses.push({ what, took: why === null, ...(why !== null && { why }) });
    check(why === null, `${now.name}: ${what}: ${why}`);
    return why === null;
  };
  const keyed = async (why, what) => {
    now.presses.push({ what, took: why === null, ...(why !== null && { why }) });
    check(why === null, `${now.name}: ${what}: ${why}`);
  };
  // ---- the keyboard, or with no hands what the field is given ----
  const write = async (text, what) => (POINTER ? keyed(await desk.keys(text), what) : type(composer, `${(await value()) ?? ""}${text}`, what));
  const newline = async () => (POINTER ? keyed(await desk.key(ENTER, true), "Shift+Enter") : type(composer, `${await value()}\n`, "a new line"));
  const send = async (what) => {
    if (POINTER) return keyed(await desk.key(ENTER), what);
    await enter();
    await sleep(200);
  };
  const clear = async () => {
    if (!POINTER) return type(composer, "", "an empty draft");
    await keyed(await desk.key(0x41, false, true), "Ctrl+A in the composer");
    await keyed(await desk.key(0x08), "Backspace over the selected draft");
  };
  const picture = async (name) => {
    if (POINTER) return desk.picture(join(OUT, `${name}.png`));
    writeFileSync(join(OUT, `${name}.png`), (await w.webContents.capturePage()).toPNG());
  };
  const held = (name) => run(`document.querySelector(".team")?.dataset.${name}`);
  const value = () => run(`${composer}?.value ?? null`);

  // ---- the title bar: it moves the window, Windows' controls are Windows', and nothing of the page is under them ----
  const titleBar = async (state) => {
    const bar = await run(`(() => {
      const o = navigator.windowControlsOverlay, bar = document.querySelector(".topbar");
      if (!bar) return null;
      const area = o?.getTitlebarAreaRect?.();
      const r = bar.getBoundingClientRect(), y = r.top + r.height / 2;
      const from = area ? area.x : 0, to = area ? area.x + area.width : innerWidth;
      // The widest stretch of the bar with nothing to press in it, by where its controls are: a dialog that is open
      // takes every press on the page, and the bar under it still moves the window.
      const taken = [...bar.querySelectorAll("button, a, input, select, [tabindex]")].map((el) => el.getBoundingClientRect()).filter((b) => b.width > 0 && b.top <= y && b.bottom >= y).map((b) => [b.left, b.right]).sort((a, b) => a[0] - b[0]);
      let best = null, start = from + 2;
      for (const [left, right] of [...taken, [to, to]]) {
        const end = Math.min(left, to);
        if (end - start > (best ? best[1] - best[0] : 0)) best = [start, end];
        start = Math.max(start, right);
      }
      return { overlay: Boolean(o?.visible), titled: bar.classList.contains("titlebar"), y, to, width: innerWidth, blank: best && [(best[0] + best[1]) / 2, best[1] - best[0]] };
    })()`);
    check(Boolean(bar?.overlay && bar.titled), `${now.name}: the window has no title bar of the app's kind (Windows' controls over the page)`);
    if (!bar) return;
    const controls = [1, 3, 5].map((n) => [bar.to + ((bar.width - bar.to) * n) / 6, bar.y]);
    const hits = await desk.probe([...(bar.blank ? [[bar.blank[0], bar.y]] : []), ...controls]);
    const got = hits.map(([hit]) => hit);
    const moves = bar.blank ? got.shift() : null;
    now.titleBar.push({ state, blank: bar.blank ? Math.round(bar.blank[1]) : 0, moves: moves === 2, controls: got });
    check(Boolean(bar.blank) && bar.blank[1] >= 24, `${now.name}, ${state}: the top bar has no empty stretch to move the window by (${bar.blank ? Math.round(bar.blank[1]) : 0} pixels)`);
    check(moves === 2, `${now.name}, ${state}: the top bar's empty stretch doesn't move the window (Windows says ${desk.HIT[moves] ?? moves})`);
    check(JSON.stringify(got) === "[8,9,20]", `${now.name}, ${state}: Windows' minimize, maximize and close aren't where the page leaves room for them (${got.join(", ")})`);
  };

  // ---- getting about with the pointer ----
  const openNavigation = async () => {
    if ((await held("rail")) !== "closed") return;
    await real(labelled("Show workstreams and agents", ".team"), "the button that opens the navigation");
    await wait(`document.querySelector(".team[data-rail=open]")`, "the navigation, opened over the conversation");
  };
  /** A drawer's scrim, pressed where the drawer doesn't cover it. */
  const scrim = async (what) => {
    const point = await run(`(() => { const s = document.querySelector(".team-scrim"); if (!s) return null; const r = s.getBoundingClientRect(); for (const x of [r.right - 10, r.left + 10]) { const y = r.top + r.height / 2; if (document.elementFromPoint(x, y) === s) return [x, y]; } return null; })()`);
    check(Boolean(point), `${now.name}: ${what}: nothing of the scrim shows beside the panel to press`);
    if (point) await real(`document.querySelector(".team-scrim")`, what, { point });
  };
  const go = async (name, title = name) => {
    await openNavigation();
    await real(row(name), `"${name}" in the navigation`);
    await wait(says(title, ".team-main h1"), `${name}, shown`);
    await sleep(150);
    // Over the conversation the navigation closes with the choice. Where it doesn't, the scrim closes it.
    if ((await held("rail")) === "open") await scrim("the scrim beside the navigation");
    await wait(`document.querySelector(".team").dataset.rail !== "open"`, "the navigation, closed");
  };
  const openOverview = async () => {
    const state = await held("side");
    if (state === "inline" || state === "open") return state;
    await real(`document.querySelector('.team [aria-label^="Show the overview"]')`, "the button that shows the overview");
    await wait(`["inline", "open"].includes(document.querySelector(".team").dataset.side)`, "the overview, shown");
    return held("side");
  };
  const noDialog = (what) => wait(`!document.querySelector("dialog[open]")`, what);

  const walk = async (layout) => {
    if (w.isMaximized()) w.unmaximize();
    await sleep(250);
    // Maximizing brings a window to the front. With no hands the window is given the screen's size instead.
    if (layout.max && POINTER) w.maximize();
    else if (layout.max) w.setBounds(screen.getPrimaryDisplay().workArea);
    else {
      w.setSize(...layout.size);
      w.setPosition(layout.at[0], layout.at[1]);
    }
    await sleep(350);
    await room("", layout.theme ?? "light");
    w.webContents.setZoomFactor(layout.zoom);
    await sleep(500);
    await wait(`document.querySelector(".team[data-state]")`, "the Team room");
    if (POINTER) {
      w.show();
      w.focus();
    } else if (w.isMinimized()) w.showInactive(); // something else on the desktop put it away: back, without the focus
    // Nothing is asked of a window that isn't standing as the app's does: its answers would be about something else.
    await wait("navigator.windowControlsOverlay?.visible === true", "Windows' controls drawn over the page (the window was put away or changed by something else on the desktop)");
    await desk.listen();
    now = { name: layout.name, zoom: layout.zoom, window: w.getSize(), page: await run("[innerWidth, innerHeight]"), rail: await held("rail"), side: await held("side"), short: (await held("short")) !== undefined, sweeps: [], presses: [], titleBar: [] };
    record.layouts.push(now);

    // ---- all workstreams ----
    await go("All workstreams", "All Workstreams");
    await sweep("all workstreams");
    await titleBar("all workstreams");

    // ---- the navigation over the conversation, and both ways out of it ----
    if (now.rail !== "inline") {
      await openNavigation();
      await sweep("the navigation open");
      await scrim("the scrim beside the navigation");
      await wait(`document.querySelector(".team").dataset.rail === "closed"`, "the navigation closed by its scrim");
      // Its own Close, where a panel's is looked for. The focus is in the panel while it is open, with the
      // conversation behind it out of reach, and back on the button that opened it afterwards.
      await openNavigation();
      const railClose = labelled("Close", ".team-rail");
      await wait(railClose, "Close in the navigation");
      check(await run(`document.activeElement === ${railClose}`), `${now.name}: the navigation opened and the focus isn't in it`);
      check(await run(`document.querySelector(".team-main").inert === true`), `${now.name}: the conversation behind the open navigation can still be reached with the keyboard`);
      await real(railClose, "Close in the navigation");
      await wait(`document.querySelector(".team").dataset.rail === "closed"`, "the navigation closed by its Close");
      check(await run(`document.activeElement === ${labelled("Show workstreams and agents", ".team")}`), `${now.name}: closing the navigation didn't give the focus back to the button that opens it`);
      if (POINTER) {
        await openNavigation();
        await keyed(await desk.key(ESCAPE), "Escape with the navigation open");
        await wait(`document.querySelector(".team").dataset.rail === "closed"`, "the navigation closed by Escape");
      }
    }

    // ---- a workstream: its leader is who is written to, and a draft is typed with the keyboard ----
    await go("Checkout");
    await sweep("a workstream");
    await wait(`${says("Auth", TO)} && ${says("Checkout", TO)}`, "the recipient row naming the workstream's leader");
    await real(composer, "the composer");
    if (POINTER) check(await run(`document.activeElement === ${composer}`), `${now.name}: a press on the composer didn't put the caret in it`);
    // A draft lasts as long as the window does (web/src/team-unsaved.ts), and each size here reads the page anew.
    if (await value()) {
      await clear();
      check((await value()) === "", `${now.name}: the keyboard didn't clear the draft: ${JSON.stringify(await value())}`);
    }
    const draft = `Draft at ${layout.name}`;
    await write(draft, "typing a draft");
    await newline();
    await write("second line", "typing a second line");
    const typed = `${draft}\nsecond line`;
    check((await value()) === typed, `${now.name}: the keyboard wrote ${JSON.stringify(await value())}`);
    // Another of the app's views from the top bar, and back: the workstream is still the one shown, with its draft.
    const view = (name) => `[...document.querySelectorAll(".topbar button")].find((b) => (b.getAttribute("aria-label") || b.textContent.trim()) === ${JSON.stringify(name)})`;
    await real(view("Task workspace"), '"Task workspace" in the top bar');
    await wait(`!document.querySelector(".team")`, "another view of the app");
    await real(view("Team"), '"Team" in the top bar');
    await wait(`document.querySelector(".team[data-state]") && ${says("Checkout", ".team-main h1")}`, "the Team room again, on the same workstream");
    await wait(composer, "the composer again");
    check((await value()) === typed, `${now.name}: leaving the Team room for another view and coming back left the draft as ${JSON.stringify(await value())}`);
    const before = await ask({ step: "large-reached" });
    // Another workstream has a draft of its own, which is none; coming back, this one's is as it was.
    await go("Mobile app");
    await wait(`${composer} && ${composer}.value === ""`, "another workstream's own, empty draft");
    check(await run(says("Mobile", TO)), `${now.name}: the recipient row doesn't name the other workstream's leader`);
    await go("Checkout");
    await wait(`${composer}?.value === ${JSON.stringify(typed)}`, "the draft, kept for its workstream");
    check(await run(`${says("Auth", TO)} && ${says("Checkout", TO)}`), `${now.name}: back in the workstream the recipient row names somebody else`);

    // ---- the recipient picker, and each way out of it: the draft and the recipient are as they were ----
    const change = button("Change", ".team-compose");
    for (const way of POINTER ? ["Cancel", "Close", "Escape"] : ["Cancel", "Close"]) {
      await real(change, `Change, before leaving by ${way}`);
      await wait(says("Only the session you choose receives the message.", "dialog[open]"), "the recipient picker");
      if (way === "Cancel") {
        await sweep("the recipient picker");
        await titleBar("the recipient picker");
        await real(button("Cancel", "dialog[open]"), "Cancel in the recipient picker");
      } else if (way === "Close") await real(labelled("Close", "dialog[open]"), "Close in the recipient picker");
      else await keyed(await desk.key(ESCAPE), "Escape in the recipient picker");
      await noDialog(`the recipient picker closed by ${way}`);
      check((await value()) === typed, `${now.name}: leaving the picker by ${way} changed the draft`);
      check(await run(says("Auth", TO)), `${now.name}: leaving the picker by ${way} changed the recipient`);
      if (POINTER) check(await run(`document.activeElement === ${change}`), `${now.name}: leaving the picker by ${way} didn't give the focus back to Change`);
    }
    check(JSON.stringify(await ask({ step: "large-reached" })) === JSON.stringify(before), `${now.name}: a message was sent while a draft was only written and its picker opened`);

    // ---- all workstreams: nobody is written to until one session is chosen; then Enter sends to that one ----
    await go("All workstreams", "All Workstreams");
    await wait(says("Choose one session", ".team-compose"), "no recipient by itself where nobody coordinates");
    await real(composer, "the composer, with no recipient");
    await write("To nobody yet", "typing with no recipient");
    await send("Enter with no recipient");
    await sleep(300);
    check(JSON.stringify(await ask({ step: "large-reached" })) === JSON.stringify(before), `${now.name}: Enter sent a message that had no recipient`);
    check((await value()) === "To nobody yet", `${now.name}: Enter with no recipient changed the draft to ${JSON.stringify(await value())}`);
    await real(button("Choose", ".team-compose"), "Choose");
    await wait(says("Only the session you choose receives the message.", "dialog[open]"), "the recipient picker, from all workstreams");
    await real(`[...document.querySelectorAll("dialog[open] .team-pick .ui-list-row-main")].find((b) => b.textContent.includes("Docs and reviews"))`, '"Docs and reviews" in the picker');
    await noDialog("the picker closed by the choice");
    await wait(says("Docs and reviews", TO), "the recipient row naming the session that was chosen");
    check((await value()) === "To nobody yet", `${now.name}: choosing a recipient changed the draft`);
    await real(composer, "the composer, with its recipient");
    await send("Enter with one recipient");
    await wait(`${composer}?.value === ""`, "the message, sent by Enter");
    const reached = await ask({ step: "large-reached" });
    check(reached.length === before.length + 1 && reached.at(-1) === "claude:docs", `${now.name}: one message to one session reached ${JSON.stringify(reached.slice(before.length))}`);

    // ---- activity and the receipt ----
    await real(radio("What to show", "Activity"), "Activity");
    const ACTIVITY = '.team-main [aria-label="Activity"]';
    await wait(says("To nobody yet", ACTIVITY), "the message in the activity");
    await real(`[...document.querySelectorAll(${JSON.stringify(`${ACTIVITY} button`)})].find((b) => b.textContent.trim() === "Receipt")`, "Receipt");
    await wait(says("1 recipient · 0 other sessions", "dialog[open]"), "the receipt");
    await sweep("the delivery receipt");
    await real(button("Done", "dialog[open]"), "Done in the receipt");
    await noDialog("the receipt closed");
    await real(radio("What to show", "Conversation"), "Conversation");

    // ---- the overview: beside the conversation it hides and shows; over it, the scrim and Escape close it ----
    if (now.side === "inline") {
      await real(labelled("Hide the overview", ".team"), "Hide the overview");
      await wait(`document.querySelector(".team").dataset.side === "hidden"`, "the overview, hidden");
      await openOverview();
    } else {
      await openOverview();
      await sweep("the overview open");
      await scrim("the scrim beside the overview");
      await wait(`document.querySelector(".team").dataset.side === "closed"`, "the overview closed by its scrim");
      await openOverview();
      const sideClose = labelled("Close", SIDE);
      await wait(sideClose, "Close in the overview");
      check(await run(`document.activeElement === ${sideClose}`), `${now.name}: the overview opened and the focus isn't in it`);
      await real(sideClose, "Close in the overview");
      await wait(`document.querySelector(".team").dataset.side === "closed"`, "the overview closed by its Close");
      check(await run(`document.activeElement === document.querySelector('.team [aria-label^="Show the overview"]')`), `${now.name}: closing the overview didn't give the focus back to the button that opens it`);
      if (POINTER) {
        await openOverview();
        await keyed(await desk.key(ESCAPE), "Escape with the overview open");
        await wait(`document.querySelector(".team").dataset.side === "closed"`, "the overview closed by Escape");
      }
      await openOverview();
    }
    // ---- a dialog from the overview, and out of it ----
    const overDrawer = (await held("side")) === "open";
    await real(button("Appoint coordinator", SIDE), "Appoint coordinator");
    await wait(says("allows nothing by itself", "dialog[open]"), "what appointing does and doesn't do");
    await sweep("appointing a coordinator");
    await titleBar("appointing a coordinator");
    if (POINTER) {
      // Escape closes what is on top, and only that: the panel the dialog was opened from is still open.
      await keyed(await desk.key(ESCAPE), "Escape in a dialog opened from the overview");
      await noDialog("the dialog closed by Escape");
      if (overDrawer) check((await held("side")) === "open", `${now.name}: Escape in a dialog closed the overview under it as well`);
      await real(button("Appoint coordinator", SIDE), "Appoint coordinator, again");
      await wait(says("allows nothing by itself", "dialog[open]"), "the dialog again");
    }
    await real(button("Cancel", "dialog[open]"), "Cancel in the dialog");
    await noDialog("the dialog closed");
    if ((await held("side")) === "open") await scrim("the scrim beside the overview, at the end");

    await picture(`desktop-${layout.name}`);
  };

  // ---- the sizes the app can have here ----
  const area = screen.getPrimaryDisplay().workArea;
  const at = [area.x + 16, area.y + 16];
  const usual = [Math.min(1400, area.width - 32), Math.min(900, area.height - 32)];
  check(usual[0] >= 1200 && usual[1] >= 700, `This screen's work area (${area.width} by ${area.height}) has no room for the app's usual window`);
  const layouts = [
    { name: `usual-${usual[0]}x${usual[1]}`, size: usual, at, zoom: 1 },
    { name: "smallest-720x480", size: [720, 480], at, zoom: 1 },
    { name: `usual-${usual[0]}x${usual[1]}-150`, size: usual, at, zoom: 1.5 },
    { name: `usual-${usual[0]}x${usual[1]}-200`, size: usual, at, zoom: 2 },
    { name: "smallest-720x480-150", size: [720, 480], at, zoom: 1.5 },
    { name: "smallest-720x480-200", size: [720, 480], at, zoom: 2 },
    { name: POINTER ? "maximized" : "screen-sized", max: true, zoom: 1 },
    { name: POINTER ? "maximized-200" : "screen-sized-200", max: true, zoom: 2 },
    { name: `usual-${usual[0]}x${usual[1]}-dark`, size: usual, at, zoom: 1, theme: "dark" },
  ].filter((l) => !process.env.TEAM_DESKTOP_ONLY || process.env.TEAM_DESKTOP_ONLY.split(",").some((only) => l.name.startsWith(only)));

  w.setPosition(...at);
  w.showInactive();
  await sleep(600);
  if (POINTER) {
    // Somebody else's work is never pressed into, and their pointer never taken from under their hand.
    const QUIET = 20_000;
    const free = await desk.native({ do: "free" });
    if (!free.ok || !free.shown || free.idle < QUIET) {
      w.hide();
      check(false, `The desktop is in use (${!free.shown ? "another window covers this one" : `something was pressed or moved ${Math.round(free.idle / 1000)} seconds ago`}). Nothing was pressed. Run it again on a desktop nobody is using, or with TEAM_DESKTOP_HANDS=none for Windows' hit-test alone.`);
      return;
    }
    w.show();
    w.setAlwaysOnTop(true);
    w.focus();
  }
  await ask({ step: "coordinator-begin" });
  try {
    for (const layout of layouts) {
      try {
        await walk(layout);
      } catch (error) {
        // One size that can't be walked through is said, and the next is still walked.
        check(false, `${layout.name}: the walk stopped: ${String(error.message).split("\n")[0].slice(0, 400)}`);
        now?.presses.push({ what: "the walk", took: false, why: String(error.message).split("\n")[0].slice(0, 400) });
        await picture(`desktop-${layout.name}-stopped`).catch(() => {});
        await run(`document.querySelector("dialog[open]")?.close(); void 0`).catch(() => {});
      }
    }

    // ---- a panel open over the conversation when the window grows: it stands beside it, and nothing is left over the page ----
    try {
      w.webContents.setZoomFactor(1);
      if (w.isMaximized()) w.unmaximize();
      w.setSize(720, 480);
      w.setPosition(...at);
      await sleep(400);
      now = { name: "growing", zoom: 1, window: w.getSize(), sweeps: [], presses: [], titleBar: [] };
      record.layouts.push(now);
      for (const [open, state] of [
        [openNavigation, "rail"],
        [openOverview, "side"],
      ]) {
        w.setSize(720, 480);
        await wait(`document.querySelector(".team").dataset.rail === "closed"`, "the narrow room");
        await open();
        await wait(`document.querySelector(".team").dataset.${state} === "open" && document.querySelector(".team-scrim")`, "the panel over the conversation");
        w.setSize(...usual);
        await wait(`document.querySelector(".team").dataset.rail === "inline"`, "the wide room");
        await sleep(300);
        check(!(await run(`Boolean(document.querySelector(".team-scrim"))`)), `Growing the window with the ${state === "rail" ? "navigation" : "overview"} open left its scrim over the page`);
        check(await run(`document.querySelector(".team-main").inert !== true`), `Growing the window with the ${state === "rail" ? "navigation" : "overview"} open left the conversation out of reach`);
        await sweep(`grown with the ${state === "rail" ? "navigation" : "overview"} open`);
      }
    } catch (error) {
      check(false, `growing: the walk stopped: ${String(error.message).split("\n")[0].slice(0, 400)}`);
    }

    // ---- the title bar under the pointer: it moves the window, and Windows' maximize is Windows' ----
    w.webContents.setZoomFactor(1);
    if (w.isMaximized()) w.unmaximize();
    w.setSize(...usual);
    w.setPosition(...at);
    await sleep(400);
    now = { name: "title bar", zoom: 1, window: w.getSize(), sweeps: [], presses: [], titleBar: [] };
    record.layouts.push(now);
    const blank = await run(`(() => { const bar = document.querySelector(".topbar"); const r = bar.getBoundingClientRect(); const y = r.top + r.height / 2; for (let x = innerWidth / 2; x > 0; x -= 4) { const el = document.elementFromPoint(x, y); if (el && bar.contains(el) && !el.closest("button, a, input, select, [tabindex]")) return [x, y]; } return null; })()`);
    check(Boolean(blank), "The top bar has no empty point to take hold of");
    if (blank && POINTER) {
      const from = w.getPosition();
      await keyed(await desk.drag(blank, [blank[0] + 80, blank[1] + 50]), "dragging the top bar");
      const to = w.getPosition();
      now.moved = [to[0] - from[0], to[1] - from[1]];
      check(Math.abs(now.moved[0] - 80) <= 6 && Math.abs(now.moved[1] - 50) <= 6, `Dragging the top bar 80 by 50 moved the window ${now.moved.join(" by ")}`);
      // Twice on the same stretch, as a person does to make a window fill the screen, and again to put it back.
      const bar = await run(`(() => { const a = navigator.windowControlsOverlay.getTitlebarAreaRect(); return { to: a.x + a.width, y: a.height / 2, width: innerWidth }; })()`);
      const maximize = [bar.to + (bar.width - bar.to) / 2, bar.y];
      const pressed = await desk.native({ do: "click", at: desk.toScreen(maximize) });
      await sleep(600);
      now.presses.push({ what: "Windows' maximize", took: pressed.ok && w.isMaximized() });
      check(pressed.ok && w.isMaximized(), "A press on Windows' maximize didn't maximize the window");
      const again = await run(`(() => { const a = navigator.windowControlsOverlay.getTitlebarAreaRect(); return [a.x + a.width + (innerWidth - a.x - a.width) / 2, a.height / 2]; })()`);
      const restored = await desk.native({ do: "click", at: desk.toScreen(again) });
      await sleep(600);
      now.presses.push({ what: "Windows' restore", took: restored.ok && !w.isMaximized() });
      check(restored.ok && !w.isMaximized(), "A press on Windows' restore didn't put the window back");
    }
  } finally {
    w.setAlwaysOnTop(false);
    writeFileSync(join(OUT, "desktop-record.json"), `${JSON.stringify(record, null, 2)}\n`);
  }
  const asked = record.layouts.reduce((n, l) => n + l.sweeps.reduce((m, s) => m + s.controls, 0), 0);
  const presses = record.layouts.flatMap((l) => l.presses);
  const states = record.layouts.reduce((n, l) => n + l.sweeps.length, 0);
  console.log(
    `Desktop: ${record.layouts.filter((l) => l.sweeps.length).length} sizes; Windows was asked about ${asked} controls in ${states} states; ${
      POINTER ? `${presses.filter((p) => p.took).length} of ${presses.length} real presses and keys were taken` : "NO REAL PRESSES: scripted presses only (TEAM_DESKTOP_HANDS=none)"
    }.`,
  );
};
