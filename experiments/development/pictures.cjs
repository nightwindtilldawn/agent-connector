// The hidden window of pictures.ts. For each message it opens the asked part of the page, in both themes and at three
// widths, saves a picture of each, and answers with what doesn't fit or has no name.
const { app, BrowserWindow, session } = require("electron");
const { writeFileSync } = require("node:fs");
const { join } = require("node:path");

const OUT = process.env.PICTURES_OUT;
const WIDTHS = [1440, 900, 390];
app.setPath("userData", process.env.PICTURES_PROFILE);
app.disableHardwareAcceleration();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(() => {
  let bearer = "";
  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    details.requestHeaders.Authorization = `Bearer ${bearer}`;
    callback({ requestHeaders: details.requestHeaders });
  });
  const w = new BrowserWindow({ show: false, width: 1440, height: 900, useContentSize: true, webPreferences: { offscreen: true, backgroundThrottling: false } });
  w.webContents.setFrameRate(30);
  const run = (code) =>
    w.webContents.executeJavaScript(code).catch((e) => {
      throw Error(`${e.message}\n  in: ${code.slice(0, 200)}`);
    });
  const wait = async (code, what) => {
    for (let i = 0; i < 100; i++) {
      if (await run(`Boolean(${code})`)) return;
      await sleep(80);
    }
    throw Error(`Timed out: ${what}. The page shows: ${await run("document.body.innerText.slice(0, 1500)")}`);
  };
  const button = (text, inside = "") => `[...document.querySelectorAll(${JSON.stringify(`${inside} button`)})].find((b) => b.textContent.trim().startsWith(${JSON.stringify(text)}) && !b.disabled)`;
  const click = async (code, what) => {
    await wait(code, what);
    await run(`${code}.click(); void 0`);
  };
  // No folder of this computer reaches a picture.
  const mask = () =>
    run(`(() => {
      const swap = (s) => s.split(${JSON.stringify(process.env.PICTURES_TEMP)}).join("C:\\\\Example").split(${JSON.stringify(process.env.PICTURES_HOME)}).join("%USERPROFILE%");
      const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.nodeValue.includes(":\\\\")) n.nodeValue = swap(n.nodeValue);
      for (const el of document.querySelectorAll("input[readonly]")) if (el.value.includes(":\\\\")) el.value = swap(el.value);
    })()`);

  process.on("message", async (shot) => {
    const problems = [];
    try {
      bearer = shot.bearer;
      for (const theme of ["light", "dark"])
        for (const width of WIDTHS) {
          const height = width === 390 ? 844 : 900;
          w.setContentSize(width, height);
          await w.loadURL(shot.origin);
          await wait("document.querySelector('[aria-label=Settings]')", "the workbench");
          await run(`localStorage.setItem("theme", ${JSON.stringify(theme)}); location.reload(); void 0`);
          await sleep(300);
          await wait("document.querySelector('[aria-label=Settings]')", "the workbench again");
          await require("./pictures-ways.cjs")[shot.where]({ run, wait, click, button, sleep, shot, w });
          if (shot.tab) {
            await click(button("Open development", ".dev-overview"), "the way to Development");
            await click(`[...document.querySelectorAll("dialog[open] [role=radio], [role=dialog] [role=radio]")].find((b) => b.textContent === ${JSON.stringify(shot.tab)})`, shot.tab);
          }
          if (shot.press) await click(button(shot.press, "dialog"), shot.press);
          await wait(`document.body.innerText.includes(${JSON.stringify(shot.says)})`, shot.says);
          if (shot.open) await run(`document.querySelectorAll("dialog details").forEach((d) => { if (d.textContent.startsWith(${JSON.stringify(shot.open)})) d.open = true; })`);
          await sleep(500);
          await mask();
          const name = `${shot.name}-${theme}-${width}`;
          const found = await run(`(() => {
            const limit = document.documentElement.clientWidth + 1, all = [...document.querySelectorAll(".dev-panel *, .dev-overview *, .operation *, dialog[open] *")];
            const wide = all.filter((el) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.right > limit && !el.closest("pre, .ui-visually-hidden"); }).map((el) => "wide: " + (el.className || el.tagName));
            const unnamed = all.filter((el) => el.matches("button, input, select, textarea") && !(el.textContent.trim() || el.ariaLabel || el.labels?.length || el.getAttribute("aria-labelledby"))).map((el) => "no name: " + el.outerHTML.slice(0, 80));
            return [...new Set([...wide, ...unnamed])].slice(0, 6);
          })()`);
          problems.push(...found.map((f) => `${name}: ${f}`));
          writeFileSync(join(OUT, `${name}.png`), (await w.webContents.capturePage()).toPNG());
        }
      process.send({ problems });
    } catch (error) {
      writeFileSync(join(OUT, "stopped.png"), (await w.webContents.capturePage()).toPNG());
      process.send({ problems, error: String(error?.stack ?? error) });
    }
  });
  process.on("disconnect", () => app.exit(0));
});
