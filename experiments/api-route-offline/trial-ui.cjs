// The supervised host never loads this driver. A disposable UI check has
// no native confirmation path and its only transport is a local Models stub.
const {mkdirSync, writeFileSync}=require("node:fs");
const {join}=require("node:path");
module.exports=async({win,run,delay})=>{
  const out="dist/claude-trial";
  mkdirSync(out,{recursive:true});
  const input='document.querySelector(\'[data-profile="claude-agent"] input[type=password]\')';
  const button=label=>`[...document.querySelectorAll('[data-profile="claude-agent"] button')].find(b=>b.textContent===${JSON.stringify(label)})`;
  async function until(expr){
    for(let i=0;i<120;i++){
      if(await run("Boolean("+expr+")"))return;
      await delay(100);
    }
    throw Error("Missing supervised UI control");
  }
  const unresolved=await run("window.claudeTrial.read().then(v=>v.trial.used)");
  if(unresolved) await until("document.body.innerText.includes('Usage unverified')");
  else await until(input);
  for(const [theme,width] of [["light",1100],["dark",600]]){
    win.setSize(width,860);
    await run(`document.documentElement.setAttribute("data-theme","${theme}");void 0`);
    await delay(500);
    const png=await win.webContents.capturePage();
    writeFileSync(join(out,(unresolved?"pending-":"")+theme+".png"),png.toPNG());
  }
  if(unresolved){
    if(!await run(`document.body.innerText.includes("Budget on hold") && document.querySelector('[aria-label="Estimated token cost in USD against the stop threshold"]')?.getAttribute("aria-valuenow")==="0"`)) throw Error("A hold must not increase the token cost bar");
    if(!await run(`document.body.innerText.includes("Pending") && document.body.innerText.includes("$0.04") && !${button("Send paid greeting")} && !${input}`)) throw Error("Unverified usage must stay reserved");
    console.log("Unverified usage stays pending with no send control after restart.");
    return;
  }
  const fill = (target,value)=>run(`(()=>{const e=${target}; Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(e,${JSON.stringify(value)});e.dispatchEvent(new Event("input",{bubbles:true}));})()`);
  if(!await run(`${input}.placeholder==="sk-ant-…"`))throw Error("Unexpected key placeholder");
  const key="sk-ant-synthetic-LOCAL-TEST-ONLY-000000000";
  await fill(input,key);
  await until("!"+button("Check and save key")+"?.disabled");
  await run(button("Check and save key")+".click()");
  await until("document.body.innerText.includes('(400)')");
  if(!await run(`${input}.value==="" && !document.body.innerText.includes("masked-error-sentinel") && !${button("Send paid greeting")}`)) throw Error("Unsafe failed check");
  await delay(300);
  writeFileSync(join(out,"rejected.png"),(await win.webContents.capturePage()).toPNG());
  await fill('document.querySelector(\'[data-profile="claude-agent"] input[placeholder^="wrkspc_"]\')',"wrkspc_Synthetic01");
  await fill(input,key);
  await until("!"+button("Check and save key")+"?.disabled");
  await run(button("Check and save key")+".click()");
  await until(button("Send paid greeting"));
  if(!await run("document.body.innerText.includes('wrkspc_Synthetic01') && !document.body.innerText.includes('(400)')")) throw Error("Workspace not bound");
  if(!(await run(`${input}.value==="" && !document.body.innerText.includes("LOCAL-TEST")`)))throw Error("Input was not cleared");
  await delay(300);
  writeFileSync(join(out,"checked.png"),(await win.webContents.capturePage()).toPNG());
  console.log("Masked input, saved state and explicit send control passed.");
};
