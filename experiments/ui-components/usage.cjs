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
        if(path.includes("stats?view=agents")){
          if(window.usageCase==="failure")return new Response("",{status:503});
          if(window.usageCase==="empty")return Response.json({models:[],charges:[]});
          if(window.usageCase==="growth")return Response.json({models:Array.from({length:18},(_,i)=>({agent:"Future provider "+i+" with a long name",model:"synthetic",period:0,input:1,output:2,requests:null})),charges:[]});
        }
        return originalFetch(url,opts)
      };void 0`);
    await click(q("[aria-label=Settings]"));
    await click(q("#settings-tab-billing"));
    await wait(q(".settings-panel")+"?.textContent.includes('Global defaults')");
    await check(id+"-billing");
    if(label==="before"){
      await click(q("#settings-tab-agents"));
      await click(q(".agent-nav [data-agent=grok]"));
      await click(q(".agent-pane:not([hidden]) .agent-usage"));
      await wait(q(".agent-pane:not([hidden]) .usage-page")+"?.innerText.includes('300')");
      await check(id+"-build");
      continue;
    }
    if(theme==="light"&&width===1280){
      await click(q('.settings-panel input[name=subscription]'));
      await click(button("Open Usage",".settings-panel"));
      await wait("document.body.innerText.includes('Unsaved billing changes')");
      await click(button("Stay","dialog[open]"));
      await wait(q('.settings-panel input[name=subscription]')+".checked===false");
      await click(button("Open Usage",".settings-panel"));
      await click(button("Discard","dialog[open]"));
    }else await click(button("Open Usage",".settings-panel"));
    await wait(q(".usage-totals"));
    await check(id+"-activity");
    await click(button("Grok Build",".usage-shell"));
    await wait(text+"?.includes('25% used') && "+text+".includes('$1.23') && "+text+".includes('300')");
    await check(id+"-build");
    await click(q('[aria-label="Back to usage"]'));
    await wait("document.activeElement?.textContent.includes('Grok Build')");
    await click(button("Grok CLI",".usage-shell"));
    await wait(text+"?.includes('42% used at last reading') && !"+text+".includes('$1.23')");
    await check(id+"-cli");
    await click(q('[aria-label="Back to usage"]'));
    await run(q('.usage-shell [aria-checked=true]')+".focus()");
    keyboard("Right");
    await wait(q(".usage-shell .limits-agent"));
    await check(id+"-allowances");
    keyboard("Right");
    await wait(q(".usage-budget"));
    await check(id+"-budget");
    await click(button("Billing settings",".usage-shell"));
    await wait(q("#settings-tab-billing[aria-selected=true]"));
    await click(q('[aria-label="Close settings"]'));
    await wait(q(".usage-budget"));
    await click(button("Activity",".usage-shell"));
    await wait(q(".usage-totals"));
    if(width===1280 && theme==="light"){
      for(const [mode,proof] of [["failure","Usage read failed"],["empty","No token activity"],["growth","Future provider 17"]]){
        await run('window.usageCase="'+mode+'"');
        await click(button("Refresh",".usage-page"));
        await wait(text+"?.includes('"+proof+"')");
        await check(id+"-"+mode);
      }
    }
    await click(q('.usage-shell [aria-label=Back]'));
    await wait("!"+usage);
    await wait(q("#settings-tab-billing[aria-selected=true]"));
    await click(q('[aria-label="Close settings"]'));
    if(theme==="light"&&width===1280){
      await click(q('[aria-label=Statistics]'));
      await click(button('Usage','.stats-controls'));
      await wait(usage);
      await click(q('.usage-shell [aria-label=Back]'));
      await wait(q('.stats-controls'));
    }
    if(await run("window.unsafeCalls.length"))throw Error("Unexpected provider or billing action");
    console.log("Usage checks passed",id);
  }
};
