// Synthetic, isolated Workbench only. node experiments/teams-acceptance/ui-m4-m5/inspect.mjs
const { app, BrowserWindow, nativeTheme } = require("electron");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const { PROFILE, LAB, KEY } = process.env;
if (!PROFILE || !KEY || !/^http:\/\/127\.0\.0\.1:\d+$/.test(LAB)) throw Error("Run via inspect.mjs");
app.setPath("userData", join(PROFILE, "browser"));
app.commandLine.appendSwitch("force-device-scale-factor", "1");
app.disableHardwareAcceleration();
app
  .whenReady()
  .then(async () => {
    const w = new BrowserWindow({
      width: 1400,
      height: 920,
      useContentSize: true,
      show: false,
      webPreferences: { sandbox: true, backgroundThrottling: false, partition: "inspector" },
    });
    const web = w.webContents,
      wait = (ms) => new Promise((r) => setTimeout(r, ms));
    const ours = (url) => url.startsWith(LAB + "/");
    web.session.webRequest.onBeforeRequest((r, done) => done({ cancel: !ours(r.url) && !r.url.startsWith("data:") && !r.url.startsWith("blob:") }));
    web.session.webRequest.onBeforeSendHeaders((r, done) => {
      if (ours(r.url)) r.requestHeaders.Authorization = "Bearer " + KEY;
      done({ requestHeaders: r.requestHeaders });
    });
    const run = (fn, ...args) => web.executeJavaScript("(" + fn + ")(..." + JSON.stringify(args) + ")");
    async function until(fn, ...args) {
      for (let i = 0; i < 200; i++) {
        if (await run(fn, ...args)) return;
        await wait(80);
      }
      throw Error("timeout " + fn + " " + (await run(() => document.body.innerText.slice(0, 120))));
    }
    async function click(selector, text = "", at = 0) {
      assert.ok(
        await run(
          (q, t, n) => {
            const el = [...document.querySelectorAll(q)].filter((e) => e.getClientRects().length && e.innerText.includes(t))[n];
            if (!el || el.disabled) return false;
            el.focus();
            el.click();
            return true;
          },
          selector,
          text,
          at,
        ),
        selector + " " + text,
      );
      await wait(130);
    }
    const key = async (keyCode) => {
      for (const type of ["keyDown", "char", "keyUp"]) {
        if (type === "char" && keyCode !== "Enter") continue;
        web.sendInputEvent({ type, keyCode: type === "char" ? "\r" : keyCode });
      }
      await wait(160);
    };
    const escapeTop = () => key("Escape");
    const focus = (selector) => run((q) => document.querySelector(q).focus(), selector);
    const focused = (selector) => run((q) => document.activeElement.matches(q), selector);
    const main = ".project-roles";
    let checks = 0;
    async function layout(stage) {
      for (const zoom of [1, 2]) {
        w.setContentSize(1400 * zoom, 880 * zoom);
        web.setZoomFactor(zoom);
        await until(() => innerWidth === 1400 && innerHeight === 880);
        for (const theme of ["light", "dark"]) {
          nativeTheme.themeSource = theme;
          await until((t) => matchMedia("(prefers-color-scheme: dark)").matches === (t === "dark"), theme);
          for (const width of [280, 320, 400, 480]) {
            await run((n) => {
              const side = document.querySelector("aside.inspection");
              if (side) side.style.width = n + "px";
              for (const d of document.querySelectorAll("dialog.decision-sheet,dialog.wb-dialog")) d.style.width = n + "px";
            }, width);
            // Hidden Electron windows may throttle resize delivery. Take a frame
            // before checking the actual popover and trigger geometry.
            if (await run(() => !!document.querySelector(".ui-menu-list"))) await web.capturePage();
            await wait(60);
            const errors = await run(measure, width);
            assert.deepEqual(errors, [], stage + " " + theme + " " + width + " @" + zoom + " " + JSON.stringify(errors));
            checks++;
          }
        }
      }
      web.setZoomFactor(1);
      w.setContentSize(1400, 880);
      await run(() => document.querySelectorAll("dialog.decision-sheet,dialog.wb-dialog,aside.inspection").forEach((e) => e.style.removeProperty("width")));
      console.log("PASS", stage);
    }
    await w.loadURL("data:text/html,<title>Preparing local fixture</title>");
    web.debugger.attach("1.3");
    await web.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    // Drive synthetic board refreshes through the same subscription as a second window.
    await web.debugger.sendCommand("Page.enable");
    await web.debugger.sendCommand("Page.addScriptToEvaluateOnNewDocument", {
      source: "window.EventSource=class extends EventSource {constructor(...a){super(...a);window.feed=this}}",
    });
    await w.loadURL(LAB + "/?view=workspace");
    await until(() => !!document.querySelector(".stream-links"));
    // Drive the same inspector before opening any project dialogs. Resize the pane
    // inside a wide shell so a viewport breakpoint cannot mask a bad peer layout.
    await layout("workstream");
    await click("aside button", "Responsibilities");
    await layout("responsibilities");
    await escapeTop();
    assert.ok(await focused(".stream-links button"));
    await click(".selectTask", "Take card payments");
    await until(() => !!document.querySelector(".record-inspector .reviewReport"));
    assert.deepEqual(await run(() => {
      const header = document.querySelector(".record-inspector > header");
      return [header.querySelector("h2").textContent, header.querySelector(".objective")?.textContent ?? null];
    }), ["Take card payments", null]);
    assert.ok(await run(() => {
      const call = document.querySelector(".reviewReport"), edit = document.querySelector(".taskActions");
      return call.getBoundingClientRect().bottom <= edit.getBoundingClientRect().top;
    }));
    await click(".record-inspector summary", "Display grouping");
    await layout("task and grouping");
    await click(".person", "Cart totals");
    await until(() => !!document.querySelector(".inspection [role=tab]"));
    await click(".inspection [role=tab]", "Plan");
    await key("Right");
    await until(() => !!document.querySelector('.inspection [aria-selected=true][role=tab]')?.innerText.includes("Details"));
    await click(".session-info summary", "Working directory");
    await click(".session-info summary", "Tokens");
    await layout("session details");
    // The first visit restores the task selected above. A second opens the overview.
    await click(".streamLink", "Checkout");
    await until(() => !!document.querySelector(".record-inspector"));
    await click(".streamLink", "Checkout");
    await until(() => !!document.querySelector(".stream-links"));
    await run(() => {
      window.testCalls = [];
      const real = window.fetch;
      window.fetch = async (...args) => {
        const url = String(args[0]),
          post = args[1]?.method === "POST";
        if (post) {
          const data = JSON.parse(args[1].body);
          window.testCalls.push(data);
          if (window.refuse && url.endsWith("designations")) return Response.json({ error: "Refused for this test" }, { status: 409 });
        }
        const response = await real(...args);
        if (!post && url === "/api/sessions" && response.ok) {
          const rows = await response.json();
          if (Array.isArray(rows)) for (const r of rows) if (["codex:reviewer", "claude:lead"].includes(r.key)) r.title = "Same title " + "LongName".repeat(17);
          return Response.json(rows);
        }
        if (!post && url.includes("/working-state/board") && window.mutate) {
          const board = await response.json();
          const live = board.designations.filter((d) => d.state === "live");
          if (window.mutate === "replace") live[0].id += "replaced";
          if (window.mutate === "missing") live[0].session = "claude:missing";
          if (window.mutate === "ask") for (const project of board.projects) project.mode = "ask";
          board.designations.reverse();
          return Response.json(board);
        }
        return response;
      };
      // The page never touches the system clipboard.
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async (v) => {
            if (window.rejectCopy) throw Error();
            window.copied = v;
          },
        },
      });
    });
    await click("aside button", "Checkouts");
    await click("[data-suggestion] summary");
    await layout("checkouts");
    await click(".checkout-add");
    await layout("manual");
    await click(".checkout-form button", "Cancel");
    await click('[title="Project details"]');
    await until(() => !!document.querySelector(".projectDetails"));
    await layout("project");
    await click(".project-row", "Agent claims");
    await click(".ui-choices label", "Off");
    await until(() => !!document.querySelector(".policy-effects"));
    await layout("claims");
    const refreshPolicy = (mode) =>
      run((next) => {
        window.mutate = next;
        window.feed.dispatchEvent(new Event("change"));
      }, mode);
    assert.ok(await run(()=>!!window.feed));
    await refreshPolicy("ask");
    await until(() => document.querySelector(".decision-sheet input[value=ask]")?.checked);
    await refreshPolicy(null);
    await until(() => document.querySelector(".decision-sheet input[value=allow]")?.checked);
    assert.ok(await run(() => document.querySelector(".decision-sheet .ui-button--primary").disabled));
    assert.ok(await run(() => document.querySelector(".decision-sheet").innerText.includes("choose again")));
    assert.equal(await run(() => window.testCalls.length), 0);
    await escapeTop();
    await click(".project-row", "Project roles");
    await until(() => document.querySelectorAll(".assignment-more").length === 2);
    await click(".assignment-meta summary");
    await until(() => {
      const [a, b] = [...document.querySelectorAll(".assignment-info > strong")].map((x) => x.innerText);
      return a.length > 100 && a === b;
    });
    await layout("assigned");
    // Zoom across the breakpoint while a role dialog is open. The new drawer must stay behind it.
    await focus(".assignment-more");
    web.setZoomFactor(2);
    await web.capturePage();
    await until(() => !!document.querySelector(".ui-dialog--side:modal"));
    assert.ok(await run(() => {
      const trigger = document.querySelector(".assignment-more");
      const b = trigger.getBoundingClientRect();
      return trigger.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
    }));
    web.setZoomFactor(1);
    await web.capturePage();
    await until(() => !document.querySelector(".ui-dialog--side:modal"));
    for (const i of [0, 1]) {
      const trigger = ".project-assignment:nth-child(" + (i + 1) + ") .assignment-more";
      await focus(trigger);
      assert.ok(await focused(trigger));
      await key(i ? "Space" : "Enter");
      await until(() => !!document.querySelector("[role=menu]"));
      await layout("menu " + i);
      await key("End");
      assert.ok(await focused(".ui-menu-item--danger"));
      await key("Home");
      await key("Down");
      await key("Enter");
      assert.equal(await run(() => window.copied), await run((q) => document.querySelector(q).closest("article").querySelector("code").textContent, trigger));
      await key("Space");
      await key("Up");
      await key("Enter");
      assert.ok(await focused(".decision-sheet .decision-sheet .ui-dialog-foot button:first-child"));
      assert.match(await run(() => document.querySelector(".decision-sheet .decision-sheet").innerText), i ? /verdicts stand/ : /loses its leader/);
      await layout("remove " + i);
      await escapeTop();
      assert.ok(await focused(trigger));
      assert.ok(await run(() => document.querySelector(".assignment-meta").open));
    }
    assert.equal(await run(() => window.testCalls.length), 0);
    await click(main + " .ui-dialog-foot button", "Done");
    await click(".review-suggestions");
    await until(() => !!document.querySelector(".placement-options input"));
    await focus(".placement-options input");
    await key("Space");
    assert.match(await run(() => document.querySelector(".placement-options").innerText), /Reviewed/);
    await key("Right");
    await until(() => !!document.querySelector("input[value=here]:checked"));
    await click(".grouping-reason summary");
    await layout("evidence");
    await key("Tab");
    await focus("input[value=here]:checked");
    await key("Right");
    await layout("redirect");
    await until(() => !!document.querySelector(".placement-options select"));
    await run(() => {
      const s = document.querySelector(".placement-options select");
      s.selectedIndex = 1;
      s.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await click(".grouping-footer button", "Review changes");
    await until(() => !!document.querySelector(".grouping-preview[hidden]"));
    await layout("review");
    await escapeTop();
    assert.ok(await run(() => document.querySelector(".placement-options select").selectedIndex === 1 && document.querySelector(".grouping-reason").open));
    await focus(".placement-options .ui-info-trigger");
    await key("Enter");
    await until(() => !!document.querySelector(".ui-info-note:popover-open"));
    await escapeTop();
    assert.ok(await focused(".ui-info-trigger"));
    await click(".placement-options label", "Pin here");
    await click(".grouping-footer button", "Review changes");
    await until(() => !!document.querySelector(".grouping-preview[hidden]"));
    await click(".grouping-footer button", "Back");
    assert.ok(await run(() => document.querySelector("input[value=here]").checked && window.testCalls.every((d) => d.preview)));
    await click(".grouping-footer button", "Close");
    await until(() => !document.querySelector(".grouping-preview"));
    console.log("PASS reviewed decisions are previews only", checks);
    await click(".project-row", "Project roles");
    const more = ".assignment-more",
      remove = ".ui-menu-item--danger",
      confirm = ".decision-sheet .decision-sheet .ui-button--danger";
    await click(more);
    await escapeTop();
    assert.ok(await focused(more));
    await click(more);
    await run(() => document.querySelector(".assignment-info").dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    await until(() => !document.querySelector("[role=menu]"));
    await run(() => {
      window.rejectCopy = true;
    });
    await click(more);
    await click("[role=menuitem]", "Copy session ID");
    await until(() => document.body.innerText.includes("manually"));
    await click(more);
    await click(remove);
    await run(() => {
      window.refuse = true;
    });
    await click(confirm);
    await until(() => !!document.querySelector(".roleOutcome [role=alert]"));
    assert.equal(await run(() => document.querySelectorAll(".assignment-more").length), 2);
    await run(() => {
      window.mutate = "replace";
    });
    await click(confirm);
    await until((q) => document.querySelector(q)?.disabled, confirm);
    await escapeTop();
    await click(more);
    await click(remove);
    await run(() => {
      window.mutate = "missing";
    });
    await click(confirm);
    await until(() => document.body.innerText.includes("Session not in the list"));
    await escapeTop();
    await run(() =>
      [...document.querySelectorAll(".project-assignment")]
        .find((x) => x.innerText.includes("not in the list"))
        .querySelector("button")
        .click(),
    );
    await until(() => document.querySelector("[role=menuitem]")?.disabled);
    await escapeTop();
    await run(() => {
      window.refuse = false;
      window.mutate = null;
      window.testCalls = [];
    });
    for (const left of [1, 0]) {
      await click(more);
      await click(remove);
      await run((q) => {
        const b = document.querySelector(q);
        b.click();
        b.click();
      }, confirm);
      await until((n) => document.querySelectorAll(".assignment-more").length === n, left);
      assert.equal(await run(() => window.testCalls.filter((x) => x.action === "remove").length), 2 - left);
    }
    assert.ok(await focused(".project-roles .ui-dialog-foot .ui-button--primary"));
    await key("Enter");
    await until(() => !!document.querySelector(".board-role-form input"));
    const typed = "codex:manual";
    await run((v) => {
      const input = document.querySelector(".board-role-form input");
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, v);
      input.dispatchEvent(new Event("input", { bubbles: true }));
      const s = document.querySelector(".board-role-form [name=role]");
      s.selectedIndex = 1;
      s.dispatchEvent(new Event("change", { bubbles: true }));
    }, typed);
    await click(".decision-sheet .decision-sheet button", "Review assignment");
    await until((v) => document.querySelector(".decision-sheet .decision-sheet code")?.innerText === v, typed);
    await escapeTop();
    assert.equal(await run(() => document.querySelector(".board-role-form input").value), typed);
    assert.ok(await run(() => !window.testCalls.some((x) => x.action === "designate")));
    console.log("PASS failed, stale and missing assignments, exact single removals, empty state and manual review");
    app.exit(0);
  })
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });

