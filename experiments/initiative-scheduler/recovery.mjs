// Process-loss tests for the experimental admission marker. Synthetic projects only.
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hrtime } from "node:process";
import { constants } from "node:sqlite";
import { openDb } from "../../src/db.ts";
import { setup } from "../../test/initiative-fixture.ts";
import { fence, initialize } from "./fence.mjs";

const now=hrtime.bigint;
const after=ms=>now()+BigInt(ms)*1_000_000n;
const wait=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms);
const count=db=>db.prepare("SELECT count(*) n FROM initiative_intake").get().n;
const unresolved=db=>db.prepare("SELECT count(*) n FROM experiment_pending").get().n;
const key="same-key";
const cases=["before","reserved","partial","committed","before-final-fence","after-final-fence","commit-check","after-commit-check","writer-locked"];
async function runFault(scenario){
  const file=join(mkdtempSync(join(tmpdir(),"ac-pending-")),"test.sqlite");
  const db=openDb(file);
  const f=setup(db), c=f.caller("one");
  const args=await c.discover();
  initialize(db);
  const guard=fence(db);
  process.send({event:"prepared",file,args,revision:f.rev()});
  await once(process,"message");
  if(scenario==="before")process.exit(71);
  const deadline=after(scenario.includes("fence")||scenario.includes("commit-check")?1000:30000);
  const id=guard.reserve(deadline);assert(id);
  if(scenario==="reserved")process.exit(71);
  // Later defense in depth. The authorizer runs at statement preparation,
  // not at the point at which a durable commit becomes visible.
  if(scenario.includes("commit-check")){
    db.setAuthorizer((operation,statement)=>{
      if(operation===constants.SQLITE_TRANSACTION && statement==="COMMIT"){
        if(now()>=deadline)return constants.SQLITE_DENY;
        if(scenario==="after-commit-check")wait(1150);
      }
      return constants.SQLITE_OK;
    });
  }
  db.function("fault",()=>{
    if(scenario==="partial")process.exit(71);
    if(scenario==="writer-locked"){
      process.send({event:"locked"});
      wait(1800);
      process.exit(71);
    }
    if(scenario.includes("fence") || scenario==="commit-check")wait(1150);
    return 1;
  });
  // Simulate delays on either side of the final revision check. The latter
  // demonstrates the interval between that check and SQLite commit.
  const target=(scenario==="after-final-fence" || scenario==="commit-check")?"UPDATE ON workstream_revision":"INSERT ON initiative_proposals";
  db.exec("CREATE TEMP TRIGGER fault_injection AFTER "+target+" BEGIN SELECT fault(); END");
  const raw=await guard.execute(id,()=>f.intake.submit(c,"propose",key,args));
  const response=JSON.parse(raw);
  process.send({event:"outcome",late:now()>deadline,code:response.code},()=>process.exit(71));
}

async function check(scenario){
  const child=fork(new URL(import.meta.url),[],{windowsHide:true,env:{SystemRoot:process.env.SystemRoot}});
  const result=once(child,"exit");
  let prepared,outcome,other,sawLock=false;
  child.on("message",m=>{
    if(m.event==="prepared"){
      prepared=m;
      // Live second engine connection opened before the fault.
      const db=openDb(m.file);
      other={db,guard:fence(db)};
      assert(other.guard.canWrite());
      child.send("continue");
    }else if(m.event==="locked"){
      assert.equal(count(other.db),0);
      assert.equal(unresolved(other.db),1);
      // Do not wait for the lock to release. No fallback uses SQLite.
      other.db.exec("PRAGMA busy_timeout=0");
      assert.throws(()=>other.guard.reserve(after(30000)),/locked/);
      sawLock=true;
    }else outcome=m;
  });
  child.send({scenario});
  const [code]=await result;
  assert.equal(code,71);
  assert(prepared);
  const db=openDb(prepared.file);
  try{
    const guard=fence(db,true);
    const submitted=scenario==="committed"||scenario==="after-final-fence"||scenario==="after-commit-check";
    const expected=scenario==="before"?0:1;
    assert.equal(unresolved(db),expected);
    assert.equal(count(db),Number(submitted));
    assert.equal(db.prepare("SELECT count(*) n FROM initiative_proposals").get().n,Number(submitted));
    assert.equal(guard.canWrite(),!expected);
    assert.equal(other.guard.canWrite(),!expected);
    if(expected){
      assert.equal(other.guard.reserve(after(30000)),null);
      assert.equal(guard.reserve(after(30000)),null);
    }
    assert.equal(sawLock,scenario==="writer-locked");
    if(scenario.includes("fence")||scenario.includes("commit-check")){
      assert(outcome.late);
      assert.equal(outcome.code,submitted?"RECEIVED":"RETRY___");
    }
    const current=setup(db,true);
    const c=current.caller("one","rebound");
    const replay=async (actor,args)=>JSON.parse(await current.intake.submit(actor,"propose",key,args));
    const revision=current.rev();
    assert.equal(revision,prepared.revision+Number(submitted));
    if(expected){
      const prior=db.prepare("SELECT receipt FROM initiative_intake").get();
      const result=await replay(c,prepared.args);
      if(submitted){
        assert.deepEqual(result,{code:"RECEIVED",receipt:prior.receipt});
        assert.equal((await replay(c,{discovery:"A".repeat(43)})).code,"CONFLICT");
      }else assert.equal(result.code,"RETRY___");
      assert.equal((await replay(current.caller("other"),prepared.args)).code,"RETRY___");
      current.access(false);
      assert.equal((await replay(c,prepared.args)).code,"REFUSED_");
      assert.equal(count(db),Number(submitted));
      assert.equal(current.rev(),revision);
    }
    assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check,"ok");
    assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(),[]);
    const evidence={scenario,unresolved:expected,committed:submitted,late:outcome?.late,internalCode:outcome?.code,locked:sawLock};
    console.log(JSON.stringify(evidence));
    return evidence;
  }finally{other.db.close();db.close()}
}

if(process.send){
  const [{scenario}]=await once(process,"message");
  assert(cases.includes(scenario));
  await runFault(scenario);
}else{
  const evidence=[];
  for(const scenario of cases)evidence.push(await check(scenario));
  console.log("Negative controls with late internal commits",evidence.filter(r=>r.late&&r.committed).length);
}
