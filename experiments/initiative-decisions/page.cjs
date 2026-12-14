const {app,BrowserWindow,nativeTheme}=require("electron");
const {join}=require("node:path");
const {mkdtempSync,writeFileSync}=require("node:fs");
const {tmpdir}=require("node:os");
app.setPath("userData",mkdtempSync(join(tmpdir(),"ac-initiative-ui-")));
app.disableHardwareAcceleration();
const wait=ms=>new Promise(ok=>setTimeout(ok,ms));
const input=new Promise(ok=>process.once("message",ok));
const timer=setTimeout(()=>app.exit(1),55000);
async function run(){
 const {links,home}=await input;
 let errors=0;
 const make=async(i,theme)=>{
 nativeTheme.themeSource=theme;
 const web=new BrowserWindow({show:false,width:1260,height:880,webPreferences:{partition:"fixture"+i,sandbox:true,backgroundThrottling:false}}).webContents;
 web.on("console-message",e=>{if(e.level==="error"){errors++;console.log("renderer error",e.message.slice(0,120))}});
 await web.loadURL(links[i]);
 const read=fn=>web.executeJavaScript(fn);
 const click=async text=>{
 for(let i=0;i<60;i++){
 if(await read(`(()=>{const b=[...document.querySelectorAll("button")].find(x=>x.offsetWidth&&!x.disabled&&x.innerText.includes(${JSON.stringify(text)}));if(!b)return false;b.click();return true;})()`)){await wait(180);console.log("PASS",theme,text);return;}
 await wait(80);
 }
 console.log(await read("document.body.innerText.slice(0,820)"));
 throw Error("Missing "+text);
 };
 await click("Initiative decisions");
 await click("Review proposal");
 await wait(300);web.invalidate();await web.capturePage();await wait(300);
 writeFileSync(join(home,theme+".png"),(await web.capturePage()).toPNG());
 return {click,read};
 };
 const one=await make(0,"light"),two=await make(1,"dark");
 await one.click("Approve creation and association");
 await two.click("Approve creation and association");
 if(!(await two.read('document.body.innerText.includes("could not be verified")')))throw Error("Stale window did not refresh");
 console.log("PASS rejected stale decision on second device");
 await one.click("Preview detach");
 await one.click("Detach session");
 await two.click("Review proposal");
 // A detach advanced W1. Refresh a stale preview and check the new scope.
 if(await two.read('document.body.innerText.includes("could not be verified")'))await two.click("Review proposal");
 await two.click("Decline and block");
 if(errors)throw Error("Renderer errors "+errors);
 console.log("PASS zero renderer errors",home);
}
app.whenReady().then(run).then(()=>{clearTimeout(timer);app.exit(0)}).catch(e=>{console.log(e.message);app.exit(1)});
