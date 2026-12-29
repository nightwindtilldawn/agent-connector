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
        for(const part of ["5h","68% remaining","52% remaining","Fable","13% remaining","Resets "])if(!text.includes(part))throw Error("Missing "+part);
        const overflow=await run("Array.from("+item+".querySelectorAll('.limit,.limit-head,.limit-reset')).filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+1).length");
        if(overflow)throw Error("Overflow: "+overflow);
      }
      await shot(label+"-"+name+"-"+id);
    };
    await capture(card,"integration");
    await click(card+" [data-return=usage-claude]");
    await capture(".usage-account .usage-reading","detail");
  }
};