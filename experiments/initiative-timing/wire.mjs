import {randomBytes} from "node:crypto";
import {performance} from "node:perf_hooks";
import {readFileSync,writeFileSync} from "node:fs";
const envelope=(discovery,code)=>{
 const dummy=randomBytes(32).toString("base64url");
 const raw=JSON.stringify(discovery?{code,discovery:dummy,candidates:[]}:{code,receipt:dummy});
 return raw.padEnd(discovery?8192:256," ");
};
export const refusal=discovery=>envelope(discovery,"REFUSED_");
// The simulated relay owns the only client writer. Measure delivery including
// the worker round trip. The observer receives timings separately from payloads.
export function release(send,record){
 let latched=true;
 try{latched=readFileSync(record,"utf8")!=="fixture-ready";}catch{}
 const stop=()=>{latched=true;writeFileSync(record,"withheld",{flush:true})};
 let late=0;
 return {
  disabled:()=>latched,
  late:()=>late,
  async run(request){
   const fallback=envelope(request.verb==="discover","RETRY___");
   const start=performance.now();
   const target=start+1000;
   let result,processingMs,done=false;
   if(!latched)send(request).then(reply=>{
    if(done||performance.now()>=target){late++;return;}
    processingMs=performance.now()-start;
    result=reply;
   },stop);
   return await new Promise(resolve=>{
    const check=()=>{
     const now=performance.now();
     if(now<target){setTimeout(check,Math.ceil(target-now));return;}
     done=true;
     if(!latched&&(!result||processingMs>=1000))stop();
     const payload=latched?fallback:result.payload;
     resolve({payload,observed:{latencyMs:performance.now()-start,processingMs,workerMs:result?.processingMs,deadlineOverrun:!result||processingMs>=1000}});
    };
    setTimeout(check,Math.max(0,Math.ceil(target-performance.now())));
   });
  }
 };
}
