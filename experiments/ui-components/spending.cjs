// No provider, vault or ledger. Use the same desktop boundary as the other
// integration fixtures and exercise the real Settings history and dialog stack.
const assert = require("node:assert/strict");
module.exports=async({run,wait,click,shot,sleep,w,key,theme})=>{
 const now=Date.now();
 const rows=["claude-agent","openai-api","xai-api","deepseek-api","gemini-api"].map((id,i)=>({
   id,limits:i===3?null:{saved:i!==2,monthlyCents:i===2?999999999999:500,taskCents:200,stopPercent:90},
   ledger:i>1?undefined:{month:new Date().toISOString().slice(0,7),estimated:2170000,confirmed:0,counted:i?500:282,reserved:24,blocked:!!i,
   reported:i?null:120,paid:i?null:90,included:i?null:30,
   daily:Array.from({length:30},(_,j)=>({day:new Date(now-j*86400000).toISOString().slice(0,10),micros:(40+(j*19)%54)*1000})),
   recent:Array.from({length:8},(_,j)=>({at:now-3600000*j,disputed:i===1&&j===0,held:j?null:24,confirmed:null,micros:j?125200:null,input:j?2180:null,output:j?609:null}))}
 }));
 await run(`window.rows=${JSON.stringify(rows)};Object.assign(window.agentConnector,{apiSpending:async()=>window.rows,openApiSetup:async id=>{window.action='key'+id;return true},editApiLimits:async id=>{window.action='edit'+id;return true},openApiReporting:async id=>{window.action="report"+id;return true},openApiChat:async id=>{window.action='chat'+id;return true}});localStorage.removeItem('settings.integrations.v1');void 0`);
 const sel=s=>"document.querySelector("+JSON.stringify(s)+")";
 const btn=t=>"[...document.querySelectorAll('button')].find(b=>b.offsetWidth&&b.innerText.trim()==="+JSON.stringify(t)+")";
 const press=async el=>{
   await wait(el);
   await run(el+".scrollIntoView({block:'center'});void 0");
   await sleep(200);
   const [x,y]=await run("(()=>{const r="+el+".getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()");
   for(const type of ["mouseMove","mouseDown","mouseUp"])w.webContents.sendInputEvent({type,x:Math.round(x),y:Math.round(y),button:"left",clickCount:1});
   await sleep(150);
 };
 const snap=async name=>{
   await sleep(230);
   const overflow=await run(`[...document.querySelectorAll('.spend-grid,.spend-grid>*,#settings-panel,.usage-shell,.ui-dialog-body')].filter(e=>e.offsetWidth&&e.scrollWidth>e.clientWidth+2).map(e=>[e.className,e.scrollWidth,e.clientWidth])`);
   await shot(theme+"-"+name);
   assert.deepEqual(overflow,[],name+JSON.stringify(overflow));
 };
 const home=async()=>{await run("document.querySelector('#settings-panel').scrollTop=0");await sleep(200)};
 await click(sel("[aria-label=Settings]"));
 await click(sel("#settings-tab-agents"));
 // Manage must land on the same dashboard as the spending row, never invoke the key editor.
 await wait(sel("#spend-agent-claude-agent"));
 // A standalone API has no integration row to return to after its catalog closes.
 const catalog=sel("#integration-catalog");
 for(const target of ['[data-return="spend-agent-gemini-api-manage"]','#spend-agent-gemini-api']){
   await press(catalog);
   await press(sel("dialog[open] "+target));
   await wait(sel(".spend-banner"));
   assert.ok(await run("document.querySelector('.spend-banner').innerText.includes('Gemini API')"));
   assert.equal(await run("!!document.querySelector('dialog[open]')"),false);
   await press(sel(".manage-back"));
   await wait("document.activeElement==="+catalog);
 }
 await press(sel(".agent-nav [data-agent=codex]"));
 const manage=sel('[data-return="spend-agent-openai-api-manage"]');
 await press(manage);
 await wait(sel(".spend-banner"));
 assert.ok(await run("document.querySelector('.spend-banner').innerText.includes('OpenAI API')"));
 assert.equal(await run("window.action"),undefined);
 assert.ok(await run(btn("Edit limits")+".classList.contains('ui-button--quiet')"));
 await press(btn("Edit limits"));
 await wait("window.action==='editopenai-api'");
 await press(sel(".manage-back"));
 await wait("document.activeElement==="+manage);
 await press(sel(".agent-nav [data-agent=claude]"));
 const entry=sel("#spend-agent-claude-agent");
 await wait(entry);
 await run(entry+".scrollIntoView({block:'center'});void 0");
 await snap("agent");
 await press(entry);
 await wait(sel(".spend-grid"));
 await home();
 await snap("details");
 await press(btn("Edit limits"));
 await wait("window.action==='editclaude-agent'");
 await press(sel(".spend-grid .ui-nav-row:nth-of-type(2)"));
 await wait("window.action==='reportclaude-agent'");
 await press(btn("7D"));
 await press(btn("30D"));
 // The desktop reports a closed editor in both cases. Hold its next read open.
 for(const save of [false,true]){
   await run("window.agentConnector.apiSpending=()=>new Promise(done=>window.resolveRead=()=>done(window.rows));window.agentConnector.editApiLimits=async()=>{await new Promise(done=>setTimeout(done,90));return true};window.resolveRead=null");
   const target=btn("Edit limits");
   await run(target+".focus();"+target+".scrollIntoView({block:'center'});void 0");
   await sleep(220);
   const prior=await run("document.querySelector('#settings-panel').scrollTop");
   key("Enter");
   await wait("!!window.resolveRead");
   const verify=async()=>{
     await wait("document.activeElement.innerText==='Edit limits'");
     assert.equal(await run(btn("30D")+".getAttribute('aria-checked')"),"true");
     assert.equal(await run("document.querySelector('#settings-panel').scrollTop"),prior);
   };
   await verify();
   await run("window.rows[0].limits.monthlyCents="+(save?600:500)+";window.resolveRead();void 0");
   await wait("document.querySelector('#limit-value1').closest('.ui-row').innerText.includes('"+(save?"$6.00":"$5.00")+"')");
   await sleep(150);
   await verify();
 }
 await run("window.agentConnector.apiSpending=async()=>window.rows;window.rows[0].limits.monthlyCents=500;void 0");
 await press(sel("[aria-label='Refresh API spending']"));
 await wait("document.querySelector('#limit-value1').closest('.ui-row').innerText.includes('$5.00')");
 await run("document.querySelector('.spend-plot').scrollIntoView({block:'center'});void 0");await sleep(250);
 const graph=await run("(()=>{const r=document.querySelector('.spend-plot').getBoundingClientRect();return [r.x+r.width/3,r.y+r.height/2]})()");
 w.webContents.sendInputEvent({type:"mouseMove",x:Math.round(graph[0]),y:Math.round(graph[1])});
 await wait("!document.body.innerText.includes('Prompt estimates · UTC')");
 await snap("hover");
 await press(btn("View data"));
 await wait(sel("dialog[open]"));
 await snap("data");
 key("Escape");await sleep(240);
 assert.equal(await run("document.activeElement.innerText"),"View data");
 await press(sel("[aria-labelledby=api-activity] .ui-nav-row"));
 await snap("prompt");
 key("Escape");await sleep(250);
 await press(btn("View 8"));
 await snap("activity");
 await press(sel(".manage-back"));
 await wait("document.activeElement.id==='spend-agent-claude-agent'");
 await press(entry);
 await press(btn("All providers"));
 await wait(sel("#spend-usage-openai-api"));
 await snap("usage");
 await press(sel("#spend-usage-openai-api"));
 await wait(sel(".spend-banner"));
 await snap("exhausted");
 await run("window.rows[1].ledger.ownerPaused=true");
 await press(sel("[aria-label='Refresh API spending']"));
 await wait("document.body.innerText.includes('Paused by owner')");
 await snap("owner-pause");
 await press(sel(".agent-nav [data-agent=grok]"));
 await snap("setup");
 await press(sel(".agent-nav [data-agent=deepseek]"));
 await snap("unconfigured");
 await press(sel(".manage-back"));
 await wait("document.activeElement.id==='spend-usage-openai-api'");
 await click(sel("#api-providers")+".closest('section').querySelector('summary')");
 await press(sel("#spend-usage-gemini-api"));
 await wait(sel(".spend-banner"));
 await snap("other");
 await press(sel(".manage-back"));
 await wait("document.activeElement.id==='spend-usage-gemini-api'");
 await press(sel("#spend-usage-claude-agent"));
 for(const [width,height,zoom] of [[1440,990,1],[1080,890,1.25],[900,800,1.5],[390,810,1],[640,960,2]]){
    w.setSize(width,height);w.webContents.setZoomFactor(zoom);await home();
    await snap(width+"-"+zoom);
    await run("document.querySelector('.spend-plot').scrollIntoView({block:'center'});void 0");
    await snap("chart-"+width);
 }
 w.setSize(1300,900);w.webContents.setZoomFactor(1);await home();
 await run("window.rows[0].ledger='unavailable'");
 await press(sel("[aria-label='Refresh API spending']"));
 await wait("document.body.innerText.includes('Ledger unavailable')");
 await snap("unavailable");
 await press(sel("#settings-tab-usage"));
 await wait(btn("API spending"));await press(btn("API spending"));await wait(sel("#api-providers"));
 await run("localStorage.setItem('settings.integrations.v1',JSON.stringify(['codex','grok']));window.rows[0].ledger=null;window.rows[2].limits.saved=false");
 await press(sel("#spend-usage-openai-api"));
 await wait(sel(".spend-grid"));
 assert.equal(await run("document.querySelectorAll('.agent-nav button').length"),2);
 await press(sel(".agent-nav [data-agent=grok]"));
 w.setSize(640,960);w.webContents.setZoomFactor(2);
 await snap("large-number");
 w.webContents.setZoomFactor(1);w.setSize(1300,900);
 await run("localStorage.removeItem('settings.integrations.v1')");
 console.log("API spending passed",theme);
};
