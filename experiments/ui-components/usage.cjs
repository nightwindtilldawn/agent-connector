// Run with UI_PREVIEW_USAGE=1 and capture.mjs --agents-only, --label before or after.
// The isolated preview supplies the ordinary desktop routes and a disposable database.
module.exports=async({run,wait,shot,sleep,w,label})=>{
  w.webContents.debugger.attach("1.3");
  await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled",{enabled:true});
  const q=s=>"document.querySelector("+JSON.stringify(s)+")";
  const button=(s,scope="body")=>"Array.from("+q(scope)+".querySelectorAll('button')).find(b=>b.getClientRects().length&&b.textContent.includes("+JSON.stringify(s)+"))";
  const click=async item=>{await wait(item);await run(item+".focus();"+item+".click();void 0");await sleep(110)};
  const keyboard=code=>{for(const type of ["keyDown","keyUp"])w.webContents.sendInputEvent({type,keyCode:code})};
  const usage=q(".usage-workspace");
  const text=usage+"?.innerText";
  const check=async suffix=>{
    await sleep(180);
    const overflow=await run("Array.from(document.querySelectorAll('.usage-workspace,.usage-shell,.usage-budget,.usage-heading,.usage-totals,.usage-page,.usage-reading,.usage-content,.agent-usage,.limits-agent,.usage-shell .ui-segmented,.settings-panel')).filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+1).map(e=>[e.className,e.clientWidth,e.scrollWidth])");
    if(overflow.length)throw Error(suffix+" overflow: "+JSON.stringify(overflow));
    await shot(label+"-"+suffix);
  };
  for(const [theme,width,zoom] of [["light",1280,1],["dark",1280,1],["dark",570,1],["light",800,2]]){
    const id=theme+"-"+width+"-"+zoom+"x";
    w.setSize(width,950);
    w.webContents.setZoomFactor(zoom);
    await run('localStorage.setItem("theme","'+theme+'");location.replace("/");void 0');
    await sleep(540);
    await wait(q('[aria-label=Settings]'));
    await run(`window.unsafeCalls=[];const originalFetch=window.fetch.bind(window);
      window.fetch=async(url,opts)=>{
        const path=String(url);
        if((opts?.method??"GET")!=="GET" && /billing|quotas|launchers/.test(path)) {unsafeCalls.push(path);throw Error("Unexpected write")};
        if(path.includes("/workbench/native-sessions")) {
          const {project,action}=JSON.parse(opts.body);
          if(action!=="preview") throw Error("No launches in this rehearsal");
          return Response.json({project,token:"preview",options:[{id:"a",name:"Available",note:"Preview"},{id:"b",name:"Unavailable",note:"Preview",disabled:"Unavailable"}]});
        }
        if(path.includes("stats?view=agents")){
          if(window.usageCase==="failure")return new Response("",{status:503});
          if(window.usageCase==="empty")return Response.json({models:[],charges:[]});
          if(window.usageCase==="growth")return Response.json({models:Array.from({length:18},(_,i)=>({agent:"Future provider "+i+" with a long name",model:"synthetic",period:0,input:1,output:2,requests:null})),charges:[]});
        }
        if(window.partial && path.includes("/stats?")){
          const body=await (await originalFetch(url,opts)).json();
          return Response.json({...body,availability:{"grok-acp":"partial"}});
        }
        return originalFetch(url,opts)
      };void 0`);
    if(label==="after"&&width===1280&&theme==="light"){
      const provider=q('dialog[open] select[name=provider]');
      const name=q('dialog[open] input[maxlength="80"]');
      const change=async(el,value)=>run("Object.getOwnPropertyDescriptor(Object.getPrototypeOf("+el+"),'value').set.call("+el+",'"+value+"');"+el+".dispatchEvent(new Event('input',{bubbles:true}));"+el+".dispatchEvent(new Event('change',{bubbles:true}));void 0");
      await click(q('[aria-label="Task workspace"]'));
      await click(q('[aria-label="New session"]'));
      const project=q("dialog[open] select[name=project]");
      await wait(project);
      const id=await run("[..."+project+".options].find(o=>o.value)?.value");
      if(!id)throw Error("No preview project");
      await run(project+".value="+JSON.stringify(id)+";"+project+".dispatchEvent(new Event('change',{bubbles:true}));void 0");
      await wait(name);
      await change(name,"Keep this draft");
      await change(provider,"b");
      await click(button("Check capabilities"));
      await click(q(".settings-browse"));
      const search=q(".settings-directory input");
      await wait(search);
      await change(search,"usage report");
      await wait(q(".settings-directory")+"?.textContent.includes('No matching settings')");
      keyboard("Escape");
      await wait("!"+search);
      await click(q("#settings-tab-messaging"));
      await click(q("[data-return^=billing-]"));
      await wait(q("#billing-defaults"));
      if(await run(q(".settings-panel")+".textContent.includes('Open Usage')"))throw Error("Detour during a suspended session draft");
      await click(q('[aria-label="Close settings"]'));
      await wait(provider);
      await change(provider,"a");
      await wait(name+"?.value==='Keep this draft' && "+project+".value==="+JSON.stringify(id));
      keyboard("Escape");
      await wait("!"+provider);
      console.log("Suspended named New session retained");
    }
    await click(q("[aria-label=Settings]"));
    if(label==="before")await click(q("#settings-tab-billing"));
    else {
      await click(q("#settings-tab-usage"));
      await click(button("Billing settings",".usage-shell"));
    }
    await wait(q("#billing-defaults"));
    await check(id+"-billing");
    if(label==="before"){
      await click(q("#settings-tab-agents"));
      await click(q(".agent-nav [data-agent=grok]"));
      await click(q(".agent-pane:not([hidden]) .agent-usage"));
      await wait(q(".agent-pane:not([hidden]) .usage-page")+"?.innerText.includes('350')");
      await check(id+"-build");
      continue;
    }
    if(theme==="light"&&width===1280){
      await run(q('#billing-defaults select')+".value='strict';"+q('#billing-defaults select')+".dispatchEvent(new Event('change',{bubbles:true}));void 0");
      await click(q(".manage-back"));
      await wait("document.body.innerText.includes('Unsaved billing changes')");
      await click(button("Stay","dialog[open]"));
      await wait(q('#billing-defaults select')+".value==='strict'");
      await click(q(".manage-back"));
      await click(button("Discard","dialog[open]"));
    }else await click(q(".manage-back"));
    await wait(q(".usage-totals"));
    await check(id+"-activity");
    await click(button("Cursor (Grok Build)",".usage-shell"));
    await wait(text+"?.includes('25% used') && "+text+".includes('$1.23') && "+text+".includes('350') && "+text+".includes('CLI transcript') && "+text+".includes('Token counts are unavailable for Cursor desktop sessions')");
    await run(q(".usage-heading")+"?.scrollIntoView({block:'start'});void 0");
    await check(id+"-build");
    const tokens=q(".usage-content .usage-heading");
    await run(tokens+".scrollIntoView({block:'start'});void 0");
    await check(id+"-tokens");
    await run("window.partial=true");
    await click(q('.usage-page [aria-label="Refresh usage"]'));
    await wait(text+"?.includes('Some Cursor desktop token counts are missing. Recorded totals are incomplete.') && "+text+".includes('350')");
    await run(tokens+".scrollIntoView({block:'center'});void 0");
    await check(id+"-partial");
    await run("window.partial=false");
    await click(q('.manage-back'));
    await wait("document.activeElement?.textContent.includes('Cursor (Grok Build)')");
    const cli=button("Grok CLI",".usage-shell");
    await run(cli+".scrollIntoView({block:'center'});void 0");
    const cliScroll=await run(q(".settings-panel")+".scrollTop");
    await click(cli);
    await wait(text+"?.includes('42% used at last reading') && !"+text+".includes('$1.23')");
    await wait("!"+button("Integration settings",".usage-shell"),"CLI never links to Build settings");
    await check(id+"-cli");
    const picker=q(".usage-workspace [name=usage-model]");
    await click(picker);
    await click(q('.usage-workspace [role=option][value="grok-4.7"]'));
    await click(button("Billing settings",".usage-shell"));
    await wait(q(".modal.settings[data-section=billing]"));
    await click(q(".manage-back"));
    await wait(picker+"?.value==='grok-4.7'");
    await click(q('.manage-back'));
    await wait("document.activeElement==="+cli+" && Math.abs("+q(".settings-panel")+".scrollTop-"+cliScroll+")<=1","filtered report returned to the same row");
    await run(q('.usage-shell [aria-checked=true]')+".focus()");
    keyboard("Right");
    await wait(q(".usage-shell .limits-agent"));
    await wait(q(".usage-shell .limits")+"?.innerText.includes('Other Grok accounts')");
    await click(q(".usage-shell .limits details summary"));
    await wait(text+"?.includes('Grok CLI') && "+text+".includes('SuperGrok · Bot')");
    await check(id+"-allowances");
    await run(q('.usage-shell [aria-checked=true]')+".focus()");
    keyboard("Right");
    await wait(q(".usage-budget"));
    await check(id+"-budget");
    await click(button("Billing settings",".usage-shell"));
    await wait(q(".modal.settings[data-section=billing]"));
    await click(q(".manage-back"));
    await wait(q(".usage-budget"));
    await click(button("Activity",".usage-shell"));
    await wait(q(".usage-totals"));
    if(width===1280 && theme==="light"){
      for(const [mode,proof] of [["failure","Usage read failed"],["empty","No token activity"],["growth","Future provider 17"]]){
        await run('window.usageCase="'+mode+'"');
        await click(q('.usage-page [aria-label="Refresh usage"]'));
        await wait(text+"?.includes('"+proof+"')");
        if(mode==="empty" && await run("!!document.querySelector('.agent-usage:is([data-usage-source=grok],[data-usage-source=grok-bot])')"))
          throw Error("Unused Grok sources appeared as empty cards");
        await check(id+"-"+mode);
      }
    }
    await click(button("Billing settings",".usage-shell"));
    await wait("!"+usage+"?.getClientRects().length");
    await wait(q(".modal.settings[data-section=billing]"));
    await click(q('[aria-label="Close settings"]'));
    {
      await click(q('[aria-label=Statistics]'));
      const period=q(".stats-controls [aria-label=Period]");
      await wait(period);
      await wait("document.body.innerText.includes('Token counts are unavailable for Cursor desktop sessions')");
      await check(id+"-statistics");
      const notice="Token counts are unavailable for Cursor desktop sessions";
      await click(q(".stats-filter-button"));
      const cursor="[...document.querySelectorAll('.stats-menu label')].find(l=>l.textContent.includes('Cursor'))?.querySelector('input')";
      await click(cursor);
      await wait("!document.body.innerText.includes("+JSON.stringify(notice)+")");
      await click(cursor);
      await wait("document.body.innerText.includes("+JSON.stringify(notice)+")");
      keyboard("Escape");
      await wait("!document.querySelector('.stats-menu')");
    }
    if(theme==="light"&&width===1280){
      const period=q(".stats-controls [aria-label=Period]");
      await run(period+".selectedIndex=0;"+period+".dispatchEvent(new Event('change',{bubbles:true}));void 0");
      await click(button('Usage','.stats-controls'));
      await wait(usage);
      await click(q('.manage-back'));
      await wait("!"+usage+" && "+period+"?.selectedIndex===0 && document.activeElement.textContent==='Usage'");
      console.log("Statistics range and focus retained");
      await click(button("Usage",".stats-controls"));
      await click(button("Billing settings",".usage-shell"));
      const only=q('#billing-defaults select');
      await run(only+".value='strict';"+only+".dispatchEvent(new Event('change',{bubbles:true}));void 0");
      await run("history.back();void 0");
      await wait("document.body.innerText.includes('Unsaved billing changes')");
      await click(button("Stay","dialog[open]"));
      await wait(only+"?.value==='strict'");
      await run("history.forward();void 0");
      await wait("location.search.includes('view=usage') && "+only+"?.value==='strict'");
      await run("history.back();void 0");
      await click(button("Discard","dialog[open]"));
      await wait("!"+q(".settings-frame")+" && "+period+"?.selectedIndex===0");
      console.log("Native Back and Forward preserved the billing draft through Stay and Discard");
    }
    if(width===1280){
      await run("window.usageCase=undefined");
      const ring=q('.topbar [data-agent="grok-acp"] .ring-hit');
      await wait(ring+"?.querySelector('.ring-value span:last-child')?.textContent==='75%'","Verified Cursor percentage in toolbar");
      if(await run("!!document.querySelector('.topbar :is([data-agent=grok],[data-agent=grok-bot])')"))
        throw Error("Inactive Grok sources took toolbar slots");
      await click(ring);
      await wait(q(".ring-popover")+"?.innerText.includes('Cursor (Grok Build)')");
      if(theme==="light" && await run("document.querySelector('#stats-agents')?.parentElement.innerText.includes('Grok CLI')"))
        throw Error("Empty CLI row shown in the current Statistics comparison");
      await shot(label+"-"+id+"-cursor");
      await click(button("View Cursor usage",".ring-popover"));
      await wait(text+"?.includes('25% used') && !"+text+".includes('42% used') && "+text+".includes('350') && "+text+".includes('CLI transcript') && "+text+".includes('Token counts are unavailable for Cursor desktop sessions')");
      await click(q('[aria-label="Close settings"]'));
    }
    await click(q('[aria-label=Settings]'));
    await click(q("#settings-tab-agents"));
    if(await run("!!document.querySelector('.agent-select .ui-picker')?.offsetWidth")){
      await click(q(".agent-select .ui-picker"));
      await click(q(".agent-select [role=option][value=grok]"));
    } else await click(q(".agent-nav [data-agent=grok]"));
    const summary=q(".agent-pane:not([hidden]) .summary-stats");
    await wait(summary+"?.innerText.includes('Token counts are unavailable for Cursor desktop sessions') && "+summary+".innerText.includes('350')");
    await run(summary+".scrollIntoView({block:'center'});void 0");
    await check(id+"-summary");
    if(await run("window.unsafeCalls.length"))throw Error("Unexpected provider or billing action");
    console.log("Usage checks passed",id);
  }
};
