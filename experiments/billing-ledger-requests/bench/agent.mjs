// One agent: its own process. It reserves, "calls the provider" (a timer, outside any transaction), then settles.
import http from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { open, stats } from "../request-holds.mjs";
import { apply } from "./service.mjs";

const [file, arch, port, name, busyMs] = process.argv.slice(2);
const db = arch === "direct" ? open(file, { busyMs: Number(busyMs) }) : null;
const keep = new http.Agent({ keepAlive: true, maxSockets: 8 });
const post = (path, body) =>
  new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "POST", agent: keep }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve(JSON.parse(text || "{}")));
    });
    req.on("error", () => resolve({ ok: false, reason: "connection" }));
    req.end(JSON.stringify(body));
  });
const call = db
  ? async (m) => {
      try {
        return apply(db, m);
      } catch (error) {
        return { ok: false, reason: error.errcode === 5 ? "busy" : "unavailable" };
      }
    }
  : (m) => post("/op", m);

// Integer-safe hash of (seed, request number, field): the same trace whatever was refused or how fast answers came.
function draw(seed, n, salt, k) {
  let x = (Math.imul(seed, 0x9e3779b1) ^ Math.imul(n, 0x85ebca6b) ^ Math.imul(salt, 0xc2b2ae35)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return ((x ^ (x >>> 16)) >>> 0) % k;
}
const retryable = (r) => !r.ok && (r.reason === "busy" || r.reason === "unavailable" || r.reason === "connection");

process.on("message", async (m) => {
  if (m.op !== "go") return;
  stats.slowMs = m.slowMs; // every writer pays the same simulated disk delay
  const w = m.workload;
  let n = 0;
  const out = {
    name,
    slowMs: stats.slowMs,
    okMs: [],
    refusedMs: [],
    settleMs: [],
    offered: 0,
    accepted: 0,
    refused: 0,
    forwards: 0,
    cycles: 0,
    anomalies: 0,
    reasons: {},
    mix: { shared: 0, duplicateAdmits: 0, duplicateReceipts: 0, duplicateBusy: 0 },
    drainMs: 0,
  };
  await wait(Math.max(0, m.startAt - Date.now()));
  const cpu = process.cpuUsage();
  for (let cycle = 0; ; cycle++) {
    // Cycles are scheduled from the start time. A late agent does not catch up, and nothing starts after the cutoff.
    if (w.periodMs) await wait(Math.max(0, m.startAt + m.phaseMs + cycle * w.periodMs - Date.now()));
    if (Date.now() >= m.endAt) break;
    const requests = Array.from({ length: w.burst || 1 }, () => {
      const i = ++n;
      const shared = draw(m.seed, i, 1, 10) === 0;
      if (shared) out.mix.shared++;
      return { i, request: { task: shared ? m.shared : m.own, attempt: `${name}-${i}`, fingerprint: "f", ceiling: 1 + draw(m.seed, i, 2, 100), owner: name } };
    });
    const held = [];
    await Promise.all(
      requests.map(async ({ i, request }) => {
        const started = performance.now();
        const r = await call({ op: "admit", request });
        const took = performance.now() - started;
        out.offered++;
        if (!r.ok) {
          out.refused++;
          out.refusedMs.push(took);
          return (out.reasons[r.reason] = (out.reasons[r.reason] ?? 0) + 1);
        }
        // Only a first admission may be forwarded. A replay means this attempt is already held.
        if (r.replayed) return out.anomalies++;
        out.accepted++;
        out.okMs.push(took);
        out.forwards++;
        held.push({ i, request });
        if (draw(m.seed, i, 3, 20) === 0) {
          out.mix.duplicateAdmits++;
          const again = await call({ op: "admit", request }); // a duplicated send
          if (retryable(again)) out.mix.duplicateBusy++;
          else if (!(again.ok && again.replayed)) out.anomalies++;
        }
      }),
    );
    await Promise.all([w.providerMs ? wait(w.providerMs) : null, w.events ? post("/event", {}) : null]);
    const draining = Date.now() >= m.endAt ? performance.now() : 0;
    for (const { i, request: h } of held) {
      const receipt = { task: h.task, attempt: h.attempt, receipt: "r-" + h.attempt, cents: draw(m.seed, i, 4, h.ceiling + 1) };
      const started = performance.now();
      let r = await call({ op: "settle", receipt });
      // A refused settlement is retried with the same receipt: the charge is real whatever the queue says.
      for (let tries = 0; retryable(r) && tries < 200; tries++) {
        await wait(20);
        r = await call({ op: "settle", receipt });
      }
      if (!draining) out.settleMs.push(performance.now() - started);
      if (!r.ok) out.anomalies++;
      else if (draw(m.seed, i, 5, 20) === 0) {
        out.mix.duplicateReceipts++;
        const again = await call({ op: "settle", receipt }); // a duplicated receipt
        if (retryable(again)) out.mix.duplicateBusy++;
        else if (!again.replayed) out.anomalies++;
      }
    }
    if (draining) out.drainMs += performance.now() - draining;
    out.cycles++;
    if (w.thinkMs) await wait(w.thinkMs);
  }
  const used = process.cpuUsage(cpu);
  process.send({ result: { ...out, cpuMs: (used.user + used.system) / 1000, rssMb: process.memoryUsage().rss / 2 ** 20, sqlite: { ...stats } } });
});
process.send({ ready: true });
