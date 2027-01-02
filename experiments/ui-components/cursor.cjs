// Run capture.mjs --agents-only with UI_PREVIEW_USAGE=1 UI_PREVIEW_CURSOR=1.
// The before label expects a pre-fix engine and page. Never open a real desktop profile.
module.exports=async({run,wait,shot,sleep,w,label})=>{
  const before=label==="before";
  const stale=process.env.UI_PREVIEW_CURSOR==="stale";
  const q=s=>"document.querySelector("+JSON.stringify(s)+")";
  const ring=q('.topbar [data-agent="grok-acp"] .ring-hit');
  const hud=q('.hud-agent[data-provider="grok-acp"]');
  if(process.env.UI_PREVIEW_CURSOR==="legacy"){
    await w.loadURL(process.env.UI_PREVIEW_ORIGIN+"/");
    const value=ring+"?.querySelector('.ring-value span:last-child')?.textContent";
    await wait(value+"==='1%'");
    await run(ring+".click()");
    const pop=q(".ring-popover");
    await wait(pop+"?.innerText.includes('1% remaining')");
    await shot(label+"-legacy-live");
    // No reload, change event, manual refresh or replacement reading.
    await wait(value+"==='—' && "+pop+"?.innerText.includes('Stale · 99% used')");
    await shot(label+"-legacy-expired");
    console.log("Legacy Cursor expiry passed");
    return;
  }
  for(const [theme,width,zoom] of [["light",1280,1],["dark",1280,1],["dark",610,1],["light",940,1.5]]){
    const name=label+"-"+theme+"-"+width;
    w.setSize(width,760);
    w.webContents.setZoomFactor(zoom);
    await run('localStorage.setItem("theme","'+theme+'");localStorage.setItem("agent-connector.strip",JSON.stringify({style:"hud",showWhen:"pinned",indicators:true}));void 0');
    await w.loadURL(process.env.UI_PREVIEW_ORIGIN+"/");
    await wait(ring+"?.querySelector('.ring-value span:last-child')?.textContent==='"+(before||stale?"—":"75%")+"'");
    await run(ring+".click()");
    const pop=q(".ring-popover");
    await wait(pop+"?.innerText.includes('Cursor (Grok Build)')");
    if(stale)await wait(pop+"?.innerText.includes('Stale · 0% used') && !"+pop+".innerText.includes('100%')");
    else if(!before)await wait(pop+"?.innerText.includes('Shared weekly')");
    await shot(name+"-toolbar");
    await run("Array.from("+pop+".querySelectorAll('button')).find(b=>b.textContent.includes('View Cursor usage')).click()");
    const panel=q(".usage-reading");
    if(stale)await wait(panel+"?.innerText.includes('Stale · 0% used') && !"+panel+".innerText.includes('100%')");
    else await wait(panel+"?.innerText.includes('75% remaining') && "+panel+".innerText.includes('Shared weekly')");
    if(stale && await run(panel+".querySelectorAll('[role=progressbar],progress').length"))throw Error("Historical usage has a meter");
    if(stale||process.env.UI_PREVIEW_CURSOR==="fresh"){
      await wait(panel+"?.innerText.includes('Grok Bot cache') && document.body.innerText.includes('Third-party model credits')");
      if(await run("document.documentElement.scrollWidth>window.innerWidth+1"))throw Error("Usage overflow");
    }
    await shot(name+"-usage");
    if(stale && width===1280 && theme==="light"){
      process.send("cursor-updated");
      await wait(panel+"?.innerText.includes('99% remaining') && "+panel+".innerText.includes('1% used')");
      await shot(name+"-updated");
      process.send("cursor-old");
      await wait(panel+"?.innerText.includes('Stale · 0% used') && !"+panel+".innerText.includes('100% remaining')");
    }
    if(stale){
      await run(q(".manage-back")+".click()");
      const allowance="Array.from(document.querySelectorAll('.usage-workspace button, .usage-workspace label')).find(b=>b.textContent.trim()==='Allowances')";
      await wait("!!"+allowance);
      await run(allowance+".click()");
      const summary=q(".usage-workspace .limits summary");
      await wait(summary+"?.innerText.includes('Other Grok accounts')");
      if(label!=="baseline")await wait(summary+"?.innerText.includes('CLI renewal pending · Bot stale')");
      await run(summary+".scrollIntoView({block:'center'})");
      await shot(name+"-allowances");
      await run(summary+".click()");
      await run(summary+".scrollIntoView({block:'start'})");
      if(await run("document.documentElement.scrollWidth>window.innerWidth+1"))throw Error("Allowance overflow");
      await shot(name+"-expanded");
      if(label!=="baseline" && width===610){
        const rows="Array.from(document.querySelectorAll('.usage-workspace .limits-agent')).filter(e=>/Cursor|SuperGrok/.test(e.querySelector('strong')?.textContent))";
        await wait(rows+".length===2 && "+rows+".every(e=>e.innerText.includes('Stale · 0% used') && !e.querySelector('[role=progressbar],progress'))");
        process.send("cursor-updated");
        await wait(rows+".every(e=>e.innerText.includes('99% remaining')) && "+summary+".innerText.includes('CLI renewal pending') && !"+summary+".innerText.includes('Bot stale')");
        await shot(name+"-refreshed");
        process.send("cursor-old");
        await wait(summary+".innerText.includes('Bot stale')");
      }
    }
    await w.loadURL(process.env.UI_PREVIEW_ORIGIN+"/strip.html");
    await wait(hud+"?.title.includes('"+(before||stale?"allowance unavailable":"75% left")+"')");
    await run(hud+".click()");
    await wait(q(".hud-detail")+"?.innerText.includes('"+(stale?"Stale · 0% used":before?"Unavailable":"75% left")+"')");
    if(stale)await wait(q(".hud-detail")+"?.innerText.includes('Stale · 0% used') && !"+q(".hud-detail")+".innerText.includes('100%')");
    else if(!before)await wait(q(".hud-detail")+".innerText.includes('Resets')");
    await shot(name+"-hud");
    if(stale && width===940){
      process.send("cursor-updated");
      await wait(hud+"?.title.includes('99% left') && "+q(".hud-detail")+"?.innerText.includes('99% left')");
      await shot(name+"-updated-hud");
    }
    console.log("Cursor comparison passed",name);
  }
};
