// Synthetic engine only. No real session launches, trust updates or billing writes.
module.exports = async ({ run, wait, shot, sleep, w }) => {
  const failures = [];
  const key = (code) => {
    w.webContents.sendInputEvent({ type: "keyDown", keyCode: code });
    if (code === "Enter") w.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
    w.webContents.sendInputEvent({ type: "keyUp", keyCode: code });
  };
  const active = "document.querySelector('.agent-pane:not([hidden])')";
  const click = async (sel) => {
    await wait(sel);
    await run(sel + ".click();void 0");
    await sleep(85);
  };
  const page = async (agent) => {
    await click("document.querySelector('.agent-nav [data-agent=" + agent + "]')");
    await wait(active + ".querySelector('[data-profile=" + agent + "]')");
  };
  const button = (text) => "[..." + active + ".querySelectorAll('button')].find(b=>b.textContent.includes('" + text + "'))";
  w.webContents.debugger.attach("1.3");
  await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  for (const theme of ["dark", "light"]) {
    w.setSize(1300, 900);
    w.webContents.setZoomFactor(1);
    await run('localStorage.setItem("theme","' + theme + '");location.reload();void 0');
    await sleep(480);
    await click("document.querySelector('[aria-label=Settings]')");
    await click("document.querySelector('#settings-tab-agents')");
    await wait("document.querySelector('[aria-labelledby=grok-acp-startup]')");
    await page("grok");
    const auto = active + ".querySelector('[aria-labelledby=grok-acp-startup]')";
    if (await run(auto + ".getAttribute('aria-checked')==='true'")) await click(auto);
    await wait(button("Load account models"));
    await wait(active + ".querySelector('.agent-trend')");
    await shot(theme + "-overview");
    for (const [before, after] of [
      ["Last 7 days", "Today"],
      ["Today", "Last 30 days"],
      ["Last 30 days", "Last 7 days"],
    ]) {
      await click(button(before));
      await click("[...document.querySelectorAll('[role^=menuitem]')].find(b=>b.textContent.includes('" + after + "'))");
      await wait(active + ".querySelector('.agent-trend')");
      await wait(button(after));
    }
    await run("document.querySelector('.agent-nav [data-agent=grok]').focus()");
    key("Right");
    await wait("document.activeElement.dataset.agent==='deepseek'");
    key("Left");
    await wait("document.activeElement.dataset.agent==='grok'");

    await click(button("Load account models"));
    await wait(button("Refresh account models"));
    await click(button("Third-party"));
    const model = active + ".querySelector('[name=grok-model]')";
    await click(model);
    const search = "document.querySelector('.ui-picker-panel input')";
    await wait(search);
    await shot(theme + "-models");
    await run(
      "(()=>{const t=" +
        search +
        ";Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(t,'extended');t.dispatchEvent(new Event('input',{bubbles:true}))})()",
    );
    await wait("document.querySelectorAll('.ui-picker-panel [role=option]').length===1");
    key("Down");
    await wait("document.activeElement.matches('[role=option]')");
    key("Enter");
    await wait(model + ".value.includes('extended')");
    if (!(await run(button("Save changes") + ".disabled"))) throw Error("Unreviewed model selectable");
    await shot(theme + "-long");
    await page("claude");
    await page("grok");
    await wait(model + ".value.includes('extended')");
    await click("document.querySelector('#settings-tab-general')");
    await wait("document.querySelector('dialog[open]')?.innerText.includes('Discard')");
    await click("[...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent.includes('Keep editing'))");
    await wait(model + ".value.includes('extended')");
    await click(button("Cancel"));
    await wait(model + ".value==='grok-4.7'");
    await click(active + ".querySelector('[aria-label=\"About session types\"]')");
    await shot(theme + "-types");
    key("Escape");
    await wait("!document.querySelector('dialog[open]')");
    await click(button("API usage"));
    await wait("document.querySelector('dialog[open]').innerText.includes('42% used at last reading') && document.querySelector('dialog[open]').innerText.includes('Account refresh failed')","Cached quota is marked stale");
    await shot(theme + "-usage");
    await click("[...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent.includes('By session type'))");
    await shot(theme + "-sessions");
    key("Escape");
    await wait("!document.querySelector('dialog[open]')");
    await click(button("Save changes"));
    await shot(theme + "-review");
    key("Escape");
    await wait("!document.querySelector('dialog[open]')");
    for (const [width, height, zoom] of [
      [1300, 900, 1],
      [1100, 830, 1.25],
      [1100, 830, 1.5],
      [1100, 830, 2],
      [500, 790, 1],
      [680, 820, 2],
    ]) {
      w.setSize(width, height);
      w.webContents.setZoomFactor(zoom);
      await sleep(160);
      for (const agent of ["claude", "codex", "grok", "deepseek", "antigravity", "muse"]) {
        await page(agent);
        const label = [theme, width, zoom, agent].join("-");
        const bad = await run(
          "[...document.querySelectorAll('.settings-panel,.agent-pane:not([hidden]),.agent-pane:not([hidden]) :is(.agent-scroll,.agent-footer,.agent-body,.agent-profile,.agent-sources,.agent-fields,.agent-usage)')].filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>[e.className,e.clientWidth,e.scrollWidth])",
        );
        if (!(await run("document.querySelector('.modal.settings').getBoundingClientRect().bottom<=innerHeight+1")))
          failures.push(label + " bottom outside viewport");
        if (bad.length) failures.push([label, bad]);
        if (zoom === 1 || agent === "grok") await shot(label);
      }
    }
    w.setSize(1300,900);
    w.webContents.setZoomFactor(1);
    await page("claude");
    const hook=active+".querySelector('[aria-labelledby=agent-claude-approvals]')";
    const before=await run(hook+".getAttribute('aria-checked')");
    await click(hook);
    await wait(hook+".getAttribute('aria-checked')!=='"+before+"'");
    await page("grok");
    const go=button("Go to session");
    await run("for(const d of "+active+".querySelectorAll('details'))d.open=true; void 0");
    await click(go);
    const dialogButton=text=>"[...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent.includes('"+text+"'))";
    await click(dialogButton("Keep editing"));
    await page("claude");
    await wait(hook+".getAttribute('aria-checked')!=='"+before+"'");
    await page("grok");
    await click(go);
    await click(dialogButton("Discard changes"));
    await wait("!document.querySelector('.modal.settings')","Guarded session navigation");
  }
  if (failures.length) throw Error(JSON.stringify(failures));
  console.log("Passed six integrations, two themes, six sizes, 100–200% zoom, keyboard search and dialogs.");
};
