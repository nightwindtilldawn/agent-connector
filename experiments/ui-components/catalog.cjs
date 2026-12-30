// UI_PREVIEW_CATALOG=1, --agents-only. The preview never dispatches a billing or setup command.
const assert=require("node:assert/strict");
module.exports=async({w,run,wait,shot,sleep,label})=>{
  w.webContents.debugger.attach("1.3");
  await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled",{enabled:true});
  const q=s=>"document.querySelector("+JSON.stringify(s)+")";
  const click=async s=>{const el=q(s);await wait(el);await run(el+".focus();"+el+".click();void 0");await sleep(100)};
  const press=keyCode=>{for(const type of ["keyDown","keyUp"])w.webContents.sendInputEvent({type,keyCode})};
  const mode=async (scope,value)=>{
    const el=q("#billing-"+scope+" select");
    await wait(el);
    await run(el+".focus();"+el+".value='"+value+"';"+el+".dispatchEvent(new Event('change',{bubbles:true}));void 0");
  };
  const before=label==="before";
  for(const [theme,width,zoom] of [["light",1280,1],["dark",1280,1],["dark",570,1],["light",640,2]]){
    const id=theme+"-"+width+"-"+zoom+"x";
    w.setSize(width,960);w.webContents.setZoomFactor(zoom);
    await run('localStorage.removeItem("settings.integrations.v1");localStorage.setItem("theme","'+theme+'");location.replace("/");void 0');
    await sleep(580);
    await wait(q('[aria-label=Settings]'));
    await run(`window.writes=[];window.original=window.fetch.bind(window);
      window.fetch=(url,opts)=>{
        if((opts?.method??"GET")!=="GET" && /billing|quotas|launchers|hooks|setup/.test(String(url))) {writes.push(String(url));throw Error("unexpected write")};
        return original(url,opts)
      };void 0`);
    const snap=async (name,target)=>{
      if(target){ await wait(q(target));await run(q(target)+".scrollIntoView({block:'center'});void 0"); }
      await sleep(230);
      const overflow=await run("Array.from(document.querySelectorAll('.settings-panel,.catalog-line,.integration-switch,.agent-pane:not([hidden]),.billing-page,.billing-editor,.billing-provider,.spending-totals,.agent-hero,dialog[open],.ui-group-body')).filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+1).map(e=>[e.className,e.scrollWidth,e.clientWidth])");
      if(!before)assert.deepEqual(overflow,[],name);
      await shot(label+"-"+name+"-"+id);
      console.log(id,name,overflow);
    };
    await click('[aria-label=Settings]');
    await click('#settings-tab-agents');
    await wait(q('.agent-pane:not([hidden]) .summary-stats')+"?.innerText.includes('%')");
    await snap("providers");
    if(!before){
      await click(".catalog-open");
      await wait(q('[data-integration=muse]'));
      await click("dialog[open] .ui-segmented button:nth-child(2)");
      await snap("catalog");
      const order=() => run("Array.from(document.querySelectorAll('.agent-nav button'),b=>b.dataset.agent)");
      const original=await order();
      assert.ok(!original.includes("native") && original.length===6);
      await click('[aria-label="Move Codex up"]');
      assert.equal((await order())[0],"codex");
      for(const name of ["Muse","DeepSeek","Antigravity","Cursor (Grok Build)"])await click('[aria-label="Hide '+name+'"]');
      await click("dialog[open] .ui-segmented button:first-child");
      const search=q("dialog[open] input[type=search]");
      await run("Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call("+search+",'grok');"+search+".dispatchEvent(new Event('input',{bubbles:true}));void 0");
      await wait("!"+q('[data-integration=claude]'));
      await click('[aria-label="Add Cursor (Grok Build)"]');
      await wait("!"+q('dialog[open]'));
      assert.deepEqual(await order(),["codex","claude","grok"]);
      await click(".catalog-open");
      press("Escape");await wait("!"+q("dialog[open]"));
      await wait("document.activeElement==="+q(".catalog-open"));
      await click("#settings-tab-general");
      await click("#settings-tab-agents");
      await wait(q(".agent-pane:not([hidden]) [data-profile=codex]"));
      assert.deepEqual(await order(),["codex","claude","grok"]);
      await wait(q(".agent-pane:not([hidden]) .summary-stats")+"?.innerText.includes('%')");
      await snap("personalized");
    }
    await click("#settings-tab-usage");
    await click("[data-return=usage-billing]");
    await wait(q("#billing-defaults"));
    await snap("spending");
    if(!before){
      assert.equal(await run(q(".billing-page")+".innerText.includes('Offline example')"),false);
      await run("[...document.querySelectorAll('.billing-page button')].find(b=>b.innerText==='API budgets').click();void 0");
      await wait("document.activeElement.id==='private-api-setup'");
      await snap("api-budgets","[aria-labelledby=private-api-setup]");
      assert.ok(!await run("!!"+q("#billing-provider-claude option[value=provider]")));
      await run(q("#billing-provider-grok")+".closest('details').open=true;void 0");
      await mode("provider-grok","provider");
      await wait(q("#billing-provider-grok [name=accept]"));
      assert.ok(await run(q("#billing-provider-grok .billing-save button")+".disabled"));
      await click("#billing-provider-grok [name=accept]");
      await wait("!"+q("#billing-provider-grok .billing-save button")+".disabled");
      await snap("consent","#billing-provider-grok");
      await mode("provider-grok","subscription");
      await mode("provider-grok","provider");
      await wait(q("#billing-provider-grok [name=accept]")+"?.checked===false");
      await click(".manage-back");await wait(q("dialog[open]"));
      press("Escape");await wait("!"+q("dialog[open]"));
      await click("#billing-provider-grok .billing-save button:last-child");
      await mode("defaults","monitored");
      await wait(q("#billing-defaults [name=accept]"));
      await click("#billing-defaults .billing-save button:last-child");
      await click("#settings-tab-capabilities");
      await snap("diagnostics","[aria-labelledby=api-routes]");
      await click("[aria-labelledby=api-routes] summary");
      await click("[aria-labelledby=api-routes] button");
      await wait(q("[aria-labelledby=api-routes] input"));
      await snap("simulator","[aria-labelledby=api-routes]");
      assert.deepEqual(await run("writes"),[]);
    }
  }
};
