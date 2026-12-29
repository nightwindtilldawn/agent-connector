// UI_PREVIEW_SEARCH=1 node experiments/ui-components/capture.mjs --agents-only --label before|after --out <folder>
const assert = require("node:assert/strict");

module.exports = async ({w,run,wait,shot,sleep,label})=>{
  w.webContents.debugger.attach("1.3");
  await w.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled",{enabled:true});
  const before=label==="before", q=s=>"document.querySelector("+JSON.stringify(s)+")";
  const key=(keyCode,modifiers=[])=>{for(const type of ["keyDown","keyUp"])w.webContents.sendInputEvent({type,keyCode,modifiers})};
  const directory=q(".settings-directory"),input=q(".settings-directory input"),row=q(".settings-directory .ui-nav-row");
  for(const [theme,width,zoom] of [["light",1280,1],["dark",1280,1],["dark",570,1],["light",640,2]]) {
    const id=theme+"-"+width+"-"+zoom+"x";
    w.setSize(width,960);w.webContents.setZoomFactor(zoom);
    await run('localStorage.setItem("theme","'+theme+'");location.replace("/");void 0');
    await sleep(620);
    const settings=q('[aria-label=Settings]');
    await wait(settings);
    await run(settings+".click();void 0");
    await wait(q('.settings-browse'));
    await run(`window.writes=[];window.original=window.fetch.bind(window);window.fetch=(url,opts)=>{
      if((opts?.method??"GET")!=="GET" && /billing|quotas|launchers|hooks|setup|messaging|claude-agent/.test(String(url))) {writes.push(String(url));throw Error("unexpected write")};
      if(window.host && String(url).includes("/workbench/claude-agent"))return Response.json(window.host);
      return original(url,opts)
    };void 0`);
    const search=async query=>{
      if(!await run(directory+"?.closest('dialog')?.open")){ key("K",["control"]);await wait("document.activeElement==="+input,"focus on open"); }
      await run(input+".select();void 0");
      await w.webContents.insertText(query);
      await wait(input+".value==="+JSON.stringify(query));await sleep(130);
    };
    const snap=async name=>{
      const over=await run("Array.from(document.querySelectorAll('.settings-directory,.settings-directory .ui-nav-row,.ui-dialog[open],.ui-dialog-body,.settings-panel')).filter(e=>e.clientWidth&&e.scrollWidth>e.clientWidth+1).map(e=>e.className)");
      if(!before)assert.deepEqual(over,[],name);
      await shot(label+"-"+name+"-"+id);
      console.log(id,name,over);
    };
    await search("Claude");
    await snap("provider");
    await search("Anthropic API");
    await snap("connection");
    await search("plan limits");
    await snap("limits");
    if(before)continue;
    key("Down");
    await wait("document.activeElement==="+row);
    key("Down");
    await wait("document.activeElement.matches('.ui-nav-row') && document.activeElement!=="+row);
    key("Up");key("Up");await wait("document.activeElement==="+input);
    key("Escape");await wait("!"+directory+"?.closest('dialog')?.open");
    await search("unknown topic");
    await wait(directory+".innerText.includes('No matching settings')");
    await run(directory+".querySelector('button').click()");
    await wait("document.activeElement==="+input+"&& !"+input+".value");
    const enter=async(query,condition)=>{
      await search(query);key("Return");
      await wait(condition,query);console.log("PASS",id,query);
    };
    await enter("Anthropic API","document.activeElement.id==='claude-api-preview'");
    await snap("landing");
    await enter("Claude Agent budget","document.activeElement.id==='claude-api-preview'");
    await enter("Anthropic API billing","document.activeElement.id==='claude-api-preview'");
    await enter("Claude Agent usage","document.activeElement.id==='claude-api-preview'");
    await enter("Claude Code budget","document.activeElement.querySelector('#budget-claude')");
    await enter("DeepSeek budget","document.activeElement.id==='budget-deepseek'&&document.activeElement.innerText.includes('No spending rule')");
    await run(`window.host={available:true,revision:'synthetic',account:'Local rehearsal',enabled:false,ownerPaused:false,discrepancy:false,
      exhausted:false,blocked:false,status:'idle',turns:[],resumable:false,estimatedMicros:0,reportedCents:null,budgetCents:100,reservedCents:0,stopCents:80,requests:0};void 0`);
    await enter("Claude Agent budget","document.activeElement.id==='claude-agent-budget'&&document.activeElement.innerText==='Monitored Budget'");
    await run("window.host=null;void 0");
    await enter("Codex integration details","document.activeElement.matches('[data-profile=codex] .details-open')");
    await enter("Grok Build budget","document.activeElement.querySelector('#budget-grok')");
    await enter("theme","document.activeElement.closest('.ui-row')?.querySelector('#set-appearance')");
    await enter("plan limits","document.querySelector('[aria-label=\"Usage view\"] [aria-checked=true]')?.innerText.includes('Allowances')");
    if(width===1280 && theme==="light"){
      await enter("Usage report","document.querySelector('[aria-label=\"Usage view\"] [aria-checked=true]')?.innerText.includes('Activity')");
      await enter("Pending reservations","document.querySelector('[aria-label=\"Usage view\"] [aria-checked=true]')?.innerText.includes('Budgets')");
      await enter("Default model","document.activeElement.id==='claude-model'");
      await enter("Add integration","document.activeElement.id==='integration-catalog'");
      await enter("Claude approval requests","document.activeElement.closest('.ui-row')?.querySelector('#agent-claude-approvals')");
      await enter("Shared Memory","document.activeElement.id==='memory-sessions'");
      await enter("Session pairs","document.activeElement.id==='settings-title'&&document.activeElement.innerText.includes('Session pairs')");
    }
    assert.deepEqual(await run("window.writes"),[]);
  }
};
