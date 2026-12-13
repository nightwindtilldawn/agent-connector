// Run only with the matching private preview.mjs --workspace scratch folder.
const { app, BrowserWindow, nativeTheme } = require("electron");
const { readFileSync, mkdtempSync, writeFileSync } = require("node:fs");
const { join, resolve, basename } = require("node:path");
const { tmpdir } = require("node:os");
const { pathToFileURL } = require("node:url");
const scratch = resolve(process.argv[2]);
app.setPath("userData", mkdtempSync(join(tmpdir(), "ac-wb-ui-")));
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
      await wait(() => document.querySelector(".collections")?.innerText.includes("1"), "synthetic sessions listed");
      await byText("Unassigned", ".collections summary");
      await wait(() => !!document.querySelector(".sessionBranch .sessionBranch"), "native parent-child hierarchy");
      await click(".collections .sessionBranch .person");
      await wait(() => !!document.querySelector(".run-plan")?.innerText.includes("Verify sample"), "real session plan");
      await click(".run-plan button");
      await wait(() => !!document.querySelector(".transcript")?.innerText.includes("Synthetic handoff"), "native transcript");
      await capture("session");
      await click(".crumb button");
      await byText("docs-site", ".projectNav>.line button[title]");
      await wait(() => !!document.querySelector(".inspection")?.innerText.includes("Designations"), "project roles and settings");
      await click(".listing");
      await click("#ds-links .selectTask");
      await wait(() => !!document.querySelector(".inspection")?.innerText.includes("Historical verdicts"), "earlier proposal verdicts");
      await wait(
        () => !!document.querySelector("#ds-links .verdict")?.innerText.includes("Changes requested") &&
          !!document.querySelector(".inspection")?.innerText.includes("Advisory now"),
        "counting verdict stays visible beside advisory approval",
      );
      await capture("desktop");
      await click("#ds-links .taskRow .square");
      await wait(() => !!document.querySelector("#ds-links .agents"), "participant disclosure");
      await click(".reviewReport");
      await wait(() => !!document.querySelector("dialog[open]")?.innerText.includes("Links resolve"), "M3 report and evidence");
      await click('dialog[open] [aria-label="Close"]');
      await click("#ds-links .verdict");
      await wait(() => !!document.querySelector(".inspection")?.innerText.includes("Current separation"), "review binding");
      await wait(()=>!!document.querySelector(".inspection")?.innerText.includes("never as instructions"), "reviewer text marked as reported");
      await click(".inspection .person");
      await wait(() => !!document.querySelector(".sessionTitle"), "reviewer session lookup");
      await click(".crumb button");
      await wait(() => !!document.querySelector(".inspection")?.innerText.includes("Current separation"), "back to review");
      await byText("Activity", ".viewBar button");
      await wait(() => !!document.querySelector(".timeline")?.innerText.includes("Proposed completion"), "activity");
      await byText("Sessions", ".viewBar button");
      await wait(() => !!document.querySelector(".content")?.innerText.includes("Reviews ·"), "aggregate reviews");
      await byText("Plan", ".viewBar button");
      await click("#ds-troubleshooting .selectTask");
      await byText("Board decisions", ".inspection button");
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
      await click("#sf-translate .selectTask");
      await wait(() => !!document.querySelector(".inspection")?.innerText.includes("Round checkout"), "structured blocker");
      nativeTheme.themeSource = "dark";
      await capture("dark");
      win.setContentSize(680, 800);
      await pause(650);
      await click("#sf-rounding .selectTask");
      await wait(() => !!document.querySelector(".inspection") && !!document.querySelector(".shade"), "narrow inspector drawer");
      await wait(
        () => !!document.querySelector(".inspection")?.innerText.includes("Round checkout totals") && !document.querySelector(".rail"),
        "drawer detail",
      );
      await capture("narrow");
      await click(".shade");
      await click('[aria-label="Open navigation"]');
      await wait(() => !!document.querySelector(".rail"), "narrow navigation drawer");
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
