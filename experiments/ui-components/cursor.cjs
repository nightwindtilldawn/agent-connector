// Run capture.mjs --agents-only with UI_PREVIEW_USAGE=1 UI_PREVIEW_CURSOR=1.
// The before label expects a pre-fix engine and page. Never open a real desktop profile.
module.exports=async({run,wait,shot,sleep,w,label})=>{
  const before=label==="before";
  const q=s=>"document.querySelector("+JSON.stringify(s)+")";
  const ring=q('.topbar [data-agent="grok-acp"] .ring-hit');
  const hud=q('.hud-agent[data-provider="grok-acp"]');
  for(const [theme,width,zoom] of [["light",1280,1],["dark",1280,1],["dark",610,1],["light",940,1.5]]){
    const name=label+"-"+theme+"-"+width;
    w.setSize(width,760);
    w.webContents.setZoomFactor(zoom);
    await run('localStorage.setItem("theme","'+theme+'");localStorage.setItem("agent-connector.strip",JSON.stringify({style:"hud",showWhen:"pinned",indicators:true}));void 0');
    await w.loadURL(process.env.UI_PREVIEW_ORIGIN+"/");
    await wait(ring+"?.querySelector('.ring-value span:last-child')?.textContent==='"+(before?"—":"75%")+"'");
    await run(ring+".click()");
    const pop=q(".ring-popover");
    await wait(pop+"?.innerText.includes('Cursor (Grok Build)')");
    if(!before)await wait(pop+"?.innerText.includes('Shared weekly')");
    await shot(name+"-toolbar");
    await run("Array.from("+pop+".querySelectorAll('button')).find(b=>b.textContent.includes('View Cursor usage')).click()");
    const panel=q(".usage-reading");
    await wait(panel+"?.innerText.includes('75% remaining') && "+panel+".innerText.includes('Shared weekly')");
    await shot(name+"-usage");
    await w.loadURL(process.env.UI_PREVIEW_ORIGIN+"/strip.html");
    await wait(hud+"?.title.includes('"+(before?"allowance unavailable":"75% left")+"')");
    await run(hud+".click()");
    await wait(q(".hud-detail")+"?.innerText.includes('"+(before?"Unavailable":"75% left")+"')");
    if(!before)await wait(q(".hud-detail")+".innerText.includes('Resets')");
    await shot(name+"-hud");
    console.log("Cursor comparison passed",name);
  }
};
