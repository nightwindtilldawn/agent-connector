// node experiments/initiative-decisions/run.mjs [path to an installed Electron executable]
import {mkdtempSync,mkdirSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {randomBytes} from "node:crypto";
import {spawn} from "node:child_process";
import assert from "node:assert/strict";
import {freePort} from "../../test/workbench-client.ts";
import {appBearer,pairingLink} from "../../app/engine.mjs";

const home=mkdtempSync(join(tmpdir(),"ac-decisions-"));
for(const name of ["CLAUDE_CONFIG_DIR","CODEX_HOME","GROK_HOME","GROK_BOT_DIR","DSH_HOME","AGENT_CONNECTOR_DATA"])process.env[name]=join(home,name);
process.env.AGENT_CONNECTOR_NO_CODEX_TRUST="1";
const {setup}=await import("../../test/initiative-fixture.ts");
const {Engine}=await import("../../src/engine.ts");
const {Requests}=await import("../../src/requests.ts");
const {Integrations}=await import("../../src/messaging/integration.ts");
const {startServer}=await import("../../src/server.ts");
const {ws,db,intake,create,caller,submit}=setup();
create("Integration work");
const first=caller("session-01"),second=caller("session-02");
await submit(first,await first.discover("Review activity indicators"));
await submit(second,await second.discover("Workbench navigation"));
const port=await freePort(), instance=randomBytes(16).toString("hex"), key=randomBytes(32).toString("hex");
const dataDir=join(home,"data");mkdirSync(dataDir);
const engine=new Engine(db,[]);
const server=startServer({db,port,dataDir,webDir:resolve("dist/web"),integrations:new Integrations(),engine,requests:new Requests(),workbenchKey:key,instance,workstreams:ws,initiativeIntake:intake});
await new Promise(ok=>server.once("listening",ok));
try{
const endpoint="http://127.0.0.1:"+port+"/api/v1/workbench/workstreams/initiative";
for(const headers of [{},{"x-agent-key":"fixture"},{"x-hook-key":"fixture"}]){
const res=await fetch(endpoint,{method:"POST",headers,body:"{}"});
assert.equal(res.status,401);
assert.equal((await fetch(endpoint,{headers})).status,401);
assert.equal((await fetch(endpoint+"/settings",{method:"POST",headers,body:"{}"})).status,401);
}
const owner={authorization:"Bearer "+appBearer(key,{pid:process.pid,instance})};
const view=await fetch(endpoint,{headers:owner});
assert.equal(view.status,200);
assert.equal((await view.json()).items.length,2);
const w1=await fetch(endpoint.replace("/initiative",""),{headers:owner});
assert.deepEqual(await w1.json(),ws.snapshot());
console.log("PASS only owner credentials can reach the decision surface");
const links=await Promise.all([1,2].map(()=>pairingLink({port,pid:process.pid,instance},key)));
const child=spawn(process.argv[2]??resolve("node_modules/electron/dist/electron.exe"),[join(import.meta.dirname,"page.cjs")],{windowsHide:true,stdio:["ignore","inherit","inherit","ipc"]});
child.send({links,home});
const code=await new Promise((ok,fail)=>{child.on("exit",ok); child.on("error",fail)});
assert.equal(code,0);
assert.equal(db.prepare("SELECT count(*) n FROM initiative_associations WHERE ended='detached'").get().n,1);
assert.equal(db.prepare("SELECT count(*) n FROM initiative_proposals WHERE state='declined'").get().n,1);
assert.equal(db.prepare("SELECT count(*) n FROM initiative_suppression WHERE suppressed=1").get().n,2);
assert.equal(db.prepare("SELECT mode FROM initiative_roots").get().mode,"off");
assert.equal(db.prepare("SELECT count(*) n FROM agent_pair_approvals").get().n,0);
console.log("PASS receipt history, two independent suppressions, no consent changes");
}finally{server.close();server.closeAllConnections();db.close()}
