// One agent: its own process. It reserves, "calls the provider" (a timer, outside any transaction), then settles.
import http from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { open, stats } from "../request-holds.mjs";
import { agentLoop } from "./agent-loop.mjs";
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
// Keep direct calls synchronous so agentLoop can timestamp the return before the next write.
const call = db
  ? (m) => {
      try {
        return apply(db, m);
      } catch (error) {
        return { ok: false, reason: error.errcode === 5 ? "busy" : "unavailable" };
      }
    }
  : (m) => post("/op", m);

process.on("message", async (m) => {
  if (m.op !== "go") return;
  stats.slowMs = m.slowMs; // every writer pays the same simulated disk delay
  const cpu = process.cpuUsage();
  const out = await agentLoop({ call, post, wait, m, name });
  const used = process.cpuUsage(cpu);
  process.send({ result: { ...out, slowMs: stats.slowMs, cpuMs: (used.user + used.system) / 1000, rssMb: process.memoryUsage().rss / 2 ** 20, sqlite: { ...stats } } });
});
process.send({ ready: true });
