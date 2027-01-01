// Synthetic engine only. No real session launches, trust updates or billing writes.
module.exports = async ({ run, wait, shot, sleep, w, holdHooks, releaseHooks, failRead }) => {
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
    if(await run("!!document.querySelector('.agent-select .ui-picker')?.offsetWidth")){
      await click("document.querySelector('.agent-select .ui-picker')");
      await click("document.querySelector('.agent-select [role=option][value="+agent+"]')");
    } else await click("document.querySelector('.agent-nav [data-agent=" + agent + "]')");
    await wait(active + ".querySelector('[data-profile=" + agent + "]')");
  };
  const button = (text) => "[...(document.querySelector('.usage-page')??" + active + ").querySelectorAll('button')].find(b=>b.getClientRects().length&&b.textContent.includes('" + text + "'))";
  w.webContents.debugger.attach("1.3");
  await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  for (const theme of ["dark", "light"]) {
    w.setSize(1300, 900);
    w.webContents.setZoomFactor(1);
    holdHooks();
    await run('localStorage.setItem("theme","' + theme + '");location.reload();void 0');
    await sleep(480);
    await run(`window.setupChecks=[]; window.agentConnector={setupAgent:async r=>{
      if(r.agent!=="muse"||r.revision!=="preview-muse"||r.workspace!=="C:\\\\Example") throw Error("Wrong setup target");
      if(r.action==="models"&&window.signedOut)return {value:{ticket:"signed-out",models:[]}};
      if(r.action==="review")return {value:{cancelled:true}};
      window.setupChecks.push(r);
      return {value:{ticket:"synthetic",installation:"Private client",...(r.action==="models"?{models:["Muse example"],account:"example"}:{})}};
    }};void 0`);
    if(process.env.UI_SPENDING){
      releaseHooks();
      await require("./spending.cjs")({run,wait,click,shot,sleep,w,key,theme});
      continue;
    }
    const api = process.env.UI_PREVIEW_API === "1";
    if(api)await run("window.agentConnector.openApiSetup=async id=>{window.lastProvider=id;return true};void 0");
    await click("document.querySelector('[aria-label=Settings]')");
    await click("document.querySelector('#settings-tab-agents')");
    for (const name of ["claude", "codex"]) {
      await page(name);
      await wait(active + ".querySelector('.ui-switch-state[role=status]')?.innerText==='Reading…'", "Hook state is unknown during the initial read");
      if (await run(active + ".querySelector('[role=switch]')!==null")) throw Error("Unreported hook state was presented as a switch");
    }
    releaseHooks();
    await wait(active + ".querySelector('[aria-labelledby=agent-codex-approvals]')");
    if(api){
      for(const [width,height,zoom] of [[1300,900,1],[500,840,1],[680,1000,2]]){
        w.setSize(width,height);
        w.webContents.setZoomFactor(zoom);
        await sleep(250);
        for(const agent of ["claude","codex"]){
          await page(agent);
          const key=button("Key & budget");
          await wait(key);
          await run(key+".scrollIntoView({block:'center'});window.lastProvider=null");
          await sleep(250);
          await shot([theme,width,zoom,agent].join("-"));
          await click(key);
          await wait("window.lastProvider==="+JSON.stringify(agent==="claude"?"claude-agent":"openai-api"));
        }
      }
      await run("document.querySelector('[aria-label=Settings]')?.blur()");
      continue;
    }
    await page("muse");
    const fill=async (name,value)=>run(`(() => {
      const el=document.querySelector('input[name="'+${JSON.stringify(name)}+'"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(el,${JSON.stringify(value)});
      el.dispatchEvent(new Event("input",{bubbles:true}));
    })()`);
    await fill("muse-folder","C:\\Example");
    await click(button("Check installation"));
    await run("window.signedOut=true;void 0");
    await click(button("Load models"));
    await wait(active+".innerText.includes('No prompt sent')");
    if(!await run(active+".innerText.includes('Team')&&"+active+".innerText.includes('Where to find Muse API keys')"))throw Error("Missing subscription-free setup");
    await shot(theme+"-signed-out");
    await run("window.signedOut=false;void 0");
    await click(button("Load models"));
    await wait("!"+button("Test reply")+".disabled");
    await shot(theme+"-guided");
    await click(button("Test reply"));
    await wait(active+".innerText.includes('File edits and shell commands are disabled')");
    await click(button("Test read-only access"));
    await wait(button("Review and save"));
    if(!await run("window.setupChecks.map(r=>r.action).join(',')==='check,models,reply,tools'&&window.setupChecks.slice(2).every(r=>r.target.mode==='team')")) throw Error("Review or access applied before confirmation");
    await click(button("Review and save"));
    await wait(active+".innerText.includes('Cancelled.')");
    await wait(button("Review and save"));
    await click(button("Start over"));
    await page("antigravity");
    await wait(button("Close session"));
    const visible = await run(
      "[" + button("Go to session") + "," + button("Close session") + "].every(b=>b?.getClientRects().length&&!b.disabled&&!b.closest('details'))",
    );
    if (!visible || (await run(active + ".querySelector('.agent-details').open"))) throw Error("Active hosted controls hidden in details");
    await wait("document.querySelector('[aria-labelledby=grok-acp-startup]')");
    await page("grok");
    const auto = active + ".querySelector('[aria-labelledby=grok-acp-startup]')";
    if (await run(auto + ".getAttribute('aria-checked')==='true'")) await click(auto);
    await wait(button("Load account models"));
    await wait(active + ".querySelector('.agent-trend')");
    await shot(theme + "-overview");
    await click(active + ".querySelector('[name=grok-mode]')");
    await click(active + ".querySelector('[role=option][value=owner]')");
    await click(active + ".querySelector('[name=grok-setup]')");
    await wait(active + ".querySelectorAll('[role=option]').length===2");
    const setupNames = await run("[..." + active + ".querySelectorAll('[role=option]')].map(b=>b.innerText)");
    if (
      !setupNames.every((s) => s.includes("Reviewed until")) ||
      !setupNames.some((s) => s.includes("v2.0.9")) ||
      !setupNames.some((s) => s.includes("v2.1.0"))
    )
      throw Error("Setups lack review dates or versions");
    await shot(theme + "-setups");
    await click(active + ".querySelector('[role=option][value=second-install]')");
    await click(button("Save changes"));
    await wait("document.querySelector('dialog[open]')?.innerText.includes('2.0.9')");
    key("Escape");
    await wait("!document.querySelector('dialog[open]')");
    await click(button("Cancel"));
    await wait(button("Load account models"));
    for (const [before, after] of [
      ["Last 7 days", "Today"],
      ["Today", "Last 30 days"],
      ["Last 30 days", "Last 7 days"],
    ]) {
      await click(button(before));
      await click("[...document.querySelectorAll('[role^=menuitem]')].find(b=>b.textContent.includes('" + after + "'))");
      await wait(active + ".querySelector('.agent-trend')");
      await wait(button(after));
      if (after === "Last 30 days") {
        const tree = await w.webContents.debugger.sendCommand("Accessibility.getFullAXTree");
        const name = tree.nodes.find((n) => n.role?.value === "button" && n.name?.value?.startsWith("View usage"))?.name?.value;
        if (!name?.includes("Tokens") || !name.includes("Requests") || !name.includes("Extra cost") || /Recorded tokens|unknown/.test(name))
          throw Error("No compact usage summary: " + name);
      }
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
    const report="document.querySelector('.usage-page')";
    const card=active+"?.querySelector('[data-return^=usage-]')";
    const back="document.querySelector('.manage-back')";
    const chart=report+".querySelector('[role=slider]')";
    await run(card+".focus();void 0");
    await click(card);
    await wait(report+".innerText.includes('25% used') && !"+report+".innerText.includes('42% used') && "+report+".innerText.includes('350') && "+report+".innerText.includes('CLI transcript')", "Build totals and shared allowance are separate from CLI");
    await shot(theme + "-build-usage");
    // CLI is now a separate source, exercised independently in usage.cjs.
    await run("window.savedNow=Date.now; Date.now=()=>window.savedNow()+700000; void 0");
    await click(report+".querySelector('[aria-label=\"Refresh usage\"]')");
    await wait(report+".innerText.includes('No current shared reading') && !"+report+".innerText.includes('25% used') && !"+report+".innerText.includes('42% used')");
    await shot(theme+"-build-expired");
    await run("Date.now=window.savedNow;delete window.savedNow;void 0");
    await click(report+".querySelector('[aria-label=\"Refresh usage\"]')");
    await wait(report+".innerText.includes('25% used')");
    await wait("!!"+back+"&&!document.querySelector('dialog[open]')");
    await shot(theme + "-usage");
    await click(button("By session type"));
    await wait(report+".innerText.includes('Unclassified')");
    await shot(theme + "-sessions");
    key("Escape");
    await wait("!"+report+"&&!!"+card+"&&document.activeElement==="+card);
    await page("codex");
    const picker=report+".querySelector('[name=usage-model]')";
    await run(card+".focus()");
    key("Enter");
    await click(picker);
    await click(report+".querySelector('[role=option][value=codex-preview]')");
    await wait(report+"?.querySelector('[name=usage-model]')?.value==='codex-preview'");
    await shot(theme+"-filtered");
    const refresh=report+".querySelector('[aria-label=\"Refresh usage\"]')";
    failRead("/api/stats");
    await click(refresh);
    await wait(report+".innerText.includes('Refresh failed.')");
    await wait(report+".querySelector('[name=usage-model]').value==='codex-preview'&&"+chart);
    await shot(theme+"-failed");
    failRead("");
    await click(refresh);
    await wait("!"+report+".innerText.includes('Refresh failed.')&&"+chart);
    await wait(report+".querySelector('[name=usage-model]').value==='codex-preview'");
    await run(back+".focus()");
    await run(chart+".querySelector('rect').dispatchEvent(new PointerEvent('pointerover',{bubbles:true}));void 0");
    await wait(report+".querySelector('.usage-tip')");
    key("Escape");
    await wait(report+"&&!document.querySelector('.usage-tip')");
    await run(chart+".querySelector('rect').dispatchEvent(new PointerEvent('pointerout',{bubbles:true}));void 0");
    await click(button("Input incl."));
    await click(button("Output"));
    await run(chart+".focus()");
    key("Right");
    await wait(chart+".getAttribute('aria-valuenow')==='1'");
    await shot(theme+"-point");
    key("Escape");
    await wait(report+"&&!document.querySelector('.usage-tip')");
    await click(button("Exact values"));
    await click(report+".querySelector('.usage-data summary')");
    await wait(report+".querySelectorAll('tbody tr').length===7");
    await shot(theme+"-data");
    await click(report+".querySelector('.usage-data summary')");
    for(const [range,period] of [["Last 7 days","Today"],["Today","Last 30 days"],["Last 30 days","Last 7 days"]]){
      await click(button(range));
      await click("[...document.querySelectorAll('[role^=menuitem]')].find(b=>b.textContent.includes('"+period+"'))");
      await wait(chart);
      await wait(report+".querySelector('[name=usage-model]').value==='codex-preview'");
      await shot(theme+"-filter-"+period.replaceAll(" ","-"));
    }
    await click(picker);
    await click(report+".querySelector('[role=option][value=\"\"]')");
    await click(back);
    await wait("!!"+card+"&&document.activeElement==="+card);
    await page("grok");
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
        const layout = await run(`(() => {
          const pane=${active}, field=pane.querySelector(".agent-fields");
          const details=pane.querySelector(".details-open"), row=details.previousElementSibling.previousElementSibling;
          const border=e=>e ? parseFloat(getComputedStyle(e).borderBottomWidth) : 0;
          const dividers=Number(parseFloat(getComputedStyle(details,"::before").borderTopWidth)>0)+Number(row?.matches(".ui-row")&&border(row)>0);
          if(!field) return {dividers};
          const controls=[...field.querySelectorAll(".ui-picker,.agent-read")].map(e=>e.getBoundingClientRect());
          const labels=[...field.querySelectorAll("strong")].map(e=>e.getBoundingClientRect().top);
          const [a,b]=controls;
          const btn=field.querySelector(".agent-session-info"), icon=btn.querySelector("svg").getBoundingClientRect(), target=btn.getBoundingClientRect();
          return {dividers,offset:icon.top+icon.height/2-target.top-target.height/2,
            width:a.width-b.width, height:a.height-b.height,
            aligned:a.left===b.left ? a.bottom<=b.top : Math.abs(a.top-b.top)<=1 && Math.abs(labels[0]-labels[1])<=1};
        })()`);
        if(layout.dividers!==1 || (layout.offset!==undefined && (!layout.aligned || Math.abs(layout.offset-1)>0.51 || Math.abs(layout.width)>1 || Math.abs(layout.height)>1)))
          failures.push([label,layout]);
        console.log("layout",label,JSON.stringify(layout));
        if (bad.length) failures.push([label, bad]);
        await shot(label);
        const trigger = active + ".querySelector('.details-open')";
        await run(trigger + ".focus();void 0");
        key("Space");
        const drawer=active+".querySelector('.agent-details[open]')";
        await wait(drawer, "details by keyboard");
        const overflow = await run("["+drawer+","+drawer+".querySelector('.ui-dialog-body')].some(el=>el.scrollWidth>el.clientWidth+1)");
        if(overflow) failures.push([label,"drawer overflow"]);
        if(width===1300||width===680)await shot(label+"-details");
        key("Escape");
        await wait("document.activeElement==="+trigger,"drawer returns to "+agent);
        await run(card+".focus();void 0");
        const savedScroll=await run("document.querySelector('.settings-panel').scrollTop");
        await click(card);
        await wait(report+"?.innerText.includes('Token usage')");
        const spill=await run("[..."+report+".querySelectorAll('.usage-content,.usage-chart,.usage-account,.usage-row,.usage-options,.usage-heading'),"+report+"].filter(e=>e.scrollWidth>e.clientWidth+1).map(e=>[e.className,e.clientWidth,e.scrollWidth])");
        if(spill.length)failures.push([label,spill]);
        await shot(label+"-report");
        if(width===1300){
          if(agent==="claude")await wait(report+".innerText.includes('$0.00 USD confirmed') && "+report+".innerText.includes('1 pending')");
          if(agent==="grok")await wait(report+".innerText.includes('$1.23 USD confirmed')");
          if(agent==="deepseek"){
            const wallet=await run(report+".querySelector('.usage-account').innerText");
            if(!wallet.includes("Account balance")||!wallet.includes("0.00 CNY")||wallet.includes("USD")||wallet.includes("%"))throw Error("Incorrect selected balance: "+wallet);
            await click(report+".querySelector('.usage-account summary')");
            await wait(report+".innerText.includes('0 CNY')");
            await shot(theme+"-balances");
          }
          if(agent==="muse")await wait("!"+chart+" && "+report+".innerText.includes('No recorded tokens')");
          await run(report+".querySelector('.usage-content > details summary').click();"+report+".scrollTop=9999;void 0");
          await shot(label+"-breakdown");
        }
        await click(back);
        await wait("!!"+card+"&&document.activeElement==="+card);
        await wait("Math.abs(document.querySelector('.settings-panel').scrollTop-"+savedScroll+")<=1");
      }
    }
    w.setSize(1300, 900);
    w.webContents.setZoomFactor(1);
    await page("claude");
    const hook = active + ".querySelector('[aria-labelledby=agent-claude-approvals]')";
    const before = await run(hook + ".getAttribute('aria-checked')");
    await click(hook);
    await wait(hook + ".getAttribute('aria-checked')!=='" + before + "'");
    await run(active + ".querySelector('.details-open').focus();void 0");
    await click(active + ".querySelector('.details-open')");
    await wait("document.querySelector('dialog.agent-details[open]')");
    key("Escape");
    await wait("document.activeElement === "+active+".querySelector('.details-open')");
    await wait(hook + ".getAttribute('aria-checked')!=='" + before + "'", "drawer preserved the draft");
    await page("grok");
    const go = button("Go to session");
    const showOfflineSession = async () => {
      await click(active + ".querySelector('.details-open')");
      await wait(active + ".querySelector('.agent-details[open]')");
      await run("for(const d of " + active + ".querySelectorAll('details'))d.open=true; void 0");
      await wait(go);
      await run(go + ".focus();void 0");
    };
    await showOfflineSession();
    await click(go);
    const dialogButton = (text) => "[...document.querySelectorAll('dialog[open] button')].find(b=>b.textContent.includes('" + text + "'))";
    await click(dialogButton("Keep editing"));
    await wait(active + ".querySelector('.agent-details[open]')?.contains(document.activeElement)", "Keep editing restores drawer focus");
    key("Escape");
    await wait("!document.querySelector('dialog[open]')");
    await page("claude");
    await wait(hook + ".getAttribute('aria-checked')!=='" + before + "'");
    await page("grok");
    await showOfflineSession();
    await click(go);
    await click(dialogButton("Discard changes"));
    await wait("!document.querySelector('.modal.settings')", "Guarded session navigation");
  }
  if (failures.length) throw Error(JSON.stringify(failures));
  console.log(process.env.UI_PREVIEW_API==="1"?"Passed Claude and OpenAI desktop setup routing, both themes, narrow and 200% zoom.":"Passed six integrations, two themes, six sizes, 100–200% zoom, keyboard search and dialogs.");
};
