// Run only with the matching private preview.mjs --workspace scratch folder.
const { app, BrowserWindow, nativeTheme } = require("electron");
const { readFileSync, mkdtempSync, writeFileSync } = require("node:fs");
const { join, resolve, basename } = require("node:path");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const scratch = resolve(process.argv[2]);
app.setPath("userData", mkdtempSync(join(tmpdir(), "ac-wb-ui-")));
// Keep 759 and 1019 CSS pixels below their breakpoints even on scaled desktops.
app.commandLine.appendSwitch('force-device-scale-factor','1');
app.disableHardwareAcceleration();
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
app
  .whenReady()
  .then(async () => {
    const { repo, data, pids, root } = JSON.parse(readFileSync(join(scratch, "state.json"), "utf8"));
    if (!basename(root).startsWith("ac-teams45-preview-") || data !== join(root, "data") || resolve(repo) !== process.cwd())
      throw Error("Expected the private M4/M5 preview");
    const { pairingLink, readWorkbenchKey, runningEngine } = await import(pathToFileURL(join(repo, "app/engine.mjs")).href);
    const engine = await runningEngine(data);
    if (!engine || engine.pid !== pids.engine || engine.port !== 4391) throw Error("Preview changed");
    const win = new BrowserWindow({ show: false, width: 1420, height: 900, webPreferences: { sandbox: true, backgroundThrottling: false } });
    const web = win.webContents;
    let errors = 0;
    web.on("console-message", (e) => {
      if (e.level === "error") {
        errors++;
        console.log(e.message.slice(0, 120));
      }
    });
    const c = (fn, ...args) => web.executeJavaScript("(" + fn.toString() + ")(..." + JSON.stringify(args) + ")");
    const wait = async (fn, label) => {
      for (let i = 0; i < 100; i++) {
        if (await c(fn)) {
          console.log("PASS", label);
          return;
        }
        await pause(100);
      }
      throw Error(label);
    };
    const click = async (selector) => {
      if (
        !(await c((x) => {
          const el = document.querySelector(x);
          if (!el) return false;
          el.click();
          return true;
        }, selector))
      )
        throw Error(selector);
      await pause(160);
    };
    const byText = async (name, selector = "button") => {
      if (
        !(await c(
          (n, s) => {
            const el = [...document.querySelectorAll(s)].find((e) => e.innerText.includes(n));
            if (!el) return false;
            el.click();
            return true;
          },
          name,
          selector,
        ))
      )
        throw Error(name);
      await pause(170);
    };
    const capture = async (name) => {
      web.invalidate();
      await pause(140);
      await web.capturePage();
      await pause(120);
      writeFileSync(join(scratch, name + ".png"), (await web.capturePage()).resize({ width: Math.round(win.getContentSize()[0] * 0.85) }).toPNG());
    };
    nativeTheme.themeSource = "light";
    await win.loadURL(await pairingLink(engine, readWorkbenchKey(data)));
    try {
      await wait(() => !!document.querySelector(".selectTask"), "real board");
      await wait(
        () => /General sessions\s*1$/.test(document.querySelector(".projectNav .generalGroup summary")?.innerText.trim() ?? ""),
        "synthetic sessions listed under their project",
      );
      await wait(() => /Unassigned\s*0$/.test(document.querySelector(".collections summary")?.innerText.trim() ?? ""), "no session with a known project is unassigned");
      const sidebar = () => {
        const modes = [...document.querySelectorAll(".navModes button")];
        const look = modes.map((b) => getComputedStyle(b));
        const box = modes.map((b) => b.getBoundingClientRect());
        const input = document.querySelector(".search input");
        const pen = document.createElement("canvas").getContext("2d");
        pen.font = getComputedStyle(input).fontWeight + " " + getComputedStyle(input).fontSize + " " + getComputedStyle(input).fontFamily;
        const tally = modes[1].querySelector(".tally");
        const forced = matchMedia("(forced-colors: active)").matches;
        const active = modes.findIndex(b => b.getAttribute("aria-pressed") === "true");
        return {
          aligned: modes[1].getAttribute("aria-pressed") === "true" || Math.abs(document.querySelector(".collections summary .count").getBoundingClientRect().right -
            document.querySelector(".attentionList summary .count").getBoundingClientRect().right) < 1,
          alignedSegments: box[0].width > 0 && box[1].width === box[0].width && box[0].height === box[1].height &&
            box[0].top === box[1].top && box[0].right < box[1].left,
          sameType: ["fontSize", "fontFamily", "lineHeight", "padding"].every((k) => look[0][k] === look[1][k]),
          colours: forced || (look[0].color !== look[1].color && look[0].backgroundColor !== look[1].backgroundColor),
          selected: active !== -1 && modes[1-active].getAttribute("aria-pressed") === "false" &&
            Number(look[active].fontWeight) > Number(look[1-active].fontWeight) &&
            (forced ? look[active].borderColor !== "transparent" : look[active].boxShadow !== "none" && look[1-active].boxShadow === "none"),
          fits: modes.every((b) => b.scrollWidth <= b.clientWidth && b.scrollHeight <= b.clientHeight) &&
            tally.scrollWidth <= tally.clientWidth && tally.getBoundingClientRect().right <= box[1].right,
          fullName: modes[1].getAttribute("aria-label") === "Active sessions, " + tally.innerText,
          label: modes[1].firstElementChild.innerText.trim() + " " + tally.innerText,
          keys: getComputedStyle(document.querySelector(".search .keys")).display !== "none",
          caps: [...document.querySelectorAll(".search .keys kbd")].map((k) => k.textContent).join("+"),
          room: input.clientWidth - Math.ceil(pen.measureText(input.placeholder).width),
          rail: document.querySelector(".rail").getBoundingClientRect().width,
        };
      };
      const resize = (key) =>
        c((k) => document.querySelector(".rail [role=separator]").dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true })), key);
      const balanced = (v) => v.aligned && v.alignedSegments && v.sameType && v.colours && v.selected && v.fits && v.fullName && v.room >= 0;
      let seen = await c(sidebar);
      if (!balanced(seen) || !seen.keys || seen.caps !== "Ctrl+K" || !/^Active sessions \d+$/.test(seen.label)) throw Error("sidebar controls " + JSON.stringify(seen));
      console.log("PASS", "equal-width navigation segments with one selected surface and search shortcut as keycaps");
      await byText("Active", ".navModes button");
      seen = await c(sidebar);
      if (!balanced(seen)) throw Error("sidebar controls with the other segment chosen " + JSON.stringify(seen));
      await byText("Projects", ".navModes button");
      // One step narrower everything still fits. Below that the hint and the label's second word leave.
      for (const [key, narrow] of [["ArrowLeft", false], ["ArrowLeft", true], ["ArrowLeft", true], ["Home", true]]) {
        await resize(key);
        await pause(160);
        seen = await c(sidebar);
        if (!balanced(seen) || seen.keys === narrow || !(narrow ? /^Active \d+$/ : /^Active sessions \d+$/).test(seen.label))
          throw Error("sidebar at " + seen.rail + " " + JSON.stringify(seen));
      }
      console.log("PASS", "a narrow sidebar drops the shortcut hint and keeps the full accessible name and visible count");
      await c(() => document.querySelector(".rail [role=separator]").dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
      await pause(160);
      seen = await c(sidebar);
      if (!balanced(seen) || !seen.keys) throw Error("sidebar at its default width " + JSON.stringify(seen));
      await c(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true })));
      await wait(() => document.activeElement === document.querySelector(".search input"), "Ctrl+K focuses the search field");
      const arrow = async (key, modifiers = []) => {
        web.sendInputEvent({ type: "keyDown", keyCode: key, modifiers });
        if (key === "Space") web.sendInputEvent({ type: "char", keyCode: " ", modifiers });
        web.sendInputEvent({ type: "keyUp", keyCode: key, modifiers });
        await pause(130);
      };
      await arrow("Down");
      await wait(() => document.activeElement.matches(".attentionList > summary"), "search reaches the first disclosure");
      await c(() => document.querySelector(".projectNav > .line button[title]").focus());
      await arrow("Left");
      await wait(() => document.activeElement.previousElementSibling?.getAttribute("aria-expanded") === "false", "project label collapses with Left");
      await click(".projectNav > .line button[title]");
      await wait(() => !!document.querySelector(".projectNav .streamToggle"), "selecting a project reveals its workstreams");
      await c(() => document.querySelector(".projectNav > .line button[title]").focus());
      await arrow("Down");
      await wait(() => document.activeElement.matches(".streamLink"), "Down skips the workstream toggle");
      await arrow("Left");
      await wait(() => document.activeElement.previousElementSibling?.getAttribute("aria-expanded") === "false", "Left folds without changing selection");
      await arrow("Right");
      await wait(() => document.activeElement.previousElementSibling?.getAttribute("aria-expanded") === "true", "Right reveals the workstream");
      await byText("General sessions", ".generalGroup summary");
      await wait(() => !!document.querySelector(".generalGroup .sessionBranch .sessionBranch"), "native parent-child hierarchy");
      await c(() => document.querySelector(".generalGroup .person").focus());
      await arrow("Left");
      await wait(() => !document.querySelector(".generalGroup .sessionBranch .sessionBranch"), "Left folds native children");
      await arrow("Right");
      await wait(() => !!document.querySelector(".generalGroup .sessionBranch .sessionBranch"), "Right restores native children");
      await c(() => {
        const action = document.querySelector(".generalGroup .branchLine .archiveAction");
        action.focus();
        action.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      });
      await wait(() => document.activeElement === document.querySelector(".generalGroup .sessionBranch .sessionBranch .person"),
        "Down from Archive reaches the next session");
      await click(".generalGroup .sessionBranch .sessionBranch .archiveAction");
      await wait(() => document.activeElement === document.querySelector(".generalGroup .person") &&
        document.querySelector(".workspaceRoot > .sr-only[role=status]")?.textContent.includes("Archived Synthetic child"),
        "keyboard archive announces the change and keeps focus at the parent");
      await click(".archivedGroup summary");
      await click(".archivedGroup .archiveAction");
      await click(".archivedGroup summary");
      await click(".generalGroup .branchToggle");
      await click(".generalGroup summary");
      await c(() => {
        const input = document.querySelector(".search input");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "Synthetic child");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await wait(() => !!document.querySelector(".navScroll .person"), "search finds the child inside a folded branch");
      await c(() => document.querySelector(".search input").focus());
      await arrow("Enter");
      await wait(() => !!document.querySelector(".generalGroup[open] .sessionBranch .sessionBranch .person.chosen"),
        "selecting the search result reveals its project, group and native parent");
      await click(".generalGroup .branchToggle");
      await click(".generalGroup .sessionBranch .person");
      await wait(() => !!document.querySelector(".generalGroup .person.chosen") && !document.querySelector(".generalGroup .sessionBranch .sessionBranch"),
        "selecting a parent preserves its manually folded children");
      await click(".generalGroup .branchToggle");
      await wait(() => !!document.querySelector(".run-plan")?.innerText.includes("Verify sample"), "real session plan");
      await click(".run-plan button");
      await wait(() => !!document.querySelector(".transcript")?.innerText.includes("Synthetic handoff"), "native transcript");
      // The isolated provider has sending disabled. Exercise just the actual dock CSS in both themes.
      // A hidden BrowserWindow otherwise updates activeElement without matching :focus-visible.
      web.debugger.attach("1.3");
      await web.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
      const checkFocus = () => {
        const surface = document.createElement("div");
        surface.className = "composer";
        const field = document.createElement("textarea");
        const button = document.createElement("button");
        button.className = "send";
        surface.append(field, button);
        document.querySelector(".wb .dock").append(surface);
        field.focus();
        const outer = getComputedStyle(surface).outlineStyle;
        const inner = getComputedStyle(field).outlineStyle;
        if (outer !== "solid" || inner !== "none") throw Error("Composer focus outlines " + outer + "/" + inner + " " +
          [...document.styleSheets].flatMap(s => [...s.cssRules]).filter(r => r.selectorText && r.style.outline && field.matches(r.selectorText)).map(r => r.selectorText).join(", "));
        surface.id = "fixture-focus";
      };
      for (const theme of ["dark", "light"]) {
        nativeTheme.themeSource = theme;
        await pause(200);
        await c(checkFocus);
        await arrow("Tab");
        await wait(() => {
          const surface = document.getElementById("fixture-focus");
          return document.activeElement === surface.lastElementChild && getComputedStyle(surface).outlineStyle === "none" &&
            getComputedStyle(surface.lastElementChild).outlineStyle === "solid";
        }, theme + " composer has a single focus ring and independent Send focus");
        await c(() => document.getElementById("fixture-focus").remove());
      }
      web.debugger.detach();
      await capture("session");
      await click(".crumb .archiveAction");
      await wait(() => document.querySelector(".crumb .archiveAction")?.innerText === "Restore" &&
        document.querySelector(".archivedGroup .count")?.innerText === "1" &&
        !document.querySelector(".generalGroup .sessionBranch") &&
        document.querySelector(".transcript")?.innerText.includes("Synthetic handoff"), "archive leaves the selected conversation readable");
      await click(".archivedGroup summary");
      await wait(() => !!document.querySelector(".archivedGroup .sessionBranch .sessionBranch"), "archive keeps native child under parent");
      await click(".archivedGroup .branchLine .archiveAction");
      await wait(() => !document.querySelector(".archivedGroup .count") &&
        document.querySelector(".crumb .archiveAction")?.innerText === "Archive", "restore from archived sessions");
      if (!await c(() => document.querySelector(".generalGroup")?.open)) await byText("General sessions", ".generalGroup summary");
      await wait(() => !!document.querySelector(".generalGroup .sessionBranch .sessionBranch"), "restore returns the full native branch to its project");
      await click(".crumb button");
      await byText("docs-site", ".projectNav>.line button[title]");
      // A paired page has no authority to open native clients. Simulate only
      // its desktop responses here. No launcher, plugin or model is invoked.
      await click('.rail button[aria-label="New session"]');
      await wait(() => document.querySelector(".wb-dialog [role=alert]")?.innerText.includes("desktop app"), "paired page explains desktop-only creation");
      await click('.wb-dialog button[aria-label="Close"]');
      await c(() => {
        const real = window.fetch;
        const result = (data, status=200) => new Response(JSON.stringify(data), {status});
        const key = document.querySelector(".generalGroup .person").dataset.id;
        window.launchCounts = {creates:0, reads:0, previews:[], other:0};
        window.previewMode = "empty";
        window.restoreFetch = () => { window.fetch = real; };
        window.fetch = async (path, init) => {
          if (path === "/api/registry") return result({accounts:[],harnesses:[],snapshot:null});
          if (path === "/api/v1/workbench/native-sessions") {
            const b = JSON.parse(init.body);
            if (b.action === "preview") {
              window.launchCounts.previews.push(b.project);
              const disabled = {id:"other",name:"Other",disabled:"Provider requires an existing connection"};
              const enabled = {id:"sample",name:"Sample",note:"Synthetic desktop provider", models:window.previewMode === "recovered"};
              if (window.previewMode === "delayed") return new Promise((resolve) => {
                window.answerDelayed = () => resolve(result({project:b.project, token:"stale", options:[{...enabled, models:true}]}));
              });
              if (window.previewMode === "browser") return result({error:"Open the desktop app to start a native session."},403);
              const options = window.previewMode === "empty" ? [] : window.previewMode === "restricted" ? [disabled] :
                window.previewMode === "recovered" ? [{...enabled, id:"other", name:"Other"}] : [disabled,enabled];
              return result({project:b.project, token:"sample", options});
            }
            if (b.action !== "create") {
              window.launchCounts.other++;
              return result({error:"Unexpected native action"},409);
            }
            window.launchCounts.creates++;
            if (b.id !== "sample" || b.name !== "Synthetic handoff" || b.token !== "sample") return result({error:"Wrong confirmation"},409);
            return result({key});
          }
          if (typeof path === "string" && path.includes("?nativeRoot=")) {
            window.launchCounts.reads++;
            if (window.launchCounts.reads===1) return result({},404);
            return real(path.split("?")[0],init);
          }
          return real(path,init);
        };
      });
      await click('.rail button[aria-label="New session"]');
      await wait(() => !!document.querySelector(".wb-dialog .ui-empty") && !document.querySelector(".wb-dialog [name=provider]"),
        "an empty provider list offers recovery, without an empty picker");
      const anotherProject = (mode) => {
        const p = document.querySelector(".wb-dialog [name=project]");
        const other = [...p.options].find(o => o.value && o.value !== p.value);
        window.previewMode = mode;
        p.value = other.value;
        p.dispatchEvent(new Event("change",{bubbles:true}));
      };
      await c(anotherProject, "restricted");
      await wait(() => window.launchCounts.previews.length === 2 && !!document.querySelector(".wb-dialog .ui-empty"), "the owner chose another project");
      await byText("Check capabilities", ".wb-dialog .ui-empty button");
      await wait(() => !document.querySelector(":modal") && document.querySelector("#settings-tab-capabilities")?.ariaSelected === "true",
        "Settings opens directly on Capabilities, with no native modal in the way");
      await click('[aria-label="Close settings"]');
      await wait(() => document.activeElement.matches(".wb-dialog:modal [name=project]") &&
        document.activeElement.value === window.launchCounts.previews[1] && window.launchCounts.previews[2] === window.launchCounts.previews[1] &&
        document.querySelector(".wb-dialog .ui-empty")?.innerText.includes("Provider requires an existing connection"),
        "the same project is focused, checked again, and shows its provider's reason");
      await c(() => void (window.previewMode = "recovered"));
      await byText("Refresh options", ".wb-dialog .ui-empty button");
      await wait(() => window.launchCounts.previews.length === 4 && document.querySelector(".wb-dialog [name=provider]")?.value === "" &&
        document.querySelector(".wb-dialog [type=submit]").disabled && !window.launchCounts.creates && !window.launchCounts.other,
        "recovering lists providers without asking for models, reviewing settings or starting a session");
      await c(anotherProject, "delayed");
      await wait(() => !!window.answerDelayed, "a preview is pending for the other project");
      await c(anotherProject, "browser");
      await wait(() => document.querySelector(".wb-dialog [role=alert]")?.innerText.includes("Open the desktop app"),
        "the project shows the engine's explanation for browser restrictions");
      await c(() => window.answerDelayed());
      await pause(160);
      await wait(() => document.querySelector(".wb-dialog [role=alert]")?.innerText.includes("Open the desktop app") &&
        !document.querySelector(".wb-dialog [name=provider]") && !window.launchCounts.creates && !window.launchCounts.other,
        "a late preview cannot replace another project's explanation or ask the provider for models");
      await click('.wb-dialog button[aria-label="Close"]');
      await c(() => void (window.previewMode = "normal"));
      await click('.rail button[aria-label="New session"]');
      await wait(() => document.querySelector(".wb-dialog form")?.innerText.includes("Synthetic desktop provider") &&
        document.querySelector(".wb-dialog [type=submit]").disabled, "new session uses the available provider and requires a name");
      await click('.wb-dialog button[aria-label="Close"]');
      await wait(() => !document.querySelector(".wb-dialog[open]") && window.launchCounts.creates === 0 &&
        window.launchCounts.reads === 0, "cancelling a native preview starts no session");
      await click('.rail button[aria-label="New session"]');
      await wait(() => !!document.querySelector(".wb-dialog form input"), "reopening the form requests a new preview");
      await c(() => {
        const title = document.querySelector(".wb-dialog form input");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(title,"Synthetic handoff");
        title.dispatchEvent(new Event("input",{bubbles:true}));
      });
      await wait(() => document.querySelector(".wb-dialog [type=submit]")?.disabled === false, "new session requires explicit creation");
      await capture("native-session");
      await c(() => {
        const form = document.querySelector(".wb-dialog form");
        form.requestSubmit();
        form.requestSubmit();
      });
      await wait(() => !document.querySelector(".wb-dialog[open]") && document.querySelector(".transcript")?.innerText.includes("Synthetic handoff") &&
        window.launchCounts.creates===1 && window.launchCounts.reads===2, "one launch and two lookups open the exact conversation");
      await c(() => window.restoreFetch());
      await click(".crumb button");
      await wait(() => !!document.querySelector(".inspection")?.innerText.includes("Project roles"), "project roles and settings");
      await click(".listing");
      await wait(() => {
        const roles = document.querySelector(".stream-inspector .wb-project-roles")?.innerText;
        return roles?.includes("Project roles") && roles.includes("project tasks only") && !roles.includes("Give role");
      }, "project roles are read-only in the workstream overview");
      await byText("Responsibilities", ".stream-inspector .stream-links button");
      await wait(() => {
        const text = document.querySelector(".stream-responsibilities")?.innerText;
        return text?.includes("Claim holders") && text.includes("Synthetic author") && text.includes("In review") &&
          !text.includes("Project roles") && !text.includes("Give role");
      }, "actual task and review work is separate from project roles");
      await capture("responsibilities");
      await click(".stream-back");
      await wait(() => document.activeElement.matches(".stream-inspector .stream-links button") &&
        document.activeElement.innerText.includes("Responsibilities"), "Overview restores focus to Responsibilities");
      await click("#ds-glossary .selectTask");
      await byText("Offer details", ".inspection summary");
      await wait(() => {
        const text = document.querySelector(".inspection")?.innerText;
        return text?.includes("Pending reservation") && text.includes("Reserved from") && text.includes("From Owner") &&
          text.includes("Accepting offer") && text.includes("ds-glossary") && text.includes("Synthetic handoff") && !text.includes("Held for first contact");
      }, "pending reservation has the recipient, timing and bound request");
      await capture("reservation");
      await click("#ds-style .verdict");
      await wait(() => {
        const text = document.querySelector(".inspection")?.innerText;
        return text?.includes("Taken") && text.includes("Lapses") && !/Blocking|Note|Recorded trust|Counting under|Advisory under/.test(text);
      }, "an active review has no findings or verdict class");
      await click("#ds-links .selectTask");
      await wait(() => !!document.querySelector(".inspection")?.innerText.includes("Historical verdicts"), "earlier proposal verdicts");
      await wait(
        () => !!document.querySelector("#ds-links .verdict")?.innerText.includes("Changes requested") &&
          !!document.querySelector(".inspection")?.innerText.includes("Advisory now"),
        "counting verdict stays visible beside advisory approval",
      );
      await wait(() => {
        const text = document.querySelector(".inspection")?.innerText;
        return text?.includes("Two criteria are met") && text.includes("Blocking") && text.includes("Note") && text.includes("The links I sampled resolve.");
      }, "summary, blocking and non-blocking findings");
      await capture("desktop");
      await byText("Task decisions", ".inspection button");
      await wait(() => {
        const buttons = [...document.querySelectorAll("dialog[open] button")];
        return buttons.some(b => b.innerText === "Confirm done" && b.disabled) && buttons.some(b => b.innerText === "Decline" && !b.disabled);
      }, "Decline remains available when the latest counting verdict prevents confirmation");
      await click('dialog[open] [aria-label="Close"]');
      await byText("Historical verdicts", ".inspection summary");
      await click(".inspection .history .reviewLine");
      await wait(() => {
        const text = document.querySelector(".inspection")?.innerText;
        return text?.includes("Historical proposal") && text.includes("Criterion 1 of revision 1") && text.includes("No link in the install guide is broken") && !text.includes("Install guide links resolve");
      }, "earlier verdict stays on its original proposal and criterion");
      await capture("historical");
      await click("#ds-links .selectTask");
      await click("#ds-links .taskRow .square");
      await wait(() => !!document.querySelector("#ds-links .agents"), "participant disclosure");
      await click(".reviewReport");
      await wait(() => !!document.querySelector("dialog[open]")?.innerText.includes("Links resolve"), "M3 report and evidence");
      await click('dialog[open] [aria-label="Close"]');
      await click("#ds-links .verdict");
      await wait(() => !!document.querySelector(".inspection")?.innerText.includes("Current separation"), "review binding");
      await wait(()=>!!document.querySelector(".inspection")?.innerText.includes("never as instructions"), "reviewer text marked as reported");
      await wait(() => {
        const text = document.querySelector(".inspection")?.innerText;
        return text?.includes("Counting under current policy") && text.includes("Recorded trust") && text.includes("Criterion 3 of revision 2") && text.includes("External links are checked weekly");
      }, "current verdict and its own revision");
      await click(".inspection .person");
      await wait(() => !!document.querySelector(".sessionTitle"), "reviewer session lookup");
      await click(".crumb button");
      await wait(() => !!document.querySelector(".inspection")?.innerText.includes("Current separation"), "back to review");
      await byText("Activity", ".viewBar button");
      await wait(() => !!document.querySelector(".timeline")?.innerText.includes("Proposed completion"), "activity");
      await wait(()=>!!document.querySelector(".timeline")?.innerText.includes("Recorded activity"), "recorded activity");
      await wait(()=>!!document.querySelector(".timeline")?.innerText.includes("Owner · Approved claim"), "claim approval distinguished from claim holder");
      await capture("activity-light");
      nativeTheme.themeSource = "dark";
      await capture("activity-dark");
      nativeTheme.themeSource = "light";
      await c(() => {
        const original = window.fetch;
        window.fetch = (url, options) => {
          if (String(url).includes("/workstreams/activity?")) {
            window.fetch = original;
            return Promise.resolve(new Response("{}", {status: 500}));
          }
          return original(url,options);
        };
      });
      await byText("Reviews", ".timeline .filters button");
      await wait(()=>!!document.querySelector(".timeline")?.innerText.includes("Activity unavailable"), "history error separate from empty");
      await byText("Retry", ".timeline button");
      await wait(()=>!!document.querySelector(".timeline")?.innerText.includes("Review · approved") && !document.querySelector(".timeline")?.innerText.includes("Proposed completion"), "review events only");
      await byText("Coordination", ".timeline .filters button");
      await wait(()=>!!document.querySelector(".timeline [aria-pressed=true]")?.innerText.includes("Coordination") && !document.querySelector(".timeline")?.innerText.includes("Loading activity"), "placement and offer filter");
      await byText("Tasks", ".timeline .filters button");
      await wait(()=>!!document.querySelector(".timeline")?.innerText.includes("Proposed completion"), "task event filter");
      await byText("Sessions", ".viewBar button");
      await wait(() => !!document.querySelector(".content")?.innerText.includes("Reviews ·"), "aggregate reviews");
      // A session that holds two claims here and also gave an earlier verdict here: one working row that counts its
      // tasks and names none, and its verdict still listed in the reviews' history.
      await wait(() => {
        const rows = [...document.querySelectorAll(".content .sessionLine")].filter((e) => e.querySelector('.sessionOpen[aria-label^="Synthetic author ·"]'));
        return (
          rows.length === 1 &&
          rows[0].innerText.includes("Claim holder") &&
          rows[0].innerText.includes("2 current tasks") &&
          !rows[0].querySelector(".sessionTask") &&
          !document.querySelector(".content").innerText.includes("No current task")
        );
      }, "a session holding two claims is a claim holder with 2 current tasks, listed once");
      await byText("Review history", ".content summary");
      await byText("Add a troubleshooting page", ".content .historyTask summary");
      await wait(() => {
        const rows = [...document.querySelectorAll(".content .sessionLine")].filter((e) => e.querySelector('.sessionOpen[aria-label^="Synthetic author ·"]'));
        return rows.length === 2 && rows.filter((e) => e.querySelector(".sessionTask")?.innerText.includes("Approved")).length === 1;
      }, "its earlier verdict stays listed with the reviews");
      await byText("Plan", ".viewBar button");
      await click("#ds-troubleshooting .selectTask");
      await byText("Task decisions", ".inspection button");
      await wait(() => !!document.querySelector("dialog[open]")?.innerText.includes("Confirm done"), "owner board control");
      await click('dialog[open] [aria-label="Close"]');
      await click("#ds-faq .selectTask");
      await c(() => {
        document.querySelector("input[name=stream]").value = "Editorial";
        document.querySelector("input[name=milestone]").value = "Writing";
        document.querySelector(".detailScroll form").requestSubmit();
      });
      await wait(
        () =>
          document.querySelector(".titleLine h1")?.textContent === "Editorial" && !!document.querySelector(".milestoneName")?.textContent.includes("Writing"),
        "owner display grouping",
      );
      await byText("storefront", ".projectNav>.line button[title]");
      await click(".listing");
      await click("#sf-shipping .selectTask");
      await byText("Offer details", ".inspection summary");
      await wait(() => {
        const text = document.querySelector(".inspection")?.innerText;
        return text?.includes("Held for first contact") && text.includes("reserves nothing") && text.includes("First-contact deadline") &&
          text.includes("Designation") && text.includes("sf-shipping") && !text.includes("Reserved from");
      }, "held first contact has a designation and no reservation");
      await capture("held");
      await click("#sf-search .selectTask");
      await byText("Earlier offers", ".inspection summary");
      await wait(() => {
        const text = document.querySelector(".inspection")?.innerText;
        return text?.includes("Recipient ineligible") && text.includes("Offer · ended") && !text.includes("Held for first contact") && !text.includes("Pending reservation");
      }, "failed eligibility is an ended offer, never an open decision");
      await click("#sf-returns-doc .selectTask");
      await byText("Completion evidence", ".inspection summary");
      await wait(() => {
        const text = document.querySelector(".inspection")?.innerText;
        return text?.includes("Owner record") && text.includes("example/sf-returns-doc#1") && text.includes("Updated owner criterion");
      }, "owner evidence and original proposal shown separately");
      await byText("Open report", ".inspection button");
      await wait(() => {
        const text = document.querySelector("dialog[open]")?.innerText;
        return text?.includes("The page covers refunds and exchanges") && !text.includes("Updated owner criterion");
      }, "confirmed report uses original criteria after a Done edit");
      await click('dialog[open] [aria-label="Close"]');
      await click("#sf-rounding .selectTask");
      await wait(
        () => document.querySelector(".inspection .objective")?.textContent === "Totals are truncated to the cent. Round half-up at the last step only.",
        "a distinct objective stays visible verbatim under the task title",
      );
      await byText("Task decisions", ".inspection button");
      await wait(() => [...document.querySelectorAll("dialog[open] button")].some(b => b.innerText === "Confirm done" && !b.disabled), "owner policy permits confirmation");
      await click('dialog[open] [aria-label="Close"]');
      await click("#sf-translate .selectTask");
      await wait(() => !!document.querySelector(".inspection")?.innerText.includes("Round checkout"), "structured blocker");
      nativeTheme.themeSource = "dark";
      await capture("dark");
      web.debugger.attach("1.3");
      await web.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
      await c(() => document.querySelector("#sf-rounding .selectTask").focus());
      win.setContentSize(720, 480);
      await pause(650);
      await arrow("Space");
      await wait(() => !!document.querySelector(".ui-dialog--side:modal .inspection"), "narrow inspector drawer");
      await wait(
        () => !!document.querySelector(".inspection")?.innerText.includes("Round checkout totals") && !document.querySelector(".rail"),
        "drawer detail",
      );
      await capture("narrow");
      await arrow("Escape");
      await wait(() => document.activeElement.matches("#sf-rounding .selectTask"), "Escape returns to the selected task");
      const inside = () => {
        const el = document.activeElement;
        if (!el.closest(".ui-dialog--side:modal") || el.matches("dialog")) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && [r.left+3, r.right-3].every(x =>
          [r.top+3, r.bottom-3].every(y => el.contains(document.elementFromPoint(x,y))));
      };
      for (const part of ["inspector", "navigation"]) {
        await c((name) => document.querySelector('[aria-label="Open ' + name + '"]').focus(), part);
        await arrow("Space");
        if (!await c(inside)) throw Error("no visible initial focus in " + part);
        for (const modifiers of [["shift"], ["shift"], ["shift"], [], [], [], [], []]) {
          await arrow("Tab", modifiers);
          if (!await c(inside)) throw Error("covered or escaped focus in " + part);
        }
        await arrow("Escape");
        if (!await c((name) => document.activeElement.getAttribute("aria-label") === "Open " + name, part)) throw Error("lost " + part + " opener");
        console.log("PASS", part, "keeps forward and reverse Tab inside and returns focus");
      }
      await arrow("Space");
      await wait(() => document.activeElement.matches(".rail .search input"), "narrow navigation starts on search");
      await c(() => document.querySelector('.rail [aria-label="New session"]').focus());
      await arrow("Space");
      await wait(() => !!document.querySelector(".wb-dialog:modal"), "a second dialog opened from navigation");
      await arrow("Escape");
      await wait(() => document.activeElement.matches('.ui-dialog--side:modal [aria-label="New session"]'), "only the inner dialog closed");
      await c(() => {
        const real = window.fetch;
        window.restoreFetch = () => { window.fetch = real; };
        window.fetch = async (path, init) => {
          if (path === "/api/registry") return Response.json({accounts:[],harnesses:[],snapshot:null});
          if (path === "/api/v1/workbench/native-sessions") {
            const body = JSON.parse(init.body);
            if (body.action !== "preview") throw Error("Unexpected native action");
            return Response.json({project:body.project, token:"synthetic", options:[]});
          }
          return real(path,init);
        };
      });
      await arrow("Space");
      await wait(() => !!document.querySelector(".wb-dialog:modal .ui-empty"), "the nested form offers recovery");
      await byText("Check capabilities", ".wb-dialog .ui-empty button");
      await wait(() => !document.querySelector(":modal") && document.querySelector("#settings-tab-capabilities")?.ariaSelected === "true",
        "Settings temporarily covers both layers");
      await click('[aria-label="Close settings"]');
      await wait(() => document.activeElement.matches('.wb-dialog:modal [name=project]'), "focus resumes on the project");
      await arrow("Escape");
      await wait(() => document.activeElement.matches('.ui-dialog--side:modal [aria-label="New session"]'), "after Settings, Escape returns to the original launcher");
      await c(() => window.restoreFetch());
      for (const type of ["mouseDown", "mouseUp"]) web.sendInputEvent({ type, x: 675, y: 200, button: "left", clickCount: 1 });
      await wait(() => document.activeElement.matches('[aria-label="Open navigation"]'), "the backdrop returns to the opener");
      await arrow("Space");
      await c(() => {
        const input = document.querySelector(".search input");
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"Synthetic child");
        input.dispatchEvent(new Event("input",{bubbles:true}));
      });
      for (const width of [759, 760, 759, 1020]) {
        win.setContentSize(width, 480);
        await pause(330);
        if (!await c((wide) => document.activeElement.matches(".rail .search input") &&
          document.activeElement.value === "Synthetic child" &&
          (wide ? !document.querySelector(":modal") : !!document.activeElement.closest(":modal")), width >= 760))
          throw Error("focus, draft or navigation mode lost at " + width);
      }
      await c(() => document.querySelector('[aria-label="Collapse inspector"]').focus());
      for (const width of [1019, 1020]) {
        win.setContentSize(width, 480);
        await pause(330);
        if (!await c((wide) => document.activeElement.matches('.inspection [aria-label="Collapse inspector"]') &&
          (wide ? !document.querySelector(":modal") : !!document.activeElement.closest(":modal")), width >= 1020))
          throw Error("focus or inspector mode lost at " + width);
      }
      console.log("PASS", "docking preserves focus and search text on both sides of the breakpoints");
      web.debugger.detach();
      console.log("Renderer errors", errors);
      if (errors) throw Error("Renderer logged errors");
    } catch (e) {
      console.log(await c(() => document.body.innerText.slice(0, 480)));
      await capture("error");
      throw e;
    }
  })
  .then(
    () => app.exit(0),
    (e) => {
      console.error(e.message.replace(/pair=[^ ]+/g, "pair=..."));
      app.exit(1);
    },
  );
