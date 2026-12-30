// Rehearse the real Settings hierarchy with capture.mjs's disposable synthetic engine.
const assert=require("node:assert/strict");
module.exports=async({run,wait,shot,sleep,w,label})=>{
 const web=w.webContents;
 web.debugger.attach("1.3");
 await web.debugger.sendCommand("Emulation.setFocusEmulationEnabled",{enabled:true});
 const key=async(keyCode,modifiers=[])=>{
 for(const type of ["keyDown","keyUp"])web.sendInputEvent({type,keyCode,modifiers});await sleep(120)
 };
 const click=async s=>run("document.querySelector("+JSON.stringify(s)+").click();void 0");
 const find=async text=>{
 await key("K",["control"]);await wait("document.activeElement.matches('.settings-directory input')","search field");
 await web.insertText(text);await sleep(220);await key("Return");
 };
 for(const [theme,width,z] of [["light",1240,1],["dark",1240,1],["light",640,2],["dark",640,2]]){
 w.setContentSize(width,970);web.setZoomFactor(z);
 await run("localStorage.setItem('theme','"+theme+"');location.replace('/');void 0");
 await sleep(750);await wait("document.querySelector('[aria-label=Settings]')","settings trigger");
 await click("[aria-label=Settings]");
 await wait("document.querySelector('#main-notifications')","notifications");
 await find("waiting strip");
 await wait("document.querySelector('.settings[data-section=notifications]')","navigate to notifications");
 await run("document.querySelector('#main-notifications').scrollIntoView();void 0");
 await shot(label+"-"+theme+"-"+z+"x");
 if(label==="before")continue;
 const peers=await run("Array.from(document.querySelectorAll('.notification-previews .ui-choice'),e=>[e.offsetWidth,e.offsetHeight,e.scrollWidth,e.clientWidth])");
 assert.equal(peers.length,2);
 for(const i of [0,1])assert.ok(Math.abs(peers[0][i]-peers[1][i])<=1);
 assert.ok(peers.every(x=>x[2]<=x[3]+1));
 await run("document.querySelector('.notification-previews .ui-choice').focus();void 0");await key("Right");
 await wait("document.querySelector('.notification-previews .ui-choice:last-child').ariaChecked==='true'","select HUD");
 await find("Dock layout");
 await wait("document.activeElement.closest('.ui-row')?.querySelector('#set-hud-orientation')","reveal dock layout");
 await shot("dock-"+theme+"-"+z+"x");
 await click(".manage-back");
 await wait("document.activeElement.closest('.notification-previews')","Back restores style focus");
 await find("Privacy mode");
 await wait("document.activeElement.closest('.ui-row')?.querySelector('#set-strip-privacy')","reveal privacy");
 await key("Space");await sleep(120);
 await click("#set-strip-reset button");
 await wait("document.querySelector('dialog[open] .ui-confirm, .ui-confirm, .notification-reset [role=alertdialog]')","reset confirmation");
 await key("Escape");
 assert.equal(await run("JSON.parse(localStorage.getItem('agent-connector.strip')).privacy"),true);
 await run("localStorage.removeItem('agent-connector.strip');void 0");
 console.log("PASS",theme,width,z,peers)
 }
};
