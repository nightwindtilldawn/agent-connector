// The preview window for capture.mjs: opens Settings on every page in light and dark, wide and narrow, and saves
// what it shows. With UI_PREVIEW_CHECKS it also checks the Agents page's keyboard path and that nothing overflows.
const { app, BrowserWindow } = require("electron");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

const OUT = process.env.UI_PREVIEW_OUT;
const LABEL = process.env.UI_PREVIEW_LABEL;
const PAGES = ["general", "conversations", "notifications", "agents", "billing", "messaging", "knowledge"];
const SIZES = { wide: [1100, 860], narrow: [600, 860] };

app.setPath("userData", process.env.UI_PREVIEW_PROFILE);
app.disableHardwareAcceleration();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app
  .whenReady()
  .then(async () => {
    const w = new BrowserWindow({ show: false, width: 1100, height: 860, webPreferences: { offscreen: true, backgroundThrottling: false } });
    w.webContents.setFrameRate(30);
    const run = (code) =>
      w.webContents.executeJavaScript(code).catch((e) => {
        throw Error(`${e.message}\n  in: ${code.slice(0, 160)}`);
      });
    const wait = async (code, what = code) => {
      for (let i = 0; i < 100; i++) {
        if (await run(`Boolean(${code})`)) return;
        await sleep(80);
      }
      const panel = await run("document.querySelector('#settings-panel')?.innerText.slice(0, 400) ?? ''");
      throw Error(`Timed out: ${what}. The panel shows: ${panel}`);
    };
    // Paths under the user's profile or the preview's temporary folder never reach a picture.
    const mask = () =>
      run(`(() => {
        const swap = (s) => s.split(${JSON.stringify(process.env.UI_PREVIEW_TEMP)}).join("%TEMP%\\\\ac-ui-preview").split(${JSON.stringify(process.env.UI_PREVIEW_HOME)}).join("%USERPROFILE%");
        const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
        for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.nodeValue.includes(":\\\\")) n.nodeValue = swap(n.nodeValue);
        for (const el of document.querySelectorAll("input, select option, [title]")) {
          if (el.value?.includes?.(":\\\\")) el.value = swap(el.value);
          if (el.title?.includes(":\\\\")) el.title = swap(el.title);
        }
      })()`);
    const shot = async (name) => {
      await mask();
      await sleep(250);
      const image = await w.webContents.capturePage();
      writeFileSync(join(OUT, `${name}.png`), image.toPNG());
    };

    await w.loadURL(process.env.UI_PREVIEW_URL);
    await wait("document.querySelector('[aria-label=Settings]')", "the workbench");
    const failures = [];

    for (const theme of process.env.UI_PREVIEW_SHOTS ? ["light", "dark"] : []) {
      for (const [size, [width, height]] of Object.entries(SIZES)) {
        w.setSize(width, height);
        await run(`localStorage.setItem("theme", ${JSON.stringify(theme)}); location.reload(); void 0`);
        await sleep(400);
        await wait("document.querySelector('[aria-label=Settings]')", "the workbench after reload");
        await run("document.querySelector('[aria-label=Settings]').click()");
        await wait("document.querySelector('.modal.settings')", "Settings");
        for (const page of PAGES) {
          await run(`document.querySelector('#settings-tab-${page}').click()`);
          await sleep(page === "agents" ? 1500 : 700);
          await shot(`${LABEL}-${theme}-${size}-${page}`);
          if (page === "agents") {
            // The whole page, every disclosure open, as one picture.
            await run(`(() => {
              for (const d of document.querySelectorAll('#settings-panel details')) d.open = true;
              const s = document.createElement('style'); s.id = 'preview-full';
              s.textContent = '.modal-backdrop{position:static!important;padding:16px!important}.modal.settings{height:auto!important;max-height:none!important}.settings-panel{overflow:visible!important}';
              document.head.append(s);
            })()`);
            await sleep(300);
            const full = await run("Math.ceil(document.querySelector('.modal.settings').getBoundingClientRect().height) + 40");
            w.setSize(width, Math.max(height, full));
            await sleep(500);
            await shot(`${LABEL}-${theme}-${size}-agents-full`);
            w.setSize(width, height);
            await run("document.querySelector('#preview-full')?.remove(); for (const d of document.querySelectorAll('#settings-panel details')) d.open = false; void 0");
            await sleep(300);
          }
          if (page === "knowledge") {
            // The project is enrolled by capture.mjs: show Shared Memory with Project Trusted's editor open.
            await wait("document.querySelector('.memory-policy input[value=project]')", "the policy editor");
            await run("document.querySelector('.memory-policy input[value=project]').click()");
            await sleep(400);
            await run(`(() => {
              const s = document.createElement('style'); s.id = 'preview-full';
              s.textContent = '.modal-backdrop{position:static!important;padding:16px!important}.modal.settings{height:auto!important;max-height:none!important}.settings-panel{overflow:visible!important}';
              document.head.append(s);
            })()`);
            await sleep(300);
            const full = await run("Math.ceil(document.querySelector('.modal.settings').getBoundingClientRect().height) + 40");
            w.setSize(width, Math.max(height, full));
            await sleep(500);
            await shot(`${LABEL}-${theme}-${size}-knowledge-memory`);
            w.setSize(width, height);
            await run("document.querySelector('#preview-full')?.remove(); void 0");
            await sleep(300);
          }
          // Nothing on a page may be wider than its panel (narrow-window acceptance).
          const overflow = await run(`(() => {
            const panel = document.querySelector('#settings-panel');
            const edge = panel.getBoundingClientRect().right + 1;
            return [...panel.querySelectorAll('*')].filter((el) => el.getClientRects().length && el.getBoundingClientRect().right > edge && getComputedStyle(el).position !== 'fixed')
              .slice(0, 3).map((el) => el.tagName.toLowerCase() + '.' + [...el.classList].join('.'));
          })()`);
          if (overflow.length) failures.push(`${theme} ${size} ${page}: wider than the panel: ${overflow.join(", ")}`);
        }
      }
    }

    if (process.env.UI_PREVIEW_CHECKS) {
      // The Agents page's refresh: in the header, right before Close, named, with a tooltip, busy while it runs.
      w.setSize(1100, 860);
      await run(`localStorage.setItem("theme", "light"); void 0`);
      if (!(await run("!!document.querySelector('.modal.settings')"))) {
        await run("document.querySelector('[aria-label=Settings]').click()");
        await wait("document.querySelector('.modal.settings')", "Settings");
      }
      await run(`document.querySelector('#settings-tab-agents').click(); void 0`);
      await wait("document.querySelector('.settings-head [aria-label=\"Refresh agent status\"]')", "the refresh button");
      const order = await run(
        "[...document.querySelector('.settings-head').querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))",
      );
      if (order.at(-1) !== "Close settings" || order.at(-2) !== "Refresh agent status") failures.push(`header buttons: ${order.join(", ")}`);
      if (await run("[...document.querySelectorAll('#settings-panel button')].some((b) => /check again/i.test(b.textContent))"))
        failures.push("the old Check again button is still on the page");
      // A draft in the workspace field survives a refresh.
      await wait("document.querySelector('#settings-panel input[name=workspace]')", "the workspace field");
      await run(`(() => {
        const field = document.querySelector('#settings-panel input[name=workspace]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, 'D:\\\\work\\\\draft');
        field.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await run(`document.querySelector('.settings-head [aria-label="Refresh agent status"]').click(); void 0`);
      await wait("document.querySelector('.settings-head [aria-label=\"Refresh agent status\"]').getAttribute('aria-busy') !== 'true'", "the refresh to finish");
      await sleep(600);
      const draft = await run("document.querySelector('#settings-panel input[name=workspace]').value");
      if (draft !== "D:\\work\\draft") failures.push(`the workspace draft was lost on refresh: ${draft}`);
      // Keyboard: Tab from the selected section reaches the refresh button, which shows its tooltip.
      const key = (keyCode) => {
        w.webContents.sendInputEvent({ type: "keyDown", keyCode });
        w.webContents.sendInputEvent({ type: "keyUp", keyCode });
      };
      // An off-screen window never has the system's focus: emulate it, so keyboard focus is focus-visible as in the app.
      w.webContents.debugger.attach("1.3");
      await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
      await run(`document.querySelector('#settings-tab-agents').focus(); void 0`);
      key("Tab");
      await sleep(1200);
      const focused = await run("document.activeElement?.getAttribute('aria-label')");
      if (focused !== "Refresh agent status") failures.push(`Tab from the section list reached: ${focused}`);
      const native = await run("'interestForElement' in HTMLButtonElement.prototype");
      const tip = await run("(() => { const t = document.querySelector('.settings-head .ui-tooltip'); return t && t.matches(':popover-open') ? t.textContent : null })()");
      if (tip !== "Refresh agent status") {
        const why = await run(`(() => {
          const b = document.activeElement;
          return JSON.stringify({ focusVisible: b?.matches(':focus-visible'), hasFocus: document.hasFocus(), target: b?.interestForElement?.id ?? null });
        })()`);
        failures.push(`tooltip on keyboard focus (${native ? "interestfor" : "script fallback"}): ${tip} ${why}`);
      }
      await shot(`${LABEL}-light-wide-agents-tooltip`);
      // Escape closes the tooltip first, and only the next Escape closes Settings.
      key("Escape");
      await sleep(400);
      const after = await run("({ tip: !!document.querySelector('.ui-tooltip:popover-open'), open: !!document.querySelector('.modal.settings') })");
      if (after.tip || !after.open) failures.push(`first Escape: tooltip open ${after.tip}, settings open ${after.open}`);
      key("Escape");
      await sleep(400);
      if (await run("!!document.querySelector('.modal.settings')")) failures.push("the second Escape did not close Settings");
      console.log(`Checks ran with the ${native ? "native interestfor" : "script fallback"} tooltip.`);
    }

    if (failures.length) {
      console.error(failures.join("\n"));
      app.exit(1);
    } else {
      console.log(`Saved ${LABEL} screenshots to ${OUT}`);
      app.exit(0);
    }
  })
  .catch((e) => {
    console.error(e);
    app.exit(1);
  });
