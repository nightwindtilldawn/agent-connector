// One disposable process per negotiated socket. Never loaded by the application.
import { randomBytes } from "node:crypto";
import { hrtime } from "node:process";
const now = hrtime.bigint;
const second = 1_000_000_000n;
if (!process.send) throw Error("IPC fixture only");
const stop = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const frame = data => Buffer.from("HTTP/1.1 200 OK\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: " + Buffer.byteLength(data) + "\r\n\r\n" + data);

process.once("message", (job, socket) => {
  if (!socket || socket.remoteAddress !== "127.0.0.1" || socket.remotePort !== job.peer || socket.localPort !== job.port || socket.readableLength) process.exit(2);
  const handle = randomBytes(32).toString("base64url");
  const length = job.discovery ? 8192 : 256;
  const transient = frame(JSON.stringify(job.discovery ? {code:"RETRY___", discovery:handle, candidates:[]} : {code:"RETRY___",receipt:handle}).padEnd(length));
  let result, ready, done = false, finished, invalid = false;
  let t0, deadline, firstWake;
  const cancel = () => {
    if (done) return;
    done = true;
    socket.destroy();
    process.send({event:"cancelled"});
  };
  socket.on("error",cancel);
  socket.on("data",cancel);
  socket.on("end",cancel);
  socket.on("close",cancel);
  socket.resume();
  process.on("message", message => {
    if (done && message.event === "observed") { process.disconnect(); return; }
    if (done || message.event !== "result") return;
    if (ready || typeof message.payload !== "string" || Buffer.byteLength(message.payload)!==length) {
      invalid = true;
      return;
    }
    // Only the in-process fixture supplies bytes, never the client.
    result = frame(message.payload);
    ready = now();
  });
  function gate() {
    if (done) return;
    firstWake ??= now();
    const left = deadline-now();
    if (left > 0n) {
      if (job.method === "poll" && left < 30_000_000n) setImmediate(gate);
      else setTimeout(gate, Math.max(1,Number(left/1_000_000n)-(job.method === "poll" ? 20 : 0)));
      return;
    }
    done = true;
    const decision = now();
    const late = decision > deadline;
    const fallback = invalid || !ready || ready >= deadline || late;
    const bytes = fallback ? transient : result;
    const before = now();
    socket.end(bytes);
    const after = now();
    const evidence = {event:"finish",t0,deadline,firstWake,ready,decision,before,after,fallback};
    const report = () => {
      if (finished) return;
      finished = now();
      process.send({...evidence,finished,flushed:socket.writableFinished});
    };
    socket.once("finish", report);
    socket.once("close", report);
  }
  setImmediate(() => {
    if (done) return;
    t0 = now();
    deadline = t0 + second;
    setTimeout(gate, job.method === "timer" ? 1000 : 980);
    process.send({event:"dispatch",t0,deadline});
    if (job.pauseWriter) stop(job.pauseWriter);
  });
});
