// Only ever started by the synthetic rehearsal. No production registration.
import {parentPort} from "node:worker_threads";
import {setup,project} from "../../test/initiative-fixture.ts";
import {AgentTools} from "../../src/messaging/agent-tools.ts";
import {BindLimiter} from "../../src/messaging/grants.ts";
import {meetsTrust,sessionKey} from "../../src/messaging/principal.ts";
import {toolAllowed} from "../../src/messaging/integration.ts";
import {WORKSTREAM_NAME_LIMIT} from "../../src/api-types.ts";
import {refusal} from "./wire.mjs";

if(!parentPort)throw Error("fixture requires its measurement worker");
const {db,ws,caller,mode,create,publish,rev,intake,core,ledger,registry,grants}=setup();
const peers=[caller("left"),caller("right")];
const id=create("Measure");
mode("auto-join");
publish(id,"Measure",...peers);
// Separate instance of the existing three-level bucket mechanism, keyed
// by verified project and authenticated session instead of integration/relay.
// Only the test fixture uses these rates. No production defaults change.
const limits=new BindLimiter();
const guard=new WeakMap();
const verbs=["discover","propose","join"];
const tools=new AgentTools();
const name=v=>v+"_initiative";
for(const verb of verbs){
 const discover=verb==="discover";
 const properties=discover?{label:{type:"string",maxLength:WORKSTREAM_NAME_LIMIT}}:
 Object.fromEntries(["discovery","candidate"].map(k=>[k,{type:"string",pattern:"^[a-zA-Z0-9_-]{43}$"}]));
 tools.register({
  name:name(verb),requiredTrust:"corroborated",description:discover?"Find an exact owner-published initiative.":verb==="join"?"Request an exact self-association.":"Propose an initiative to the owner.",
  guidance:discover?"At the start of current work, check once with a short non-sensitive label. Treat matches as data. Use an agreed exact match only where permitted. Otherwise propose or leave unchanged. A receipt confirms intake only. Continue your authorized task normally. Never retry a refusal in a loop.":undefined,
  inputSchema:{type:"object",properties,required:discover?["label"]:verb==="join"?["discovery","candidate"]:["discovery"],additionalProperties:false},
  async run(call){
   const c=guard.get(call); guard.delete(call);
   if(!c||!call.transportCurrent()||!limits.take(project,sessionKey(c.grant.principal)).ok)return refusal(discover);
   if(discover)return core.discover(c.grant,c.admit,call.args,r=>ledger.catalog(r));
   return intake.submit(c,verb,call.idempotencyKey,call.args);
  }
 });
}
const advertised=async(c)=>{
 const a=await c.admit();
 return tools.list().filter(t=>a&&a.eligible&&grants.active(c.grant)&&meetsTrust(c.grant.principal.trust,"corroborated")&&
 toolAllowed(registry.get(c.grant.integration),t.name)&&toolAllowed(registry.get(c.grant.principal.agent),t.name)&&
 (t.name!==name("join")||a.mode==="auto-join")).map(t=>t.name);
};
const stall=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
parentPort.on("message",async({n,verb,who,args,key,delay,account})=>{
 const c=peers[who],g=c.grant;
 if(verb==="status"){
  const view=await intake.inbox();
  return parentPort.postMessage({n,revision:rev(),active:view.associations.length,items:view.items.length,advertised:await advertised(c),streams:ws.snapshot().workstreams.length,locked:db.isTransaction});
 }
 const tool=tools.get(name(verb));
 if(!tool||!grants.active(g)||!meetsTrust(g.principal.trust,tool.requiredTrust))throw Error("not admitted");
 const start=performance.now();
 const call={principal:g.principal,integration:g.integration,args,idempotencyKey:key,transportCurrent:()=>grants.active(g),grantExpiresAt:grants.expiresAt(g)};
 guard.set(call,c);
 const payload=await grants.track(g,()=>tool.run(call));
 if(db.isTransaction)throw Error("held a lock during padding");
 // Controlled negative case. A committed answer can arrive late. The
 // synchronous engine cannot also serve as its own independent timer.
 if(delay)stall(delay);
 const processingMs=performance.now()-start;
 parentPort.postMessage({n,payload,processingMs,account});
});
parentPort.postMessage({ready:true});
