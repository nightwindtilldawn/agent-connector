// Run on the same synthetic engine as the other Settings checks. Use --preferences-baseline with an older --web build.
const assert = require("node:assert/strict");
module.exports = async ({ run, wait, shot, sleep, w, label }) => {
  const key = async (keyCode) => {
    for (const type of ["keyDown", "keyUp"]) w.webContents.sendInputEvent({ type, keyCode });
    await sleep(80);
  };
  const at = (selector) => "document.querySelector(" + JSON.stringify(selector) + ")";
  const click = async (selector) => {
    await wait(at(selector));
    await run(at(selector) + ".focus();" + at(selector) + ".click();void 0");
  };
  const active = (id) => wait(at("#settings-tab-" + id) + ".ariaSelected==='true'", id);
  const browse = async (term = "") => {
    await click(".settings-browse");
    await wait("document.activeElement.matches('.settings-directory input')", "directory field focus");
    if (term) {
      await w.webContents.insertText(term);
      await wait("document.activeElement.value===" + JSON.stringify(term));
    }
  };
  const navigate = async (term) => {
    await browse(term);
    await wait("document.querySelectorAll('.settings-directory .ui-nav-row').length===1", "one result for " + term);
    await key("Return");
  };
  const snap = async (name) => {
    await sleep(150);
    const overflow = await run(
      `[...document.querySelectorAll(".settings,.settings-panel,.settings-main,.settings-nav,.ui-dialog-body,.ui-row,.ui-row-control,.ui-peers,.ui-nav-row,.ui-nav-text,.settings-head")].filter(el=>el.clientWidth&&el.scrollWidth>el.clientWidth+1).map(el=>[el.className,el.scrollWidth,el.clientWidth])`,
    );
    if (modern) assert.deepEqual(overflow, [], name);
    await shot(name);
  };
  w.webContents.debugger.attach("1.3");
  await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  const modern = !process.env.UI_PREVIEW_BASELINE;
  for (const [width, height, zoom, theme] of [
    [1280, 860, 1, "light"],
    [640, 820, 1, "dark"],
    [1280, 900, 1.5, "dark"],
    [720, 880, 2, "light"],
    [640, 920, 2, "dark"],
  ]) {
    const prefix = [label, theme, width, zoom * 100].join("-");
    w.setContentSize(width, height);
    await run('localStorage.setItem("theme",' + JSON.stringify(theme) + ");location.reload();void 0");
    await sleep(400);
    await wait(at("[aria-label=Settings]"));
    w.webContents.setZoomFactor(zoom);
    await click("[aria-label=Settings]");
    await active("general");
    assert.equal(await run("!!document.querySelector('.settings-browse')"), modern, "Browse all must be present unless capturing an explicit baseline");
    console.log(prefix, await run("[innerWidth,innerHeight]"), modern);
    await snap(prefix + "-general");
    if (modern) {
      await browse();
      await snap(prefix + "-directory");
      await w.webContents.insertText("doesnotexist");
      await wait("document.body.innerText.includes('No matching settings')");
      await key("Escape");
      await wait("!document.querySelector('dialog[open]') && document.activeElement.matches('.settings-browse')", "directory returns focus");
      await active("general");
      await run("document.querySelector('[aria-labelledby=set-appearance] [aria-checked=true]').focus()");
      await key("Right");
      await wait("localStorage.theme!==" + JSON.stringify(theme), "theme change");
      await key("Left");
      await wait("localStorage.theme===" + JSON.stringify(theme), "theme restored");
      if (width / zoom > 640) {
        await run("document.querySelector('#settings-tab-general').focus()");
        await key("Down");
      } else await navigate("width");
    } else await click("#settings-tab-conversations");
    await active("conversations");
    await snap(prefix + "-conversations");
    if (modern) await navigate("Display mode");
    else await click("#settings-tab-notifications");
    await active("notifications");
    await snap(prefix + "-notifications");
    if (!modern) continue;
    await click(".settings-origin [aria-label='Back to Conversations']");
    await active("conversations");
    await navigate("security");
    await active("browsers");
    await snap(prefix + "-browsers");
    await click("#settings-panel button");
    await wait(at("#settings-panel .ui-confirm"));
    await key("Escape");
    await wait("!document.querySelector('#settings-panel .ui-confirm')");
    await active("browsers");
    await key("Escape");
    await wait("!document.querySelector('.modal.settings') && document.activeElement.matches('[aria-label=Settings]')", "return focus to caller");
    await click("[aria-label=Settings]");
    await active("browsers");
    await navigate("theme");
    await active("general");
    await click(".settings-panel .ui-nav-row");
    await active("conversations");
    await click(".settings-origin [aria-label='Back to Appearance']");
    await active("general");
  }
  if (!modern) return;
  await navigate("pairs");
  await click("#ms-open-limits");
  await wait(at("#settings-panel input"));
  await run(
    `(()=>{const i=document.querySelector('#settings-panel input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(i,i.value==='7'?'8':'7');i.dispatchEvent(new Event('input',{bubbles:true}))})()`,
  );
  await wait(at(".ms-footer button"), "dirty messaging form");
  await navigate("theme");
  await wait("document.body.innerText.includes('Save or discard your changes first.')", "blocked navigation");
  await active("messaging");
  await click(".ms-footer button");
  await navigate("theme");
  await active("general");
  console.log("Guarded route, Back, focus, keyboard, theme and sign-out cancellation passed.");
};
