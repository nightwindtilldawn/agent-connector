// Disposable handoff and deadline falsification, not a service or a qualification runner.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hrtime } from "node:process";
import { constants } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { openDb } from "../../src/db.ts";
import { setup } from "../../test/initiative-fixture.ts";
import { initialize, fence } from "./fence.mjs";

const clock=hrtime.bigint;
const dir=mkdtempSync(join(tmpdir(),"ac-handoff-"));
const stall=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
const tickets=new Map();
let dispatched=0;
const server=createServer((req,res)=>{
  res.writeHead(req.url==="/health"?200:404).end();
});
server.on("upgrade",(request,socket,head)=>{
  const peer=socket.remotePort, handle=tickets.get(peer);
  tickets.delete(peer);
  if(!handle || head.length || socket.remoteAddress!=="127.0.0.1" || request.url!=="/rehearsal" || request.headers.upgrade!=="fixture"){
    socket.destroy();return;
  }
  socket.pause();
  handle(socket);
});
server.listen(0,"127.0.0.1");
await once(server,"listening");
const port=server.address().port;
const root="http://127.0.0.1:"+port;

async function trial(method,scenario){
  const file=join(dir,method+"-"+scenario+"-"+dispatched+".db");
  const db=openDb(file);
  const x=setup(db);
  x.mode("auto-join");
  const actor=x.caller("one");
  const verb=scenario==="discovery"?"discover":scenario==="join"?"join":"propose";
  if(verb==="join")x.publish(x.create("Database"),"Database",actor);
  const args=await actor.discover("Database");
  initialize(db);
  const guard=fence(db);
  const key="synthetic-key";
  const mutate=c=>x.intake.submit(c,verb,key,args);
  const read=()=>x.core.discover(actor.grant,actor.admit,{label:"Database"},r=>x.ledger.catalog(r));
  const job={method,port,discovery:verb==="discover",pauseWriter:scenario==="writer-stall"?1220:0};
  const client=new Worker(new URL("client.mjs",import.meta.url),{workerData:{port}});
  const writer=fork(new URL("writer.mjs",import.meta.url),[],{serialization:"advanced",windowsHide:true,env:{SystemRoot:process.env.SystemRoot}});
  let cancel, reserved, payload, completedAt, clientCode=null, mutations=0;
  const workerExit=once(writer,"exit");
  try{
    const [hi]=await once(client,"message");
    assert.equal(hi.event,"connected");
    const completed=once(client,"message");
    const output=new Promise((resolve,reject)=>{
      writer.once("exit",code=>reject(Error("No writer report, code "+code)));
      writer.on("message",async m=>{
        try {
          if(m.event!=="dispatch"){
            if(m.event==="cancelled"){cancel=true;guard.fail()}
            writer.send({event:"observed"});
            resolve(m);return;
          }
          dispatched++;
          reserved=guard.reserve(m.deadline);
          assert(reserved);
          if(scenario==="engine-stall")stall(1230);
          if(scenario==="near"){
            stall(950);
            while(clock()<m.deadline-5_000_000n) { /* deliver close to the gate */ }
          }
          let paused=false;
          if(scenario==="late-commit"){
            db.setAuthorizer((action,statement)=>{
              if(action===constants.SQLITE_TRANSACTION && statement==="COMMIT" && !paused){
                if(clock()>=m.deadline)return constants.SQLITE_DENY;
                paused=true;
                stall(1200);
              }
              return constants.SQLITE_OK;
            });
          }
          payload=await guard.execute(reserved,()=>job.discovery?read():mutate(actor));
          completedAt=clock();
          if(scenario==="late-commit")assert(paused && completedAt>m.deadline);
          if(scenario==="after-commit")stall(1250);
          if(writer.connected && clock()<m.deadline)writer.send({event:"result",payload});
        }catch(error){reject(error)}
      });
    });
    // The test controller alone pairs this already-connected synthetic peer.
    // No client assertion or externally provided listener grants access.
    tickets.set(hi.peer,socket=>{
      assert(x.grants.active(actor.grant));
      writer.send({...job,peer:hi.peer},socket,{keepOpen:false});
    });
    client.postMessage({abort:scenario==="disconnect"?450:0});
    const [m,[receipt]]=await Promise.all([output,completed]);
    const [exit]=await workerExit;
    assert.equal(exit,0);assert(reserved);
    guard.fail();
    assert.equal(guard.canWrite(),false);
    const raw=Buffer.from(receipt.bytes).toString();
    if(cancel){
      assert.equal(scenario,"disconnect");assert.equal(raw,"");
    }else{
      assert.equal(m.event,"finish");
      assert(m.flushed);
      if (m.before>m.deadline) assert(m.fallback);
      if (method==="armed" && m.ready<m.deadline && m.decision<m.deadline) assert(payload);
      const [header,bytes,...excess]=raw.split("\r\n\r\n");
      assert.equal(excess.length,0);
      assert.equal(Buffer.byteLength(bytes),job.discovery?8192:256);
      assert(header.startsWith("HTTP/1.1 200 OK"));
      assert.equal(m.deadline-m.t0,1000000000n);
      assert(receipt.last>=m.deadline);
      clientCode=JSON.parse(bytes).code;
      if(m.fallback)assert.equal(clientCode,"RETRY___");
      else assert.equal(bytes,payload);
      if(scenario.includes("stall")||scenario==="after-commit"||scenario==="late-commit")assert(m.fallback);
      if(scenario==="late-commit")assert(receipt.last<completedAt);
    }
    mutations=db.prepare("SELECT count(*) n FROM initiative_intake").get().n;
    if(job.discovery||scenario==="engine-stall")assert.equal(mutations,0);
    else if(scenario==="near" && mutations===0){
      assert.equal(JSON.parse(payload).code,"RETRY___");
      assert(m.fallback && !m.ready);
    }
    else{
      assert.equal(mutations,1);
      const prior=JSON.parse(payload);
      assert.equal(prior.code,"RECEIVED");
      if(verb==="join")assert.equal(db.prepare("SELECT count(*) n FROM initiative_associations").get().n,1);
      else assert(x.intake.pending(prior.receipt));
      assert.deepEqual(JSON.parse(await mutate(actor)),prior);
      assert.equal(JSON.parse(await x.intake.submit(actor,verb,key,{...args,discovery:"x".repeat(43)})).code,"CONFLICT");
      assert.equal(JSON.parse(await x.intake.submit(actor,verb,"unseen",args)).code,"RETRY___");
      x.access(false);
      assert.equal(JSON.parse(await mutate(actor)).code,"REFUSED_");
      assert.equal(db.prepare("SELECT count(*) n FROM initiative_intake").get().n,1);
    }
    const fresh=openDb(file);
    assert.equal(fence(fresh,true).canWrite(),false);fresh.close();
    const offset=v=>v===undefined?null:Number(v-m.deadline);
    const status=cancel?"cancelled":m.before>m.deadline?"late":m.after<m.deadline?"early":"inconclusive";
    const record={scenario,method,mutations,status,internalCode:JSON.parse(payload).code,clientCode,...(cancel?{}:{
      domainCompletionNs:offset(completedAt),
      readyNs:offset(m.ready),wakeNs:offset(m.firstWake),decisionNs:offset(m.decision),gateNs:offset(m.observed),beforeNs:offset(m.before),
      afterNs:offset(m.after),finishNs:offset(m.finished),firstNs:offset(receipt.first),lastNs:offset(receipt.last),fallback:m.fallback
    })};
    console.log(JSON.stringify(record));
    return record;
  }finally{
    if(writer.exitCode===null)writer.kill();
    await client.terminate();db.close();
  }
}
const timeout=setTimeout(()=>{console.error("fixture watchdog");process.exit(1)},90000);
try{
  for(const name of ["discover","propose","join","start"])assert.equal((await fetch(root+"/api/v1/agent/tools/"+name+"_initiative",{method:"POST"})).status,404);
  assert.equal(dispatched,0);
  // No private test-side ticket, so negotiation alone grants nothing.
  const ordinary=new Worker(new URL("client.mjs",import.meta.url),{workerData:{port}});
  await once(ordinary,"message");
  const closed=once(ordinary,"message");
  ordinary.postMessage({});
  assert.equal((await closed)[0].bytes.length,0);
  assert.equal(dispatched,0);
  await ordinary.terminate();
  const observations=[];
  for(const method of ["timer","poll","armed"]){
    for(const scenario of ["discovery","propose","join","near","engine-stall","after-commit","late-commit","writer-stall","disconnect"]){
      observations.push(await trial(method,scenario));
      assert.equal((await fetch(root+"/health")).status,200);
    }
  }
  const late=observations.filter(r=>r.status==="late").length;
  console.log("Negative experiment only. Late writes",late,"of",observations.filter(r=>r.clientCode).length,
    "cancelled",observations.filter(r=>r.status==="cancelled").length,
    "fallbacks",observations.filter(r=>r.clientCode==="RETRY___").length);
}finally{clearTimeout(timeout);server.closeAllConnections();server.close()}
