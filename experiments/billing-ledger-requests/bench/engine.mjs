// A stand-in for the Agent Connector Engine: one process that owns the data directory.
// It serves a loopback API, streams ticks, and writes non-billing rows, as the real engine does.
// arch "direct": agents write the ledger themselves. "main": this thread writes. "worker": a worker thread writes.
import { createServer } from "node:http";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { CLOSE, EXACT, install, open, recoverAll, stats, synced, tx } from "../request-holds.mjs";
import { localService, threadedService } from "./service.mjs";

const [file, arch, json] = process.argv.slice(2);
// close-budget.md: `close` selects the CLOSE rules. `relaxedSync` leaves hold commits unsynced; the Engine's own
// writes below stay synced, and each of them puts the holds written before it on disk too.
const o = { batch: false, slowMs: 0, limit: 128, busyMs: 2000, background: true, close: false, relaxedSync: false, ...JSON.parse(json ?? "{}") };
if ((o.close || o.relaxedSync) && arch !== "main") throw Error("The close-budget options are built for the main thread only.");
o.policy = o.close ? CLOSE : EXACT;
const db = open(file, { busyMs: o.busyMs, relaxedSync: o.relaxedSync });
install(db);
stats.slowMs = o.slowMs;
// One owner per data directory: every hold found at start was left by the previous owner.
const recovered = arch === "direct" ? 0 : recoverAll(db, Date.now(), o.policy);
const service = arch === "main" ? localService(db, o) : arch === "worker" ? threadedService(file, o) : null;

const pct = (a, p) => (a.length ? a.sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((a.length * p) / 100))] : 0);
const summary = (a) => ({ n: a.length, p50: pct(a, 50), p99: pct(a, 99), max: a.length ? a[a.length - 1] : 0 });
const loop = monitorEventLoopDelay({ resolution: 1 });
loop.enable();
let jitter = [],
  writes = [],
  writeBusy = 0,
  streamed = [],
  inflight = 0,
  maxInflight = 0,
  cpu = process.cpuUsage(),
  expected = performance.now() + 20,
  serial = 0,
  resetAt = performance.now(),
  ops = 0,
  taken = null;
// The measured interval is kept by this process's own clock: figures are reset at `startAt` and read at `endAt` by
// timers here, not when a request from the runner happens to be handled. A timer fires late while the event loop is
// blocked, so what the figures really cover is reported with them: the span, and how late each end was.
// A timer can fire a moment before its wall-clock deadline. Nothing is reset or read until the clock shows it.
// `fn` is told how late it runs, which is then never negative.
function at(deadline, fn) {
  const left = deadline - Date.now();
  if (left > 0) setTimeout(at, left, deadline, fn);
  else fn(-left);
}
function reset() {
  jitter = [];
  writes = [];
  writeBusy = 0;
  maxInflight = 0;
  ops = 0;
  loop.reset();
  cpu = process.cpuUsage();
  resetAt = performance.now();
  if (service) service.depth.max = service.depth.refused = 0;
}
function read() {
  const used = process.cpuUsage(cpu);
  return {
    recovered,
    spanMs: performance.now() - resetAt,
    ops, // ledger operations that arrived since the reset
    loop: { p50: loop.percentile(50) / 1e6, p99: loop.percentile(99) / 1e6, max: loop.max / 1e6 },
    jitter: summary(jitter.slice()),
    writes: summary(writes.slice()),
    writeBusy,
    maxInflight,
    depth: service ? { ...service.depth } : null,
    cpuMs: (used.user + used.system) / 1000,
    rssMb: process.memoryUsage().rss / 2 ** 20,
    main: { ...stats },
    writer: null,
  };
}
// Streaming: a 20 ms tick to subscribers. Its lateness is what a watching person would see.
setInterval(() => {
  const now = performance.now();
  jitter.push(Math.max(0, now - expected));
  expected = now + 20;
}, 20).unref();
// Non-billing database activity on the engine's own connection: transcript events, every 50 ms.
const insert = db.prepare("INSERT INTO events(key,session,agent,model,at,input,output,reasoning,cache_read,cache_write) VALUES(?,?,?,?,?,1,1,0,0,0)");
if (o.background)
  setInterval(() => {
    const batch = streamed.splice(0);
    const started = performance.now();
    try {
      synced(db, () =>
        tx(db, () => {
          for (let i = 0; i < 20 + batch.length; i++) insert.run(`e${process.pid}-${++serial}`, "s", "bench", "m", Date.now());
        }),
      );
    } catch (error) {
      if (error.errcode === 5) writeBusy++;
      else throw error;
    }
    writes.push(performance.now() - started);
  }, 50).unref();

const server = createServer((req, res) => {
  if (req.url === "/ping") return res.end("ok");
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", async () => {
    const send = (v) => res.end(JSON.stringify(v));
    if (req.url === "/event") {
      streamed.push(1);
      return send({});
    }
    if (req.url === "/window") {
      const { startAt, endAt } = JSON.parse(body);
      taken = null;
      at(startAt, (resetLateMs) => {
        reset();
        at(endAt, async (readLateMs) => {
          const figures = { ...read(), window: { resetLateMs, readLateMs } };
          figures.writer = service ? await service.stats() : null;
          taken = figures;
        });
      });
      return send({});
    }
    if (req.url === "/stats") {
      // After a window: what was read at its cutoff. Otherwise the figures since this process started.
      if (taken) return send(taken);
      return send({ ...read(), writer: service ? await service.stats() : null });
    }
    if (!service) return send({ ok: false, reason: "no service" });
    ops++;
    maxInflight = Math.max(maxInflight, ++inflight);
    const result = await service.submit(JSON.parse(body));
    inflight--;
    send(result);
  });
});
server.keepAliveTimeout = 60000;
server.listen(0, "127.0.0.1", () => process.send?.({ port: server.address().port }));
