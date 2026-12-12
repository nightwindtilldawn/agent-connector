// The planning board in the real page, for acceptance-check.mjs. One hidden Electron window with its own profile:
// as the desktop app (the main process adds the app's bearer to requests for the engine, as app/main.mjs does), or
// as a browser (no bearer: the page signs in with the one-time link in UI_URL). It reports what the page showed.
const { app, BrowserWindow, session } = require("electron");
const fs = require("node:fs");
const { UI_URL, UI_BEARER, UI_PROFILE, UI_RESULT, UI_SHOTS, UI_STEPS } = process.env;
app.setPath("userData", UI_PROFILE);

const result = { first: null, steps: [], overflow: null, errors: [] };
const finish = (code, error) => {
  if (error) result.error = String(error);
  fs.writeFileSync(UI_RESULT, JSON.stringify(result, null, 2));
  app.exit(code);
};

app
  .whenReady()
  .then(async () => {
    const origin = new URL(UI_URL).origin;
    if (UI_BEARER)
      session.defaultSession.webRequest.onBeforeSendHeaders((details, done) => {
        if (details.url.startsWith(origin + "/")) details.requestHeaders.Authorization = "Bearer " + UI_BEARER;
        done({ requestHeaders: details.requestHeaders });
      });
    const w = new BrowserWindow({ show: false, width: 1000, height: 760, webPreferences: { backgroundThrottling: false } });
    w.webContents.on("console-message", (e) => {
      if (e.level === "error") result.errors.push(String(e.message).slice(0, 300));
    });
    await w.loadURL(UI_URL);
    const run = (code) => w.webContents.executeJavaScript(code);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const until = async (what, code, ms = 20000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await run(`Boolean(${code})`)) return;
      throw Error("Timed out: " + what);
    };
    // Everything the operations section shows: each open card's text and buttons, the closed ones, and the board's notice.
    const shown = () =>
      run(`(() => {
        const section = document.querySelector(".board-operations");
        if (!section) return null;
        for (const d of section.querySelectorAll(".board-card details")) d.open = true;
        return {
          cards: Array.from(section.querySelectorAll(".board-card"), (c) => ({ text: c.innerText, buttons: Array.from(c.querySelectorAll("button"), (b) => b.textContent.trim()) })),
          earlier: Array.from(section.querySelectorAll(".board-reported li"), (l) => l.textContent),
          notice: document.querySelector(".board-notice")?.textContent ?? null,
        };
      })()`);
    const shot = async (name) => {
      if (!UI_SHOTS) return;
      // A hidden window paints late: the first capture can be the frame before, so the second is kept.
      await w.webContents.capturePage();
      await sleep(250);
      fs.writeFileSync(`${UI_SHOTS}-${name}.png`, (await w.webContents.capturePage()).toPNG());
    };
    await until("the planning board button", `document.querySelector('button[aria-label="Planning board"]')`);
    await run(`document.querySelector('button[aria-label="Planning board"]').click()`);
    await until("the operations section", `document.querySelector(".board-operations .board-card")`);
    result.first = await shown();
    await shot("first");
    for (const step of JSON.parse(UI_STEPS ?? "[]")) {
      const before = JSON.stringify(await shown());
      const entry = { step };
      if (step.click) {
        const clicked = await run(
          `(() => { const b = Array.from(document.querySelectorAll(".board-operations .board-card button")).find((e) => e.textContent.trim() === ${JSON.stringify(step.click)}); if (b) b.click(); return Boolean(b); })()`,
        );
        if (!clicked) throw Error("No button: " + step.click);
      }
      // A decision the page doesn't offer, sent by the signed-in page itself, the way its own code sends one.
      if (step.send)
        entry.answer = await run(
          `fetch("/api/v1/operations/decisions", { method: "POST", headers: { "content-type": "application/json", "x-workbench-bind": localStorage.getItem("agent-connector.workbench-bind") ?? "" }, body: ${JSON.stringify(JSON.stringify(step.send))} }).then(async (r) => ({ status: r.status, body: await r.json() }))`,
        );
      // What the step should lead to: no open card, or a card with that button. Otherwise, any change, for 8 seconds.
      if (step.then === "no card") await until("no open card", `!document.querySelector(".board-operations .board-card")`);
      else if (step.then) await until("the button " + step.then, `Array.from(document.querySelectorAll(".board-operations .board-card button")).some((b) => b.textContent.trim() === ${JSON.stringify(step.then)})`);
      else for (let i = 0; i < 80 && JSON.stringify(await shown()) === before; i++) await sleep(100);
      entry.after = await shown();
      result.steps.push(entry);
      await shot(String(result.steps.length));
    }
    result.overflow = await run("document.documentElement.scrollWidth > document.documentElement.clientWidth");
    finish(0);
  })
  .catch((error) => finish(1, error));
