// Only the paired disposable engine is reachable from this window. The owner opens
// with a blank conversation. Fixed prompts are sent automatically only by --check.
const { app, BrowserWindow, session } = require("electron");
const { writeFileSync } = require("node:fs");
const { resolve } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");

console.log("Preparing the offline Workbench.");
app.setPath("userData", process.env.CLAUDE_PREVIEW_PROFILE);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("disable-background-networking");
app.on("window-all-closed", () => app.quit());
process.on("disconnect", () => {
  console.error("Engine disconnected.");
  app.exit(1);
});
process.once("message", (options) =>
  open(options).catch((error) => {
    console.error(error.message);
    app.exit(1);
  }),
);
app.whenReady().then(() => process.send("ready"));

async function open({ base, bearer, check, conversations }) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base) || !/^[0-9a-f]{64}$/.test(bearer))
    throw Error("Expected the disposable loopback engine.");
  await app.whenReady();
  const local = session.defaultSession;
  const ours = (url) => url.startsWith(base + "/");
  local.setPermissionRequestHandler((_contents, _permission, answer) => answer(false));
  local.setPermissionCheckHandler(() => false);
  local.on("will-download", (event) => event.preventDefault());
  local.webRequest.onBeforeRequest(({ url, method }, answer) => {
    const allowed = ours(url) && (method === "GET" || (method === "POST" && url === base + "/api/v1/workbench/claude-agent"));
    answer({ cancel: !allowed });
  });
  local.webRequest.onBeforeSendHeaders(({ url, requestHeaders }, answer) => {
    if (!ours(url)) return answer({ cancel: true });
    requestHeaders.Authorization = "Bearer " + bearer;
    answer({ requestHeaders });
  });
  const win = new BrowserWindow({
    show: false,
    width: 1100,
    height: 860,
    autoHideMenuBar: true,
    webPreferences: {
      ...(check && conversations && process.platform === "win32" ? {preload:resolve("app/workbench-preload.cjs")} : {}),
      offscreen: check,
      backgroundThrottling: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      devTools: false,
    },
  });
  const content = win.webContents;
  const providerLinks=[];
  if(check && conversations && process.platform === "win32") {
    // Exercise the real workbench preload with a recorder only. The separate
    // setup-desktop check owns its disposable vault.
    content.ipc.handle("api-setup:open",(_event,provider)=>{providerLinks.push(provider);return true;});
    content.ipc.handle("shortcut:get",()=>null);
  }
  content.setWindowOpenHandler(() => ({ action: "deny" }));
  content.on("will-navigate", (event) => event.preventDefault());
  content.on("will-redirect", (event) => event.preventDefault());
  content.on("render-process-gone", (_e, details) => {
    console.error("Renderer exited", details.reason, details.exitCode);
    app.exit(1);
  });
  await win.loadURL(base + (conversations ? "/?view=claude-agent" : "/?view=workspace"));
  if (check) console.log("Opened the isolated Workbench.");
  const run = (expression) => content.executeJavaScript(expression);
  const until = async (expression, description) => {
    const deadline = Date.now() + 90000;
    while (!(await run("Boolean(" + expression + ")"))) {
      if (Date.now() > deadline) throw Error("Timed out waiting for " + description);
      await wait(100);
    }
  };
  const button = (label) => "[...document.querySelectorAll('button')].find(b=>b.textContent===" + JSON.stringify(label) + ")";
  const click = async (selector, label) => {
    await until(selector + " && !" + selector + ".disabled", label);
    await run(selector + ".focus();" + selector + ".click()");
  };
  if (conversations) {
    if (!check) return win.show();
    await require("./conversation-ui.cjs")({win,run,until,click,button,wait,providerLinks});
    app.quit();
    return;
  }
  const navigation = "document.querySelector('[aria-label=\"Open navigation\"]')";
  const newSession = "document.querySelector('[aria-label=\"New session\"]')";
  await until(navigation + " || " + newSession, "Workspace navigation");
  if (!(await run("Boolean(" + newSession + ")"))) await click(navigation, "Open navigation");
  await click(newSession, "New session");
  await click(button("Open Claude Agent · Offline"), "the offline Claude Agent");
  if (check) console.log("Opened the Claude Agent conversation.");
  if (!check) {
    win.show();
    return;
  }
  const dialog = "document.querySelector('dialog[open] .ui-dialog-box')";
  const see = (label) => until(dialog + "?.innerText.includes(" + JSON.stringify(label) + ")", label);
  const shot = async (name) => {
    await wait(300);
    const image = await content.capturePage();
    if (image.isEmpty()) throw Error("Empty screenshot.");
    const path = resolve("dist/claude-offline/" + name + ".png");
    writeFileSync(path, image.toPNG());
    console.log(path);
  };
  const send = async (sample) => {
    const field = dialog + ".querySelector('select')";
    await until(field + " && !" + field + ".disabled", "sample prompt");
    await run(field + ".value='" + sample + "';" + field + ".dispatchEvent(new Event('change',{bubbles:true}));void 0");
    await until(field + ".value==='" + sample + "'", sample);
    await click(button("Send sample"), "Send sample");
  };
  await send("hello");
  await see("Hello from the offline Claude Agent.");
  await see("Completed");
  await send("tool");
  await see("Allow this tool once?");
  await shot("approval");
  await click(button("Allow once"), "Allow once");
  await see("Preview approved.");
  await see("Completed");
  await click(dialog + ".querySelector('[aria-label=Close]')", "Close");
  await click(button("Open Claude Agent · Offline"), "reopen conversation");
  await see("Preview approved.");
  await send("followup");
  await see("I resumed our offline conversation.");
  await see("Completed");
  await until(
    "[..." +
      dialog +
      ".querySelectorAll('.ui-status')].some(row=>row.innerText.includes('Sample report') && row.innerText.includes('$0.08'))",
    "aggregate report",
  );
  await run(dialog + ".querySelector('summary').click()");
  await shot("resumed");
  app.quit();
}
