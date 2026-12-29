// UI_PREVIEW_ALLOWANCES=1 with capture.mjs --agents-only. Same synthetic server for both builds.
module.exports=async({run,wait,shot,sleep,w,label})=>{
  w.webContents.debugger.attach("1.3");
  await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled",{enabled:true});
  const q=s=>"document.querySelector("+JSON.stringify(s)+")";
  const click=async s=>{const item=q(s);await wait(item);await run(item+".focus();"+item+".click();void 0");await sleep(130)};
  for(const [theme,width,zoom] of [["light",1280,1],["dark",1280,1],["dark",570,1],["light",640,2]]){
    const id=theme+"-"+width+"-"+zoom+"x";
    w.setSize(width,960);w.webContents.setZoomFactor(zoom);
    await run('localStorage.setItem("theme","'+theme+'");location.replace("/");void 0');
    await sleep(620);
    await click('[aria-label=Settings]');
    await click('#settings-tab-agents');
    const card='.agent-pane:not([hidden]) [data-profile=claude] .summary-stats';
    await wait(q(card)+"?.innerText.includes('%')");
    const capture=async(selector,name)=>{
      const item=q(selector);
      await wait(item);
      await run(item+".scrollIntoView({block:'center'});void 0");
      await sleep(240);
      const text=await run(item+".innerText");
      console.log(id,name,text.slice(0,290));
      if(label!=="before"){
        for(const part of ["5-hour limit","68% remaining","52% remaining","Fable","13% remaining","Resets in "])if(!text.includes(part))throw Error("Missing "+part);
        const overflow=await run("Array.from("+item+".querySelectorAll('.limit,.limit-head,.limit-reset')).filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+1).length");
        if(overflow)throw Error("Overflow: "+overflow);
      }
      await shot(label+"-"+name+"-"+id);
    };
    await capture(card,"integration");
    await click('[data-profile=claude] [data-return=usage-claude]');
    await capture(".usage-account .usage-reading","detail");
  }
  if(label==="before")return;
  // Force just one short window. Leave the same card open through its reset.
  await run('location.replace(\"/\");void 0');
  await sleep(720);
  await run(`{
    const original=window.fetch;
    window.quotaReads=0;
    window.fetch=async(path,options)=>{
      if(path!=="/api/quotas")return original(path,options);
      window.quotaReads++;
      return Response.json([{agent:"claude",source:"fixture",observedAt:Date.now(),windows:[
        {id:"short",name:"Short",usedPercent:7,resetAt:Date.now()+4000},
        {id:"other",name:"Other",usedPercent:19,resetAt:null}
      ]}]);
    };
  } void 0`);
  await click('[aria-label=Settings]');
  await click('#settings-tab-agents');
  const text=q('.agent-pane:not([hidden]) [data-profile=claude] .summary-stats')+"?.innerText";
  await wait(text+"?.includes('93% remaining')");
  const reads=await run("window.quotaReads");
  await wait(text+"?.includes('7% used at last reading') && "+text+".includes('81% remaining') && !"+text+".includes('93% remaining')");
  if(!reads||reads!==await run("window.quotaReads"))throw Error("Reset triggered a quota read");
  console.log("Only the elapsed window went stale, with no new read");
};
