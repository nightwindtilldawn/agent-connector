// The window of the combined rehearsal (test/team/combined.ts): a hidden one, with a profile of its own in the
// rehearsal's folder. It decides nothing. It does what the rehearsal asks, one request at a time: open an address, run
// a line in the page, take a picture, and keep a request of the page's on its way until it is let go. It writes down
// every request the page makes that changes something.
const { app, BrowserWindow, session } = require("electron");
const { writeFileSync } = require("node:fs");

app.setPath("userData", process.env.REHEARSAL_PROFILE);
app.disableHardwareAcceleration();

/** What the page asked the engine to change, in order. */
const sent = [];
/** Requests that stay on their way: those whose path has `part`, and how each goes on. */
let holding = null;
const held = [];
/** What the page asks to read and gets no answer to: requests whose path ends so. */
let cut = null;
const errors = [];

app.whenReady().then(() => {
  session.defaultSession.webRequest.onBeforeRequest((details, go) => {
    const { pathname } = new URL(details.url);
    if (cut && details.method === "GET" && pathname.endsWith(cut)) return void go({ cancel: true });
    if (details.method !== "GET") {
      const body = Buffer.concat((details.uploadData ?? []).map((d) => d.bytes ?? Buffer.alloc(0))).toString("utf8");
      sent.push({ method: details.method, path: decodeURIComponent(pathname), body });
      if (holding && pathname.includes(holding)) return void held.push(() => go({}));
    }
    go({});
  });
  const w = new BrowserWindow({
    show: false,
    width: 1440,
    height: 1000,
    useContentSize: true,
    webPreferences: { offscreen: true, backgroundThrottling: false },
  });
  w.webContents.on("console-message", (event) => {
    // The browser writes down a read that was cut. That one is the rehearsal's.
    if (event.level === "error" && !event.message.includes("ERR_BLOCKED_BY_CLIENT")) errors.push(event.message);
  });
  const does = {
    load: ({ url }) => w.loadURL(url).then(() => null),
    run: ({ code }) => w.webContents.executeJavaScript(code),
    size: ({ width, height }) => w.setContentSize(width, height),
    shot: async ({ file }) => writeFileSync(file, (await w.webContents.capturePage()).toPNG()),
    sent: () => sent,
    errors: () => errors,
    hold: ({ part }) => {
      holding = part;
    },
    held: () => held.length,
    cut: ({ part }) => {
      cut = part;
    },
    release: () => {
      holding = null;
      for (const go of held.splice(0)) go();
    },
  };
  process.on("message", async ({ id, act, ...what }) => {
    try {
      process.send({ id, answer: (await does[act](what)) ?? null });
    } catch (error) {
      process.send({ id, error: String(error?.message ?? error) });
    }
  });
  // The rehearsal is gone: so is its window.
  process.on("disconnect", () => app.exit(0));
  process.send({ ready: true });
});
