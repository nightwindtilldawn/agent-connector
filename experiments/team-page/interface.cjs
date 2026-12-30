// Run with npm run test:interface. Uses room.cjs's private profile, synthetic engine and offscreen window.
// Fail on the geometry and interactions, rather than comparing antialiased text across Windows installations.
module.exports = async function checkInterface({ ask, open, load, run, wait, check, shot, size, type, sleep, w }) {
  await open({ web: "this", replies: true });
  await ask({ step: "talk" });
  await ask({ step: "interface-requests" });
  const wc = w.webContents;
  wc.debugger.attach("1.3");
  await wc.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  const key = async (keyCode, modifiers = []) => {
    for (const type of ["keyDown", "keyUp"]) wc.sendInputEvent({ type, keyCode, modifiers });
    await sleep(100);
  };
  const el = (selector) => `document.querySelector(${JSON.stringify(selector)})`;
  const focus = async (selector) => {
    await wait(el(selector));
    await run(`${el(selector)}.focus()`);
  };
  const show = async (id, theme) => {
    await load("?view=sessions&session=claude%3A" + id, theme);
    await wait(el(".card .ui-actions, .card button"), "the synthetic request");
    await wait(el(".composer textarea"), "the reply field");
    await sleep(200);
  };

  function question() {
    const get = (selector) => document.querySelector(selector);
    const box = get("fieldset.question");
    const reply = get(".composer textarea");
    const spill = [...document.querySelectorAll(".card, .card fieldset, .card label, .card button, .card legend")].some(
      (x) => x.scrollWidth > x.clientWidth + 1,
    );
    const offsets = [...box.querySelectorAll("label input[type=radio]")].map((choice) => {
      const line = choice.nextElementSibling;
      const r = choice.getBoundingClientRect();
      return Math.abs(r.top + r.height / 2 - line.getBoundingClientRect().top - parseFloat(getComputedStyle(line).lineHeight) / 2);
    });
    return {
      window: [innerWidth, innerHeight], card: [get(".card").clientWidth, get(".card").scrollWidth], field: [box.clientWidth, box.scrollWidth], reply: reply.clientWidth,
      spill: spill || document.documentElement.scrollWidth > innerWidth + 1,
      aligned: offsets.length === 2 && offsets.every((n) => n < 3),
      transcript: !!get(".transcript strong") && !!get(".transcript table") && !!get(".transcript a"),
    };
  }

  // These two controls have opaque foregrounds. Deny's transparent fill uses the card surface underneath.
  function contrast() {
    const luminance = (color) => {
      const rgb = color.match(/[\d.]+/g).map(Number);
      if (rgb.length !== 3) throw Error("Expected opaque sRGB for this check: " + color);
      return rgb.reduce((l, n, i) => l + [0.2126, 0.7152, 0.0722][i] * (n <= 10.31475 ? n / 3294.6 : ((n / 255 + 0.055) / 1.055) ** 2.4), 0);
    };
    return ["Deny", "Allow once"].map((name) => {
      const button = [...document.querySelectorAll(".card button")].find((x) => x.innerText === name);
      let surface = button;
      while (getComputedStyle(surface).backgroundColor === "rgba(0, 0, 0, 0)") surface = surface.parentElement;
      const fg = luminance(getComputedStyle(button).color), bg = luminance(getComputedStyle(surface).backgroundColor);
      return (Math.max(fg, bg) + 0.05) / (Math.min(fg, bg) + 0.05);
    });
  }

  for (const [width, height, zoom, theme] of [
    [720, 480, 1, "light"], [390, 800, 1, "dark"], [320, 640, 1, "light"], [960, 640, 1, "dark"],
    [1280, 720, 1.25, "light"], [720, 480, 1.5, "light"], [1280, 720, 2, "dark"], [720, 480, 2, "dark"],
  ]) {
    await size([width, height]);
    wc.setZoomFactor(zoom);
    const label = `${theme}-${width}-${zoom}`;
    if (zoom === 1 && (width === 720 || width === 960)) {
      await show("lead", theme);
      const ratios = await run(`(${contrast})()`);
      console.log(label, "Deny / Allow once", ratios);
      check(ratios.every((n) => n >= 4.5), label + " low decision contrast");
      await shot("decision-" + label);
    }
    await show("docs", theme);
    await wait(el("fieldset.question"));
    const metrics = await run(`(${question})()`);
    console.log(label, JSON.stringify(metrics));
    check(Math.abs(metrics.window[0] * zoom - width) <= 2, label + " zoom not applied");
    check(!metrics.spill && metrics.field[0] === metrics.field[1] && metrics.reply >= 160, label + " clipped question or reply");
    check(metrics.aligned, label + " option not aligned to the first line");
    check(metrics.transcript, label + " missing rendered Markdown in the conversation");
    await focus("fieldset.question input[type=radio]");
    await key("Tab");
    check(await run('document.activeElement.matches("fieldset.question input[placeholder]")'), label + " custom field not reached");
    check(await run(`(() => {
      const e = document.activeElement, r = e.getBoundingClientRect();
      return document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2) === e;
    })()`), label + " focused field is covered");
    await shot("question-" + label);
  }

  // Keep both drafts in their original DOM even as the two panes change mode.
  wc.setZoomFactor(1);
  await size([390, 800]);
  const answer = el("fieldset.question input[placeholder]"), reply = el(".composer textarea");
  await type(answer, "Keep my custom answer");
  await type(reply, "One reply to the original session");
  const modal = ".pane-drawer:modal";
  for (const selector of [".pane-tools button:first-child", ".pane-tools button:last-child"]) {
    await focus(selector);
    await key("Space");
    await wait(el(modal), "the pane to open");
    await key("Tab", ["shift"]);
    check(await run(`!!document.activeElement.closest("${modal}")`), "Shift+Tab escaped the drawer");
    await key("Tab");
    if (selector.endsWith("first-child")) {
      await wait('document.querySelector(".sidebar .selection-box")?.offsetWidth > 0', "the active session highlight in the drawer");
    }
    await shot(selector.endsWith("first-child") ? "sessions" : "details");
    await key("Escape");
    await wait(`document.activeElement === ${el(selector)}`, "Escape to restore the pane opener");
  }
  await size([1280, 720]);
  await focus(".side-resize");
  await key("End");
  await focus(".details-resize");
  await key("Home");
  const saved = () => run('[localStorage.getItem("agent-connector.sidebar.v1"), localStorage.getItem("agent-connector.details-width")]');
  const before = await saved();
  check(JSON.parse(before[0])?.width === 480 && Number(before[1]) === 220, "keyboard resize did not reach the bounds");
  await focus(".composer textarea");
  await run(`${reply}.setSelectionRange(4,9)`);
  for (const width of [720, 320, 1280]) {
    await size([width, 620]);
    const m = await run(`(${question})()`);
    check(m.reply >= 160 && !m.spill, "resize squeezed the conversation at " + width);
    check(await run(`${answer}.value === "Keep my custom answer" && ${reply}.value === "One reply to the original session" && ${reply}.selectionStart === 4 && ${reply}.selectionEnd === 9`), "lost draft or selection at " + width);
    check(JSON.stringify(before) === JSON.stringify(await saved()), "temporary clamp changed a saved width");
  }
  await shot("restored");
  await size([390, 720]);
  await load("?view=messages", "light");
  await wait(el(".msg-header .msg-narrow"));
  check(await run('document.querySelector(".pane-tools").clientWidth === document.querySelector(".msg-layout").clientWidth'), "toolbar must span both message views");
  await focus(".msg-header .msg-narrow");
  await key("Space");
  await wait('document.activeElement.matches(".msg-inspector .msg-narrow")', "message inspector return control");
  await focus("#msg-tab-details");
  await key("Right");
  await wait('document.activeElement.matches("#msg-tab-limits")', "limits from the message inspector");
  await shot("message-limits");
  await focus(".msg-inspector .msg-narrow");
  await key("Space");
  await wait('document.querySelector(".msg-workbench").offsetWidth > 0', "the message list to return");
  await shot("message-list");
  // At minimum height and double zoom a fixed sender and recipient used to leave
  // less than one line for the content. Check the visible region, including real scrolling.
  await ask({ step: "interface-message" });
  await size([720, 480]);
  wc.setZoomFactor(2);
  await load("?view=messages", "dark");
  await focus(".msg-row-pick");
  await key("Space");
  await wait('document.activeElement.matches(".msg-inspector .msg-narrow")', "message return control at 200%");
  await wait(el(".msg-detail-body .msg-body strong"), "the delivered message");
  await focus(".msg-detail-body");
  await key("End");
  await wait(`(() => {
    const panel = document.querySelector("#msg-panel-details");
    return panel.scrollTop > 0 && panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 1;
  })()`, "scroll to the end of the message and exchange by keyboard");
  const visibleMessage = await run(`(() => {
    const region = document.querySelector(".msg-detail-body");
    const body = region.querySelector(".msg-body");
    body.scrollIntoView({ block: "center", behavior: "instant" });
    const r = body.getBoundingClientRect();
    return [0.1, 0.5, 0.9].every(f => body.contains(document.elementFromPoint(r.x + 8, r.y + r.height * f)));
  })()`);
  check(visibleMessage, "the message inspector clips the delivered message at 200%");
  await shot("message-zoom");
  await focus("#msg-tab-details");
  await key("Right");
  await wait('document.activeElement.matches("#msg-tab-limits") && document.querySelector("#msg-panel-limits .msg-inspector-scroll")?.clientHeight > 0', "limits after reading a message at 200%");
  await focus(".msg-inspector .msg-narrow");
  await key("Space");
  await wait('document.activeElement.matches(".msg-row-pick")', "return to the opened message");
  wc.setZoomFactor(1);

  // A long message must keep both the reading position and the focused control
  // when the addresses switch between pinned and scrolling with the message.
  await size([390, 700]);
  await key("End");
  await key("Space");
  const paragraph = ".msg-content > .msg-body p:nth-of-type(15)";
  await wait(el(paragraph), "the long exchange");
  await focus(".msg-detail-body");
  const readFrom = async (selector) => {
    await run(`${el(selector)}.scrollIntoView({ block: "start", behavior: "instant" })`);
    await sleep(100);
  };
  await readFrom(paragraph);
  const onScreen = (selector) => run(`(() => {
    const node = ${el(selector)}, r = node.getBoundingClientRect();
    return [r.top + 2, r.bottom - 2].every(y => node.contains(document.elementFromPoint(r.left + 8, y)));
  })()`);
  for (const height of [300, 700]) {
    await size([390, height]);
    check(await onScreen(paragraph), "lost the current paragraph at height " + height);
  }
  await focus(".msg-reading-actions button");
  await size([390, 300]);
  check(await run('document.activeElement.matches(".msg-reading-actions button")') && await onScreen(".msg-reading-actions button"), "lost Copy message when shrinking");
  await key("Tab");
  await size([390, 650]);
  check(await run('document.activeElement.matches(".msg-technical summary")') && await onScreen(".msg-technical summary"), "lost Technical details when growing");

  // A wheel or Page Up can move the reader away from the still-focused
  // control. A resize must not pull them back, even within one layout.
  await readFrom(paragraph);
  await size([400, 650]);
  check(await run('document.activeElement.matches(".msg-technical summary")') && await onScreen(paragraph), "resizing returned to an offscreen control");
  await size([400, 300]);
  check(await onScreen(paragraph), "switching scroll containers returned to an offscreen control");
  await focus(".msg-inspector .msg-narrow");
  await key("Space");
  await wait('document.activeElement.matches(".msg-row-pick")', "return to the long message");
  await key("Home");
  const middle = ".msg-journal > div:nth-of-type(10) .msg-row-pick";
  await readFrom(middle);
  await size([400, 270]);
  check(await onScreen(middle), "resizing returned to the top of the message list");

  await size([720, 480]);
  // Preview responses only. A previously empty list can recover a native
  // provider without selecting it, starting it or enabling the offline example.
  await load("?view=workspace", "light");
  await run(`(() => {
    const real = window.fetch;
    window.previewActions = [];
    window.fetch = (url, init) => {
      if (url !== "/api/v1/workbench/native-sessions") return real(url, init);
      const {action, project} = JSON.parse(init.body);
      window.previewActions.push(action);
      if (action !== "preview") return Promise.resolve(Response.json({error:"Unexpected native action"}, {status:409}));
      const options = window.showOptions ? [{id:"sample", name:"Sample", note:"Synthetic", models:true}] : [];
      return Promise.resolve(Response.json({project, token:"synthetic", options}));
    };
  })()`);
  await focus('[aria-label="Open navigation"]');
  await key("Space");
  await focus('.rail [aria-label="New session"]');
  await key("Space");
  const provider = "dialog:modal [name=provider]";
  await wait('document.querySelector("dialog:modal .ui-empty")?.textContent.includes("Live API requests for Claude Agent are off")', "offline status when no provider is available");
  check(await run(`!${el(provider)}`), "empty provider selector has no usable choice");
  await shot("no-providers");
  await run(`window.showOptions = true;
    [...document.querySelectorAll("dialog:modal .ui-empty button")].find(b => b.textContent === "Refresh options").focus()`);
  await key("Space");
  await wait(el(provider), "provider options after refresh");
  check(await run(`(() => {
    const select = ${el(provider)};
    const api = Array.from(select.options).find(o => o.textContent.includes("Claude Agent"));
    return api?.disabled && !select.value && select.querySelector('[value=sample]') && window.previewActions.every(a => a === "preview");
  })()`), "refresh selected or activated a provider, or enabled API requests");
  await shot("recovered-providers");
  await key("Escape");

  // Exercise native Tab in both directions. A focused element behind the shade
  // can have a perfectly valid rectangle and still fail all four hit tests.
  for (const [part, first, theme] of [
    ["navigation", ".rail .search input", "dark"],
    ["inspector", '.inspection [aria-label="Collapse inspector"]', "light"],
  ]) {
    await load("?view=workspace", theme);
    const trigger = `[aria-label="Open ${part}"]`;
    await focus(trigger);
    await key("Space");
    await wait(`document.activeElement === ${el(first)}`, part + " initial focus");
    await shot("drawer-" + part);
    for (const modifiers of [["shift"], ["shift"], [], [], [], []]) {
      await key("Tab", modifiers);
      const visible = await run(`(() => {
        const active = document.activeElement, r = active.getBoundingClientRect();
        return !!active.closest(".ui-dialog--side:modal") && !active.matches("dialog") &&
          [r.left + 3, r.right - 3].every(x => [r.top + 3, r.bottom - 3].every(y => active.contains(document.elementFromPoint(x, y))));
      })()`);
      check(visible, part + " focus escaped or was covered");
    }
    await key("Escape");
    await wait(`document.activeElement === ${el(trigger)}`, part + " opener focus");
  }
  // Archive from a modal navigation pane. Its status belongs in the active
  // accessibility tree, not in the now-inert part of the workspace.
  await focus('[aria-label="Open navigation"]');
  await key("Space");
  const general = '[...document.querySelectorAll(".rail summary")].find(e => e.innerText.trim().startsWith("General sessions"))';
  await wait(general);
  await run(`${general}.focus()`);
  await key("Space");
  await focus('.rail [aria-label^="Archive session"]');
  await key("Space");
  await wait('document.querySelector(".rail [role=status]")?.textContent.includes("Archiving does not stop")', "archive announcement in the drawer");
  const tree = await wc.debugger.sendCommand("Accessibility.getFullAXTree");
  check(tree.nodes.some(x => !x.ignored && x.name?.value?.includes("Archiving does not stop")), "archive message outside the accessibility tree");
  await key("Escape");

  // The interrupted draft and both actions must remain reachable before the navigation pane closes.
  await focus('[aria-label="Open navigation"]');
  await key("Space");
  await focus(".rail .newTask");
  await key("Space");
  const taskTitle = el(".wb-dialog input[name=title]");
  await wait(taskTitle);
  await type(taskTitle, "Keep this task");
  await key("Escape");
  const draft = ".rail [data-task-form]";
  await wait(el(draft), "draft in the open drawer");
  const draftTree = await wc.debugger.sendCommand("Accessibility.getFullAXTree");
  check(draftTree.nodes.some(x => !x.ignored && x.name?.value?.includes("this form isn't finished")), "draft outside the accessibility tree");
  await shot("task-draft");
  await focus(draft + " button");
  await key("Space");
  await wait(`${taskTitle}?.value === "Keep this task"`, "Continue restores the task");
  await key("Escape");
  await focus(draft + " button:last-child");
  await key("Space");
  await wait(`!${el(draft)}`, "Discard clears the task");
  await key("Escape");

  // Start over with the same three short aliases. The cue should take up
  // space only once, wherever a session appears.
  const aliases = { "claude:lead": "Implement passwords", "claude:docs": "Implement caching", "codex:auth": "Implement sign-in" };
  const sessions = Object.fromEntries(Object.entries(aliases).map(([id, name]) => [id, { name }]));
  await run(`localStorage.setItem("agent-connector.sidebar.v1", ${JSON.stringify(JSON.stringify({ sessions }))})`);
  await size([1000, 750]);
  await show("lead", "light");
  const labels = await run('Array.from(document.querySelectorAll(".row-title"), e => e.textContent)');
  for (const name of Object.values(aliases)) check(labels.includes(name), "missing or repeated cue in " + name);
  // A menu press must reach the other menu's outside-click listener, never the row sorter.
  const menuPoints = await run(`[...document.querySelectorAll(".sidebar .session-node[data-sort-id] > .row-wrap .item-menu-button")].map(button => {
    const r = button.getBoundingClientRect(), x = Math.round(r.left+r.width/2), y = Math.round(r.top+r.height/2);
    return button.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
  }).filter(Boolean)`);
  check(menuPoints.length >= 2, "two visible session menus");
  const pressAt = (type, p) => wc.sendInputEvent({ type, ...p, button: "left", clickCount: 1 });
  for (const p of [menuPoints.at(-1), menuPoints[0]]) {
    pressAt("mouseDown", p);
    pressAt("mouseUp", p);
    await wait(el(".sidebar [role=menu]"), "session actions opened");
  }
  check(await run('document.querySelectorAll(".sidebar [role=menu]").length === 1'), "another row left stale session actions open");
  await key("Escape");
  const order = '[...document.querySelectorAll(".sidebar [data-sort-id]")].map(e => e.dataset.sortId).join("|")';
  const beforeSlip = await run(order);
  const trigger = menuPoints[0], slipped = { ...trigger, y: trigger.y + 8 };
  pressAt("mouseDown", trigger);
  wc.sendInputEvent({ type: "mouseMove", ...slipped, modifiers: ["leftButtonDown"], button: "left" });
  await sleep(100);
  const sorting = await run('document.documentElement.classList.contains("sorting")');
  pressAt("mouseUp", slipped);
  await wait(el(".sidebar [role=menu]"), "a small slip still opens session actions");
  check(!sorting && await run(order) === beforeSlip, "session actions started a reorder");
  await key("Escape");
  await size([390, 800]);
  await focus(".pane-tools button:first-child");
  await key("Space");
  // Opening the last menu must not scroll Archive under the pointer.
  const point = await run(`(() => {
    const last = [...document.querySelectorAll(".sidebar .row-wrap .item-menu-button")].at(-1);
    last.scrollIntoView({block:"end",behavior:"instant"});
    const r = last.getBoundingClientRect();
    return {x: Math.round(r.left+r.width/2), y: Math.round(r.top+r.height/2)};
  })()`);
  const clickPoint = () => {
    for (const type of ["mouseDown", "mouseUp"]) wc.sendInputEvent({ type, ...point, button: "left", clickCount: 1 });
  };
  clickPoint();
  await wait(el(".sidebar [role=menu]"), "last session menu");
  check(await run(`!!document.elementFromPoint(${point.x},${point.y})?.closest(".item-menu-button")`), "session actions moved under the pointer");
  clickPoint();
  await wait(`!${el(".sidebar [role=menu]")}`, "second click closes the menu");
  check(!(await run(`!!${el(".sidebar .undo-close")}`)), "second click archived a session");
  await focus(".sidebar .row-wrap:not(.active) .item-menu-button");
  await key("Space");
  await focus(".sidebar .ui-menu-list [role=none]:last-child button");
  await key("Space");
  await focus(".sidebar .undo-close");
  await key("Space");
  await focus(".pane-drawer:modal [aria-label=Close]");
  await key("Tab", ["shift"]);
  check(await run('document.activeElement.matches(".hidden-items > summary")'), "Shift+Tab stuck on a hidden Restore button");
  await key("Escape");

  await ask({ step: "team-on" });
  await ask({ step: "lead-again" });
  await ask({ step: "interface-diagram" });
  await size([920, 610]);
  await load("?view=team", "light");
  await focus(".team-leader-menu");
  await key("Space");
  const leader = '[...document.querySelectorAll("button")].find(e => e.textContent.includes("Leader details"))';
  await wait(leader);
  await run(`${leader}.focus()`);
  await key("Space");
  await focus("dialog:modal [aria-label=Close]");
  await key("Tab", ["shift"]);
  check(await run('document.activeElement.matches("dialog:modal summary")'), "Shift+Tab did not reach the Leader disclosure");
  await key("Escape");

  await size([640, 360]);
  await load("?view=sessions&session=claude%3Alead", "dark");
  const larger = '[...document.querySelectorAll(".transcript button")].find(e => e.innerText === "Open larger")';
  await wait(larger);
  await run(`${larger}.focus()`);
  await key("Space");
  await focus("dialog:modal [aria-label=Close]");
  await key("Tab");
  await key("Down");
  await wait('document.activeElement.matches("dialog:modal .ui-dialog-body") && document.activeElement.scrollTop > 0', "diagram scroll by keyboard");
  await shot("diagram-scroll");
  await key("Escape");

  // A read-only report in a custom panel scrolls just like the diagram in a standard dialog.
  await ask({ step: "interface-progress" });
  await size([1280, 340]);
  await load("?view=workspace", "light");
  await focus(".selectTask");
  await key("Space");
  const progress = '[...document.querySelectorAll(".inspection button")].find(e => e.textContent.includes("Progress report"))';
  await wait(progress, "a progress report in the inspector");
  await run(`${progress}.focus()`);
  await key("Space");
  await focus('.wb-dialog:modal [aria-label="Close"]');
  await key("Tab");
  await key("Down");
  await wait('document.activeElement.matches(".wb-dialog .reading") && document.activeElement.scrollTop > 0', "progress report scroll by keyboard");
  await shot("progress-scroll");
  await key("Tab");
  check(await run('document.activeElement.matches(".wb-dialog [aria-label=Close]")'), "Tab after the report did not return to Close");
  await key("Escape");
  // Ellipsis uses several inline boxes. They must not turn one filename into
  // several spoken words, or hide the provider and status of the result.
  const files = {
    "claude:lead": { name: "Review dashboard-87-config.ts" },
    "codex:auth": { name: "Review dashboard-88-config.ts" },
  };
  await run(`localStorage.setItem("agent-connector.sidebar.v1", ${JSON.stringify(JSON.stringify({ sessions: files }))})`);
  await size([1280, 640]);
  await load("?view=workspace", "dark");
  await type(el(".rail .search input"), "dashboard");
  await wait('document.querySelectorAll(".rail .person .session-cue").length === 2', "two filename matches");
  const results = await wc.debugger.sendCommand("Accessibility.getFullAXTree");
  for (const { name } of Object.values(files)) {
    const button = results.nodes.find(x => !x.ignored && x.role?.value === "button" && x.name?.value?.includes(name));
    check(!!button, "filename split in the accessibility tree: " + name);
  }
  await shot("filenames");
  wc.debugger.detach();
};
