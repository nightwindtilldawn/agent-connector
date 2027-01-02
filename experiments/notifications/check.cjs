// Electron, offscreen. Run against only the local synthetic preview.
const {app,BrowserWindow}=require("electron");
const fs=require("node:fs");
const path=require("node:path");
const assert=require("node:assert/strict");
const out=path.resolve("dist/evidence/notifications");
const log=path.join(out,"results.log");
fs.writeFileSync(log,"");
console.log=console.error=(...args)=>fs.appendFileSync(log,args.join(" ")+"\n");
const temp=fs.mkdtempSync(path.join(app.getPath("temp"),"notifications-"));
app.setPath("userData",temp);
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
app.whenReady().then(async()=>{
 const win=new BrowserWindow({width:1150,height:860,show:false,useContentSize:true,webPreferences:{offscreen:true,backgroundThrottling:false,contextIsolation:true,sandbox:true,nodeIntegration:false}});
 const w=win.webContents;
 w.on("console-message",(_,details)=>{if(details.level==="error")console.log(details.message.slice(0,200))});
 const js=code=>w.executeJavaScript(code);
 const rect=sel=>js(`(()=>{const el=document.querySelector('${sel}');if(!el)throw Error('Missing ${sel}');const {x,y,width,height}=el.getBoundingClientRect();return {x:Math.floor(x),y:Math.floor(y),width:Math.ceil(width),height:Math.ceil(height)}})()`);
 async function capture(file,sel=".notification-panel"){
 w.invalidate();await wait(230);
 const bounds=await rect(sel);
 const scale=w.getZoomFactor();
 const img=await w.capturePage({x:Math.max(0,Math.floor(bounds.x*scale)),y:Math.max(0,Math.floor(bounds.y*scale)),width:Math.ceil(bounds.width*scale),height:Math.ceil(bounds.height*scale)});
 assert.ok(!img.isEmpty());fs.writeFileSync(path.join(out,file+".png"),img.toPNG());
 console.log(file,bounds.width,bounds.height);
 }
 const run=async(code,ms=110)=>{await js("void ("+code+")");await wait(ms)};
 const tap=sel=>run(`document.querySelector('${sel}').click()`);
 const checks=async(code)=>assert.ok(await js(code),code);
 await win.loadFile(path.join(out,"demo.html"));
 await wait(350);
 await checks("rehearse.connections===1 && window.stripFirst==='codex:sample-0'");
 for(const t of ["light","dark"]){
 await run(`rehearse.theme('${t}')`);
 console.log("theme",t,await js("[localStorage.getItem('theme'),document.documentElement.dataset.theme,getComputedStyle(document.querySelector('.notification-panel')).backgroundColor]"));
 await capture("traditional-"+t);
 await capture("settings-"+t,".demo-settings");
 await tap(".notification-previews [role=radio]:last-of-type");
 await capture("hud-"+t);
 await checks("!!document.querySelector('.hud-agent[data-provider=grok]')");
 await run(`rehearse.show(1),rehearse.prefs({agents:'all'}),
   rehearse.data.sessions.push({agent:'grok-bot',key:'grok-bot:old',state:'closed'}),
   rehearse.data.quotas.push({agent:'grok-bot',source:'fixture',observedAt:null,windows:[],error:'offline'}),rehearse.change()`,500);
 await checks("!document.querySelector('.hud-agent:is([data-provider=grok],[data-provider=grok-bot])')");
 await checks("document.querySelectorAll('.hud-agent[data-provider=grok-acp]').length===1");
 await capture("cursor-"+t);
 await run("rehearse.prefs({agents:'active'}),rehearse.show(3)",500);
 await tap(".hud-bell");await capture("bell-"+t);
 await tap(".hud-agent");await capture("detail-"+t);
 await checks("document.querySelector('.hud-group').textContent==='Needs you · 2' && document.querySelectorAll('.hud-detail .notify-attention').length===2");
 await checks("document.querySelector('.notify-allowances').textContent.split('66%').length===2");
 await checks("!document.querySelector('.notify-line:has(.notify-icon)').hasAttribute('data-waiting')");
 // Compare the same row under each target, including the reminder action.
 w.debugger.attach("1.3");
 for (const [target,file] of [[".notify-row","open"],[".notify-icon","dismiss"]]) {
   const b=await rect(".hud-detail .notify-line:has(.notify-icon) "+target);
   await w.debugger.sendCommand("Input.dispatchMouseEvent",{type:"mouseMoved",x:b.x+b.width/2,y:b.y+b.height/2});
   await wait(200);
   await checks("getComputedStyle(document.querySelector('.hud-detail .notify-line:has(.notify-icon)')).backgroundColor!=='rgba(0, 0, 0, 0)'");
   await capture("row-"+file+"-"+t,".hud-detail");
 }
 await w.debugger.sendCommand("Input.dispatchMouseEvent",{type:"mouseMoved",x:2,y:2});
 w.debugger.detach();
 await run("rehearse.prefs({orientation:'vertical'})");
 await capture("vertical-"+t);
 // Switch while the detail heading still has focus. Unmounting it can skip blur.
 await checks("document.activeElement.matches('.hud-detail h2') && rehearse.layout.stable");
 await run("rehearse.prefs({style:'traditional',orientation:'horizontal'})");
 await checks("!rehearse.layout.stable");
 }
 await run("rehearse.theme('light')");
 await tap(".notify-remaining");
 await capture("allowances");
 await tap(".notify-peers button"); await capture("working");
 await tap(".notify-peers button:last-child");await capture("finished");
 await tap(".notify-peers button:last-child");
 for(const n of [0,1,5,7,52]){
 await run("rehearse.show("+n+")",450);
 await checks(`rehearse.layout.count===${n} && document.querySelectorAll('.notify-row').length===${Math.min(n,5)}`);
 if(!n){await checks("!document.querySelector('.notification-panel')");continue}
 await capture("rows-"+n);
 if(n>5){await tap(".notify-more");await checks("document.querySelectorAll('.notify-row').length==="+n);await tap(".notify-more")}
 }
 await tap(".notify-icon");await capture("compact");
 await tap(".notify-expand");
 await run("rehearse.prefs({privacy:true})");
 await checks("!document.querySelector('#root').innerHTML.match(/Northwind|checklist|archive|sample-0|project plan/i)");
 await capture("private");
 await run("rehearse.prefs({privacy:false,manual:null})");
 // Hidden pages keep activeElement without OS focus. Supply the DOM focus event explicitly.
 await run("document.querySelectorAll('.notify-row')[1].focus(),document.activeElement.dispatchEvent(new FocusEvent('focusin',{bubbles:true}))");
 await checks("rehearse.layout.stable");
 await run("rehearse.data.sessions.shift(),rehearse.data.requests=rehearse.data.requests.filter(r=>r.sessionId!=='sample-0'),rehearse.change()",470);
 await checks("document.activeElement.textContent.includes('Release checklist') && !document.querySelector('.notify-row').textContent.includes('Review')");
 console.log("vacant",await js("[document.hasFocus(),rehearse.layout.stable,document.querySelector('.notify-row').textContent,rehearse.opens]"));await tap(".notify-row");await checks("!rehearse.opens.length");
 await tap(".notify-row:not([aria-disabled])");await checks("rehearse.opens.join()==='codex:sample-1'");
 await run("document.activeElement.dispatchEvent(new FocusEvent('focusout',{bubbles:true})),document.activeElement.blur(),rehearse.show(5)",470);
 await run("document.querySelector('.notify-row').dispatchEvent(new PointerEvent('pointerover',{bubbles:true}))");
 await checks("rehearse.layout.stable");
 await run("rehearse.data.sessions[0].state='idle',rehearse.data.requests=rehearse.data.requests.filter(r=>r.sessionId!=='sample-0'),rehearse.data.sessions.push({...rehearse.data.sessions[0],key:'codex:next',sessionId:'next',title:'New arrival',state:'waiting'}),rehearse.change()",470);
 console.log("overflow",await js("document.querySelector('.notify-more')?.textContent"));await checks("document.querySelector('.notify-more').textContent==='Show 1 more'");
 await tap(".notify-more");
 await checks("document.querySelector('.notify-rows').textContent.includes('New arrival')");
 await run("rehearse.disconnect()");
 await run("rehearse.show(1),rehearse.reconnect()",400);
 await run("document.querySelector('.notify-row').dispatchEvent(new PointerEvent('pointerover',{bubbles:true}))");
 await run("rehearse.data.sessions[0].key='codex:replacement',rehearse.data.sessions[0].title='Replacement',rehearse.data.requests=[],rehearse.change()",450);
 await checks("document.querySelector('.notify-more').textContent==='Show 1 more'");
 await tap(".notify-more");
 await checks("document.querySelector('.notify-rows').textContent.includes('Replacement')");
 await run("rehearse.disconnect()");
 await run("rehearse.show(3),rehearse.reconnect()",380);
 await run("document.querySelector('.notify-peers button').dispatchEvent(new PointerEvent('pointerover',{bubbles:true}))");
 const top=await js("document.querySelector('.notify-peers').offsetTop");
 await run("rehearse.data.sessions[3].state='waiting',rehearse.change()",470);
 assert.equal(await js("document.querySelector('.notify-peers').offsetTop"),top);
 await checks("document.querySelector('.notify-more').textContent==='Show 1 more'");
 await run("rehearse.disconnect()");
 await checks("!window.stripFirst && !document.querySelector('.notification-panel')");
 await run("rehearse.reconnect()",380);
 await checks("window.stripFirst && rehearse.connections===1");
 await run("rehearse.show(3)",450);
 await run("rehearse.data.sessions[3].title='Check what else can run simultaneously without interrupting the current session or changing its limits',rehearse.change()",470);
 await run("rehearse.prefs({style:'hud',orientation:'horizontal'}),rehearse.send('observed','demo',0,3)",510);
 await capture("flight");
 await run("rehearse.send('queued','second',0,1),rehearse.send('failed','third',0,2)");
 await tap(".hud-agent");await capture("messages");
 await checks("rehearse.layout.count===3 && rehearse.connections===1");
 await checks("document.querySelectorAll('.hud-exchange').length===3 && document.querySelectorAll('.hud-endpoint').length===6");
 await checks("document.querySelector('.hud-recent').textContent.includes('Failed') && !document.querySelector('.hud-recent').textContent.includes('→')");
 await run("document.querySelector('.hud-recent').scrollIntoView({block:'end'})");
 await capture("activity-breakdown",".hud-detail");
 await tap(".hud-exchange button");
 await checks("document.querySelector('.hud-exchange button').getAttribute('aria-expanded')==='true'");
 await run("document.querySelector('.hud-recent').scrollIntoView({block:'end'})");
 await capture("names-expanded",".hud-detail");
 await run("rehearse.prefs({style:'traditional'})");await run("rehearse.prefs({style:'hud',privacy:true,orientation:'horizontal'})");
 await tap(".hud-agent");
 await checks("!document.querySelector('#root').innerHTML.match(/Northwind|checklist|archive|sample-0|project plan/i)");
 await checks("!document.querySelector('#root').innerHTML.includes('simultaneously')");
 await run("rehearse.prefs({style:'traditional',privacy:false})");
 await run("rehearse.show(52)",480);
 await run("rehearse.prefs({style:'hud'})",240);
 await tap('.hud-agent[data-provider=deepseek]');
 await checks("document.querySelectorAll('.hud-detail .notify-attention').length===10 && document.querySelector('.hud-group').textContent==='Needs you · 10'");
 await checks("document.querySelector('.hud-detail .notify-attention').textContent==='Question'");
 await capture("many-questions",".hud-detail");
 await tap('.hud-agent[data-provider=unknown]');
 await checks("document.querySelectorAll('.hud-detail .notify-attention').length===10");
 await run("rehearse.show(3)",490);
 await run("rehearse.prefs({style:'traditional'})");
 const dock=key=>run(`document.querySelector('[data-strip-grip]').dispatchEvent(new KeyboardEvent('keydown',{key:'Arrow${key}',bubbles:true}))`,240);
 win.setContentSize(1480,860);
 await dock("Up");
 await checks("rehearse.layout.renderedEdge==='top'");
 for(const t of ["light","dark"]){
 await run(`rehearse.theme('${t}')`);
 await checks("new Set(Array.from(document.querySelectorAll('.notify-row'),e=>e.offsetTop)).size===1 && document.querySelectorAll('.notify-row').length===3");
 await capture("horizontal-"+t);
 }
 await dock("Right");
 await checks("rehearse.layout.renderedEdge==='right' && !document.querySelector('.notification-panel').dataset.horizontal");
 for(const t of ["light","dark"]){
 await run(`rehearse.theme('${t}')`);
 for(const z of [1,2]){
 win.setContentSize(320*z,880*z);w.setZoomFactor(z);
 await wait(300);
 await run("rehearse.resize()");
 await checks("document.body.scrollWidth<=innerWidth+1");
 await checks("(()=>{const [a,b]=Array.from(document.querySelectorAll('.notification-previews .ui-choice'),e=>e.getBoundingClientRect());return Math.abs(a.width-b.width)<=1 && Math.abs(a.height-b.height)<=1})()");
 await capture("narrow-"+t+"-"+z,".demo-stage");
 await dock("Up");
 await checks("document.body.scrollWidth<=innerWidth+1 && document.querySelector('.notification-panel').scrollWidth<=document.querySelector('.notification-panel').clientWidth+1");
 await capture("wrap-"+t+"-"+z);
 await dock("Right");
 await run("document.querySelector('.demo-settings').scrollIntoView({block:'start'})");
 await capture("preferences-"+t+"-"+z,".demo-settings");
 await run("window.scrollTo(0,0)");
 }
 }
 w.setZoomFactor(1);win.setContentSize(1150,860);
 await wait(320);
 await run("rehearse.show(3)",470);
 w.debugger.attach("1.3");
 await w.debugger.sendCommand("Emulation.setEmulatedMedia",{features:[{name:"forced-colors",value:"active"},{name:"prefers-reduced-motion",value:"reduce"}]});
 await checks("matchMedia('(forced-colors: active)').matches && matchMedia('(prefers-reduced-motion: reduce)').matches");
 await capture("contrast-strip");
 await capture("contrast-settings",".demo-settings");
 await run("rehearse.prefs({style:'hud'}),rehearse.send('observed','reduce')");
 await checks("!document.querySelector('.hud-flights') || getComputedStyle(document.querySelector('.hud-flights')).display==='none'");
 await capture("contrast-hud");
 w.debugger.detach();
 console.log("Synthetic interaction checks passed");
 win.destroy();
}).then(()=>app.quit()).catch(e=>{console.error(e);app.exit(1)});
app.on("quit",()=>{try{fs.rmSync(temp,{recursive:true,force:true,maxRetries:3})}catch{}});
