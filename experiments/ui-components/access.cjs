// UI_PREVIEW_ACCESS=1 with capture.mjs --agents-only. Disposable engine, synthetic permissions.
const assert = require("node:assert/strict");
module.exports = async ({ w, run, wait, sleep, shot, label }) => {
  const before = label === "before",
    q = (sel) => "document.querySelector(" + JSON.stringify(sel) + ")";
  const key = async (keyCode) => {
    for (const type of ["keyDown", "keyUp"]) w.webContents.sendInputEvent({ type, keyCode });
    await sleep(120);
  };
  const click = async (sel) => {
    const e = q(sel);
    await wait(e);
    await run(e + ".focus();" + e + ".click();void 0");
    await sleep(100);
  };
  w.webContents.debugger.attach("1.3");
  await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  for (const [theme, width, zoom] of [
    ["light", 1280, 1],
    ["dark", 1280, 1],
    ["light", 590, 1],
    ["dark", 640, 2],
    ["light", 1100, 1.5],
    ["dark", 1100, 1.25],
  ]) {
    const id = theme + "-" + width + "-" + zoom + "x";
    w.setSize(width, 960);
    w.webContents.setZoomFactor(zoom);
    await run('localStorage.setItem("theme","' + theme + '");location.replace("/");void 0');
    await sleep(650);
    await wait(q("[aria-label=Settings]"));
    await run(
      'window.writes=[];window.original=window.fetch.bind(window);window.fetch=(url,opts)=>{if((opts?.method??"GET")!=="GET" && String(url).includes("/messaging/")){writes.push(url);throw Error("unexpected write")};return original(url,opts)};void 0',
    );
    await click("[aria-label=Settings]");
    await click("#settings-tab-messaging");
    const panel = q(".settings-panel"),
      back = ".manage-back",
      ready = () => wait(q("#ms-open-pairs"));
    await ready();
    const capture = async (name) => {
      await sleep(140);
      const spill = await run(
        "Array.from(document.querySelectorAll('.settings-panel,.management-content,.ui-group-body,.ui-row,.ui-nav-row,.access-overview,.ui-dialog[open],.ui-dialog-body')).filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+1).map(e=>[e.className,e.scrollWidth-e.clientWidth])",
      );
      console.log(id, name, spill);
      if (!before) assert.deepEqual(spill, [], name);
      await shot(label + "-" + name + "-" + id);
    };
    await run("document.activeElement.blur();void 0");
    await capture("overview");
    await run(panel + ".scrollTop=9999");
    await capture("more");
    const sign = ".ui-row:has(#set-browsers) button";
    await click(sign);
    await wait(q("dialog[open]"));
    assert.equal(await run("document.activeElement.textContent.trim()"), "Cancel");
    await capture("browser");
    await key("Escape");
    await wait("document.activeElement===" + q(sign));
    for (const route of ["projects", "pairs", "access", "tools", "limits", "data", "contact"]) {
      if (before && route === "contact") {
        await run(q("#ms-consent") + ".scrollIntoView({block:'start'});void 0");
        await capture(route);
        continue;
      }
      const selector = "#ms-open-" + route;
      await run(q(selector) + ".scrollIntoView({block:'center'});" + q(selector) + ".focus();void 0");
      const top = await run(panel + ".scrollTop");
      await key("Space");
      await wait(q(back) + "&&document.activeElement.id==='settings-title'", "heading " + route);
      await capture(route);
      await key("Escape");
      await ready();
      await wait("document.activeElement===" + q(selector), "return " + route);
      if (!before) await wait("Math.abs(" + panel + ".scrollTop-" + top + ")<=1", "restore " + route + " " + top);
    }
    assert.deepEqual(await run("writes"), []);
    if (!before && width === 1280 && theme === "light") {
      const provider = ".access-overview button[name=provider]";
      const policy = "[role=switch][aria-labelledby=ms-enabled]";
      await click(provider);
      await wait(q("[role=option]"));
      assert.ok(await run("document.querySelectorAll('[role=option]').length>=6"));
      await run("Array.from(document.querySelectorAll('[role=option]')).find(o=>o.innerText.trim()==='Codex').click();void 0");
      const link = '[data-return^="agents-codex-"]';
      await wait(q(link));
      assert.equal(await run(q(policy) + ".getAttribute('aria-checked')"), "false");
      await click(link);
      await wait(q("#settings-tab-agents") + "?.getAttribute('aria-current')==='page' || !!document.querySelector('.agent-profile')");
      await click(back);
      await ready();
      await wait("document.activeElement===" + q(link));
      assert.deepEqual(await run("writes"), []);
      // A delayed failure must not hide sign-out or turn a read into a write.
      await click("#settings-tab-general");
      await run(`window.fetch=async (url,init)=>{
        if (url==="/api/v1/messaging/policy") {
          if(init?.method==="POST") {
            writes.push(JSON.parse(init.body));
            return new Promise(resolve=>window.refuse=()=>resolve(Response.json({error:"Synthetic denial"},{status:403})));
          }
          if (!window.released) return new Promise(resolve=>window.release=()=>{
            window.released=true;
            resolve(Response.json({error:"Policy unavailable"},{status:503}));
          });
        }
        if((init?.method??"GET")!=="GET" && String(url).includes("/messaging/")) throw Error("unexpected mutation");
        if(url==="/api/v1/messaging/contact") {
          const data=await (await original(url,init)).json();
          return Response.json({...data,selections:[{root:"C:/synthetic/"+("LongName".repeat(18)),revision:"synthetic",kind:"git"}]});
        }
        return original(url,init);
      };void 0`);
      await click("#settings-tab-messaging");
      await wait("window.release&&" + q(sign));
      await capture("pending");
      await run("release()");
      const retry = '[aria-label="Retry access settings"]';
      await wait(q(retry));
      await capture("failed");
      assert.ok(await run(panel+".innerText.includes('Try again.')"));
      await click(".access-overview summary");
      assert.ok(await run(panel+".innerText.includes('503')"));
      assert.ok(await run("!!" + q(sign)));
      await click(retry);
      await ready();
      await click(policy);
      await wait("window.refuse&&" + q(policy) + ".disabled");
      await run(q(policy) + ".click();refuse()");
      await wait(panel + ".innerText.includes('Synthetic denial')");
      assert.deepEqual(await run("writes"), [{ enabled: true }]);
      assert.equal(await run(q(policy) + ".getAttribute('aria-checked')"), "false");
      await click("#ms-open-contact");
      await wait(q("#ms-consent"));
      await w.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value: "active" }] });
      await capture("forced");
      await key("Escape");
      await ready();
      await w.webContents.debugger.sendCommand("Emulation.setEmulatedMedia", { features: [] });
      console.log("Provider scope, delayed read, sign-out availability, retry, denied change, single dispatch and forced colors passed");
    }
  }
};
