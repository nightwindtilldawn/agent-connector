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
 const img=await w.capturePage(bounds);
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
 await tap(".hud-bell");await capture("bell-"+t);
 await tap(".hud-agent");await capture("detail-"+t);
 await run("rehearse.prefs({orientation:'vertical'})");
 await capture("vertical-"+t);
 await run("rehearse.prefs({style:'traditional',orientation:'horizontal'})");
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
 await run("rehearse.disconnect()");
 await checks("!window.stripFirst && !document.querySelector('.notification-panel')");
 await run("rehearse.reconnect()",380);
 await checks("window.stripFirst && rehearse.connections===1");
 await run("rehearse.show(3)",450);
 await run("rehearse.prefs({style:'hud',orientation:'horizontal'}),rehearse.send('observed','demo',0,3)",510);
 await capture("flight");
 await run("rehearse.send('queued','second',0,1),rehearse.send('failed','third',0,2)");
 await tap(".hud-agent");await capture("messages");
 await checks("rehearse.layout.count===3 && rehearse.connections===1");
 await run("rehearse.prefs({style:'traditional'})");await run("rehearse.prefs({style:'hud',privacy:true})");
 await tap(".hud-agent");
 await checks("!document.querySelector('#root').innerHTML.match(/Northwind|checklist|archive|sample-0|project plan/i)");
 await run("rehearse.prefs({style:'traditional',privacy:false})");
 for(const t of ["light","dark"]){
 await run(`rehearse.theme('${t}')`);
 for(const z of [1,2]){
 win.setContentSize(350*z,920);w.setZoomFactor(z);
 await wait(300);
 await run("rehearse.resize()");
 await checks("document.body.scrollWidth<=innerWidth+1");
 await checks("(()=>{const [a,b]=Array.from(document.querySelectorAll('.notification-previews .ui-choice'),e=>e.getBoundingClientRect());return Math.abs(a.width-b.width)<=1 && Math.abs(a.height-b.height)<=1})()");
 await capture("narrow-"+t+"-"+z,".demo-stage");
 await run("document.querySelector('.demo-settings').scrollIntoView()");
 await capture("preferences-"+t+"-"+z,".demo-settings");
 await run("window.scrollTo(0,0)");
 }
 }
 console.log("Synthetic interaction checks passed");
 win.destroy();
}).then(()=>app.quit()).catch(e=>{console.error(e);app.exit(1)});
app.on("quit",()=>{try{fs.rmSync(temp,{recursive:true,force:true,maxRetries:3})}catch{}});
