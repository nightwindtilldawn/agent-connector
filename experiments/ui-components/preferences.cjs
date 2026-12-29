// Run on the same synthetic engine as the other Settings checks. Use --preferences-baseline with the #328 --web build.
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
  const active = (id) => wait(baseline ? at("#settings-tab-" + id) + ".ariaSelected==='true'" : at(".settings[data-section=" + id + "]"), id);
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
    assert.deepEqual(overflow, [], name);
    await shot(name);
  };
  w.webContents.debugger.attach("1.3");
  await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  const baseline = !!process.env.UI_PREVIEW_BASELINE;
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
    assert.equal(await run("!!document.querySelector('.settings-browse')"), true, "Browse all must remain available");
    console.log(prefix, await run("[innerWidth,innerHeight]"), baseline);
    await snap(prefix + "-general");
    if (!baseline) {
      await wait(at("#main-notifications"), "notifications share Settings");
      await navigate("raw");
      await wait("document.activeElement.closest('[aria-labelledby=set-activity]')", "raw reveals conversation display");
      await navigate("width");
      await wait("document.activeElement.closest('[aria-labelledby=set-width]')","same-page search reveals width");
      await navigate("theme");
      await wait("document.activeElement.closest('[aria-labelledby=set-appearance]')","search returns to theme");
    }
    {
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
    }
    if (baseline) {
      await click("#settings-tab-conversations");
      await active("conversations");
      await snap(prefix + "-conversations");
    } else {
      await wait(at("#set-width"));
      await wait(at("#set-activity"));
      assert.equal(await run("document.querySelectorAll('.management-rail [aria-current=page]').length"),1);
      assert.ok(await run("document.querySelector('.settings').getBoundingClientRect().top>=(navigator.windowControlsOverlay?.getTitlebarAreaRect().height??0)"));
      await navigate("Notifications");
    }
    if (baseline) await navigate("Display mode");
    await active("notifications");
    await snap(prefix + "-notifications");
    await click(baseline ? ".settings-origin button" : ".manage-back");
    await active(baseline ? "conversations":"general");
    await navigate("security");
    const access=baseline?"browsers":"messaging";
    await active(access);
    if(!baseline) await wait(at("#ms-open-pairs"));
    await snap(prefix + "-browsers");
    if (!baseline) await run(`(() => {
      window.signOuts=[];
      const original = window.fetch;
      window.fetch = (url,init) => {
        if (url!=="/api/v1/messaging/sign-out-browsers") return original(url,init);
        window.signOuts.push([init.method, JSON.parse(init.body)]);
        return Promise.resolve(window.signOuts.length===1? Response.json({error:"Synthetic refusal"},{status:409}):Response.json({}));
      };
    })()`);
    await click(baseline ? "#settings-panel button" : ".ui-row:has(#set-browsers) button");
    const confirm = baseline ? "#settings-panel .ui-confirm" : "#settings-panel dialog[open]";
    await wait(at(confirm));
    if(!baseline) {
      await wait("document.activeElement.innerText==='Cancel'");
      await snap(prefix+"-sign-out");
    }
    await key("Escape");
    await wait("!"+at(confirm));
    if(!baseline) {
      await wait("document.activeElement.innerText==='Sign out browsers'","Cancel restores the sign-out trigger");
      assert.equal(await run("window.signOuts.length"),0);
      if(width===1280 && zoom===1) {
        for(const result of ["Synthetic refusal","Browsers signed out."]) {
          await click(baseline ? "#settings-panel button" : ".ui-row:has(#set-browsers) button");
          await click("#settings-panel dialog footer button:last-child");
          await wait("document.body.innerText.includes("+JSON.stringify(result)+")",result);
        }
        assert.deepEqual(await run("window.signOuts"),Array(2).fill(["POST",{confirmed:true}]));
      }
    }
    await active(access);
    if(!baseline) await click("#settings-tab-messaging");
    await key("Escape");
    await wait("!document.querySelector('.modal.settings') && document.activeElement.matches('[aria-label=Settings]')", "return focus to caller");
    await click("[aria-label=Settings]");
    await active(access);
    await navigate("theme");
    await active("general");
  }
  await navigate(baseline?"pairs":"security");
  await click("#ms-open-limits");
  await wait(at("#settings-panel input"));
  await run(
    `(()=>{const i=document.querySelector('#settings-panel input');Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(i,i.value==='7'?'8':'7');i.dispatchEvent(new Event('input',{bubbles:true}))})()`,
  );
  await wait(at(".ms-footer button"), "dirty messaging form");
  if(!baseline) {
    await navigate("  Sign   out  ");
    await wait("document.body.innerText.includes('Save or discard your changes first.')", "same-page destination guarded");
    assert.equal(await run("!!document.querySelector('#set-browsers')"),false);
  }
  await navigate("theme");
  await wait("document.body.innerText.includes('Save or discard your changes first.')", "blocked navigation");
  await active("messaging");
  await click(".ms-footer button");
  if (!baseline) {
    await navigate("devices");
    await wait("document.activeElement.innerText==='Sign out browsers'","return to browser access after discarding");
    await click("[data-return^=agents-]");
    await active("agents");
    await click(baseline ? ".settings-origin button" : ".manage-back");
    await active("messaging");
  }
  await navigate("theme");
  await active("general");
  console.log("Guarded route, Back, focus, keyboard, theme and sign-out cancellation passed.");
};
