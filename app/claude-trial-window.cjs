// No live key travels over the HTTP workbench. This bridge is installed
// only in the supervised desktop, on its original top-level frame.
const { app, BrowserWindow, session, ipcMain, dialog } = require("electron");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
app.setPath("userData", process.env.CLAUDE_TRIAL_PROFILE);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-background-networking");
app.on("window-all-closed", () => app.quit());
process.once("disconnect", () => app.exit(1));
const pending = new Map();
let sequence = 0;
function request(input) {
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    process.send({ id, input });
  });
}
async function open({ base, bearer, uiCheck }) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || !/^[0-9a-f]{64}$/.test(bearer)) throw Error();
  const page = base + "/?view=workspace";
  const local = session.fromPartition("claude-trial", { cache: false });
  local.setPermissionRequestHandler((_wc, _perm, answer) => answer(false));
  local.setPermissionCheckHandler(() => false);
  local.on("will-download", (event) => event.preventDefault());
  local.webRequest.onBeforeRequest(({ url, method }, answer) => answer({ cancel: method !== "GET" || !url.startsWith(base + "/") }));
  local.webRequest.onBeforeSendHeaders(({ url, requestHeaders }, answer) => {
    if (!url.startsWith(base + "/")) return answer({ cancel: true });
    requestHeaders.Authorization = "Bearer " + bearer;
    answer({ requestHeaders });
  });
  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 880,
    autoHideMenuBar: true,
    webPreferences: {
      session: local,
      preload: join(__dirname, "claude-trial-preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
      backgroundThrottling: false,
      offscreen: !!uiCheck,
      spellcheck: false,
    },
  });
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  for (const event of ["will-navigate", "will-redirect", "will-attach-webview"]) wc.on(event, (e) => e.preventDefault());
  wc.once("render-process-gone", () => app.exit(1));
  let deciding = false;
  ipcMain.handle("claude-trial", async (event, input) => {
    const current = () => !wc.isDestroyed() && event.sender === wc && event.senderFrame === wc.mainFrame && wc.mainFrame.url === page;
    if (!current()) throw Error("Unavailable.");
    if (input?.action === "send") {
      if (deciding || uiCheck || !win.isFocused()) throw Error("Unavailable.");
      deciding = true;
      try {
        const state = await request();
        if (!current() || !win.isFocused() || state.revision !== input.revision || !state.trial?.checked || state.blocked) throw Error("Unavailable.");
        const target = state.trial.workspace ? "Workspace " + state.trial.workspace + ". " : "";
        if (!!state.trial.challenge !== Object.hasOwn(input, "question")) throw Error("Unavailable.");
        const question = state.trial.challenge ? input.question : state.trial.analysis;
        if (
          state.trial.challenge &&
          (!state.trial.analysis ||
            typeof question !== "string" ||
            !question.trim() ||
            question.length > 800 ||
            !question.isWellFormed() ||
            /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(question.replaceAll("\n", "")) ||
            question.split("\n").length > 10 ||
            /sk-ant-/i.test(question))
        )
          throw Error("Unavailable.");
        if (state.trial.analysisUnavailable || state.trial.used || input.sample !== (question ? "analysis" : "hello")) throw Error("Unavailable.");
        const result = await dialog.showMessageBox(win, {
          type: "question",
          title: "Claude Agent",
          message: "Send one paid request to Anthropic?",
          detail: state.trial.challenge
            ? target +
              "Set a $1.00 monitored budget with a $0.99 stop. Keep $0.08 on hold and reserve $0.06 for this one Sonnet 4.6 request to api.anthropic.com. Maximum 2,048 output tokens. Anthropic determines the final charge. Only the following text is sent.\n\n" +
              question
            : question
              ? target +
                "Keep the previous $0.04 reserved. Raise the monitored stop from $0.04 to $0.08 ($0.10 monthly budget at 80%) and reserve $0.04 for one Sonnet 4.6 request to api.anthropic.com. Maximum 512 output tokens. Anthropic determines the final charge. Only this question is sent.\n\n" +
                question
              : target +
                "Sonnet 4.6 at api.anthropic.com will receive only “Say hello in one sentence.” Maximum 128 output tokens. Agent Connector reserves $0.04 with a $0.03 estimated request ceiling. The provider determines the actual charge.",
          buttons: ["Cancel", state.trial.challenge ? "Send paid prompt" : question ? "Send paid analysis" : "Send paid greeting"],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (!current() || result.response !== 1) return request();
        return await request(input);
      } finally {
        deciding = false;
      }
    }
    return request(input);
  });
  process.on("message", ({ id, value }) => {
    const job = pending.get(id);
    if (!job) return;
    pending.delete(id);
    if (value) job.resolve(value);
    else job.reject(Error("Unavailable."));
  });
  await win.loadURL(page);
  const run = (code) => wc.executeJavaScript(code);
  const click = async (selector) => {
    for (let t = 0; t < 200; t++) {
      if (await run(`(()=>{const el=document.querySelector('${selector}'); if(!el || el.disabled)return false;el.click();return true})()`)) return;
      await delay(100);
    }
    throw Error();
  };
  await click('[aria-label="Settings"]');
  await click("#settings-tab-agents");
  await click('[data-agent="claude-agent"]');
  if (uiCheck) {
    await require("../experiments/api-route-offline/trial-ui.cjs")({ win, run, delay });
    app.quit();
  } else win.show();
}
process.once("message", (data) =>
  open(data).catch(() => {
    console.error("Could not open Claude Agent settings.");
    app.exit(1);
  }),
);
app.whenReady().then(() => process.send("ready"));