// Called in the renderer. Measure boxes, never pixel colours.
function measure(width) {
  const errors = [];
  const rect = (e) => e.getBoundingClientRect(),
    near = (a, b, what) => {
      if (Math.abs(a - b) > 1) errors.push([what, a, b]);
    };
  const all = (q) => [...document.querySelectorAll(q)].filter((e) => e.getClientRects().length);
  for (const group of all(".decision-pair,.ui-choices,.grouping-footer .ui-actions,.taskActions .ui-peers,.inspection [role=tablist]")) {
    const peers = [...group.children].filter((e) => e.getClientRects().length);
    if (peers.length < 2) continue;
    const boxes = peers.map(rect);
    for (const b of boxes) {
      near(b.width, boxes[0].width, "width " + group.className);
      near(b.height, boxes[0].height, "height " + group.className);
    }
    if (!boxes.every((b) => Math.abs(b.top - boxes[0].top) <= 1) && !boxes.every((b) => Math.abs(b.left - boxes[0].left) <= 1)) errors.push("partial wrap");
  }
  const rows = all(".projectDetails .project-row");
  if (rows.length)
    for (const row of rows) {
      near(rect(row.firstElementChild).left, rect(rows[0].firstElementChild).left, "label");
      near(rect(row.children[1]).right, rect(rows[0].children[1]).right, "value");
    }
  for (const el of all(".assignment-head,.ui-topic")) {
    const icon = el.querySelector(".assignment-more,.ui-info-trigger svg");
    if (!icon) continue;
    const r = document.createRange();
    r.selectNodeContents(el.firstChild);
    const b = el.firstChild instanceof HTMLElement ? rect(el.firstElementChild) : r.getBoundingClientRect();
    const i = rect(icon);
    near((i.top + i.bottom) / 2, (b.top + b.bottom) / 2, "center " + el.textContent.slice(0, 14));
  }
  for (const el of all(
    ".projectDetails,.inspection,.ui-dialog-body,.ui-menu-list,.ui-choices label,.decision-pair button,.grouping-preview,.checkout-form,.checkout-parent,.ui-info-note:popover-open,.assignment-info,.stream-scroll,.record-inspector,.record-grouping,.session-info,.inspection .ui-copy-field",
  )) {
    if (el.scrollWidth > el.clientWidth + 1) errors.push([el.className, "overflow", el.scrollWidth - el.clientWidth]);
  }
  for (const e of all(".ui-menu-list,.ui-info-note:popover-open")) {
    const b = rect(e);
    if (b.left < 0 || b.top < 0 || b.right > innerWidth + 1 || b.bottom > innerHeight + 1) errors.push(["outside", e.className, b.x, b.y, b.width, b.height, innerWidth, innerHeight]);
  }
  for (const e of all(".project-assignment")) {
    const left = rect(e).left;
    near(rect(e.querySelector(".ui-badge")).left, left, "badge edge");
    const more = rect(e.querySelector(".assignment-more"));
    near(more.width, 34, "menu target");
    near(more.height, 34, "menu target");
  }
  for (const el of all(".ui-info-trigger")) {
    const b = rect(el);
    if (b.width < 24 || b.width > 28 || b.height < 24 || b.height > 28) errors.push(["help target", b.width, b.height]);
  }
  for (const el of all(":focus-visible")) {
    const s = getComputedStyle(el),
      ring = parseFloat(s.outlineWidth) + parseFloat(s.outlineOffset),
      b = rect(el);
    for (let p = el.parentElement; p && !p.matches(":popover-open,:modal"); p = p.parentElement) {
      if (getComputedStyle(p).overflowX === "visible" || p.clientWidth === 0) continue;
      const x = rect(p).left + p.clientLeft;
      if (b.left - ring < x - 1 || b.right + ring > x + p.clientWidth + 1) errors.push(["clipped focus", el.className, p.className]);
    }
  }
  const panel = document.querySelector("aside.inspection");
  if (panel) near(rect(panel).width, width, "panel");
  return errors;
}
