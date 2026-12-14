// Measure completion outside both the engine and response process.
import { parentPort, workerData } from "node:worker_threads";
import { connect } from "node:net";
import { hrtime } from "node:process";
const s=connect(workerData.port,"127.0.0.1");
const chunks=[];
let first,last;
s.once("connect",()=>parentPort.postMessage({event:"connected",peer:s.localPort}));
parentPort.once("message", ({abort}) => {
  s.write("GET /rehearsal HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: Upgrade\r\nUpgrade: fixture\r\n\r\n");
  if(abort) setTimeout(()=>s.destroy(),abort);
});
s.on("data", data=>{last=hrtime.bigint();first??=last;chunks.push(data)});
s.on("error",()=>s.destroy());
s.on("close",()=>parentPort.postMessage({event:"client",first,last,bytes:Buffer.concat(chunks)}));
