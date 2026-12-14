// Small real-time experiment with generated sessions. Not A5 qualification.
import assert from "node:assert/strict";
import {Worker} from "node:worker_threads";
import {once} from "node:events";
import {release} from "./wire.mjs";
import {mkdtempSync,writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
const record=join(mkdtempSync(join(tmpdir(),"ac-timing-")),"synthetic");
const engine=new Worker(new URL("./engine.mjs",import.meta.url));
const pending=new Map();
let next=0;
const fail=setTimeout(()=>{console.error("Incomplete deadline evidence");process.exit(1)},30000);
try{
 const [ready]=await once(engine,"message");
 assert(ready.ready);
 engine.on("message",r=>{const answer=pending.get(r.n);pending.delete(r.n);answer(r)});
 const send=message=>new Promise(resolve=>{
  const n=++next;pending.set(n,resolve);engine.postMessage({...message,n});
 });
 assert(release(send,record).disabled());
 writeFileSync(record,"fixture-ready",{flag:"wx"});
 const relay=release(send,record);
 const status=()=>send({verb:"status",who:0});
 const base=await status();
 assert.deepEqual(base.advertised,["discover_initiative","propose_initiative","join_initiative"]);
 const call=async(verb,who,args,code,key="one",delay=0)=>{
  const {payload,observed}=await relay.run({verb,who,args,key,delay});
  assert(observed.latencyMs>=1000);
  assert.equal(Buffer.byteLength(payload),verb==="discover"?8192:256);
  const body=JSON.parse(payload);
  assert.deepEqual(Object.keys(body),verb==="discover"?["code","discovery","candidates"]:["code","receipt"]);
  assert.match(body.receipt??body.discovery,/^[\w-]{43}$/);
  assert.equal(body.code,code);
  assert.equal(observed.deadlineOverrun,code==="RETRY___");
  if(code!=="RETRY___")assert(observed.processingMs<1000);
  console.log(verb,code,Math.round(observed.latencyMs*100)/100,"ms",observed.deadlineOverrun?"withheld":"received");
  return body;
 };
 const [left,right]=await Promise.all([0,1].map(who=>call("discover",who,{label:"Measure"},"MATCHED_")));
 const op=body=>({discovery:body.discovery,candidate:body.candidates[0].candidate});
 const first=await Promise.all([0,1].map(who=>call("join",who,op(who?right:left),"RECEIVED")));
 const after=await status();
 assert.equal(after.active,1); // strict precondition. Both saw the same W1 revision.
 assert.equal(after.revision,base.revision+2);
 assert.deepEqual(after.advertised,base.advertised);
 assert(!after.locked);
 const [replay]=await Promise.all([
 call("join",0,op(left),"RECEIVED"),call("join",0,op(right),"CONFLICT"),
 call("propose",1,{session:"other"},"REFUSED_"),call("discover",0,{label:"Measure other"},"AMBIG___"),
 call("discover",0,{label:"Elsewhere"},"NO_MATCH")]);
 assert.deepEqual(replay,first[0]);
 assert.equal((await status()).revision,after.revision);
 const miss=await call("discover",1,{label:"Separate"},"NO_MATCH");
 // The owner may have a committed proposal even though the caller only
 // received a transient result. Never dispatch a new request to repair it.
 const previous=next;
 await call("propose",1,{discovery:miss.discovery},"RETRY___","new",1250);
 assert(relay.disabled());
 assert(release(send,record).disabled());
 await call("propose",1,{discovery:miss.discovery},"RETRY___","new");
 assert.equal(next,previous+1);
 assert.equal(relay.late(),1);
 const final=await status();
 assert.equal(final.streams,1);
 assert.equal(final.items,2);
 assert.equal(final.revision,after.revision+1);
 assert.equal(final.active,1);
 console.log("PASS simulated relay withheld late commit, did not redispatch, worker free of locks");
 console.log("INCOMPLETE deliberate overrun, no real provider, direct HTTP deadline or A5 evidence");
}finally{clearTimeout(fail);await engine.terminate()}
