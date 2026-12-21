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

process.on("message", async (m) => {
  if (m.op !== "go") return;
  let seed = m.seed,
    n = 0;
  const rnd = (k) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % k;
  const w = m.workload;
  const out = { name, admit: [], settle: [], decisions: 0, admitted: 0, forwards: 0, cycles: 0, anomalies: 0, reasons: {} };
  await wait(Math.max(0, m.startAt - Date.now()));
  const cpu = process.cpuUsage();
  while (Date.now() < m.endAt) {
    if (w.burst) await wait(1000 - (Date.now() % 1000));
    const requests = Array.from({ length: w.burst || 1 }, () => ({
      task: rnd(10) === 0 ? m.shared : m.own,
      attempt: `${name}-${++n}`,
      fingerprint: "f",
      ceiling: 1 + rnd(100),
      owner: name,
    }));
    const held = [];
    await Promise.all(
      requests.map(async (request) => {
        const started = performance.now();
        const r = await call({ op: "admit", request });
        out.admit.push(performance.now() - started);
        out.decisions++;
        if (!r.ok) return (out.reasons[r.reason] = (out.reasons[r.reason] ?? 0) + 1);
        // Only a first admission may be forwarded. A replay means this attempt is already held.
        if (r.replayed) return out.anomalies++;
        out.admitted++;
        out.forwards++;
        held.push(request);
        if (rnd(20) === 0) {
          const again = await call({ op: "admit", request }); // a duplicated send
          if (!(again.ok && again.replayed) && again.reason !== "busy") out.anomalies++;
        }
      }),
    );
    await Promise.all([w.providerMs ? wait(w.providerMs) : null, w.events ? post("/event", {}) : null]);
    for (const h of held) {
      const receipt = { task: h.task, attempt: h.attempt, receipt: "r-" + h.attempt, cents: rnd(h.ceiling + 1) };
      const started = performance.now();
      let r = await call({ op: "settle", receipt });
      // A refused settlement is retried with the same receipt: the charge is real whatever the queue says.
      for (let i = 0; !r.ok && (r.reason === "busy" || r.reason === "unavailable" || r.reason === "connection") && i < 50; i++) {
        await wait(20);
        r = await call({ op: "settle", receipt });
      }
      out.settle.push(performance.now() - started);
      if (!r.ok) out.anomalies++;
      else if (rnd(20) === 0) {
        const again = await call({ op: "settle", receipt }); // a duplicated receipt
        if (!again.replayed && again.reason !== "busy") out.anomalies++;
      }
    }
    out.cycles++;
    if (w.thinkMs) await wait(w.thinkMs);
  }
  const used = process.cpuUsage(cpu);
  process.send({ result: { ...out, cpuMs: (used.user + used.system) / 1000, rssMb: process.memoryUsage().rss / 2 ** 20, sqlite: { ...stats } } });
});
process.send({ ready: true });
