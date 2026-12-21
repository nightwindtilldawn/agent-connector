// Runs one configuration, or the whole matrix, and checks the ledger after every run.
// node run.mjs            the full matrix -> results.json
// node run.mjs quick      a short smoke run
import { fork } from "node:child_process";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { cancel, install, invariants, open } from "../request-holds.mjs";

const here = import.meta.dirname;
const FUNDS = 4;
const month = new Date().toISOString().slice(0, 7);
const pct = (a, p) => (a.length ? a[Math.min(a.length - 1, Math.floor((a.length * p) / 100))] : 0);
const round = (v, d = 1) => Number(v.toFixed(d));
const get = (port, path, method = "GET", body) =>
  new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method }, (res) => {
      let text = "";
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve(text));
    });
    req.on("error", reject);
    req.end(body);
  });

export const WORKLOADS = {
  // Each agent: reserve, 100 ms provider call, settle, 100 ms pause. Five cycles a second per agent.
  steady: { providerMs: 100, thinkMs: 100, events: true },
  // Every agent sends five reservations at the same instant, once a second.
  burst: { burst: 5, providerMs: 100, events: true },
  // No provider time and no pause: every agent asks as fast as it is answered.
  overload: { providerMs: 0, thinkMs: 0, events: false },
};

export async function run({ arch, agents, workload, seconds = 4, batch = false, slowMs = 0, limit = 128, busyMs = 2000 }) {
  const dir = mkdtempSync(join(tmpdir(), "billing-bench-"));
  const file = join(dir, "ledger.db");
  const db = open(file, { busyMs });
  install(db);
  const task = db.prepare("INSERT INTO billing_tasks(id,provider,integration,source,month,mode,reserved,stop_at,opened,observed) VALUES(?,?,?,'api',?,'monitored',?,?,?,?)");
  const now = Date.now();
  // Sessions own a task each. Agents share four funding accounts, and each account has one small shared task.
  for (let i = 0; i < agents; i++) task.run(`task-${i}`, `fund${i % FUNDS}`, "bench", month, 1e11, 8e10, now, now);
  for (let f = 0; f < FUNDS; f++) task.run(`shared-${f}`, `fund${f}`, "bench", month, 5000, 4000, now, now);
  task.run("probe", "probe", "bench", month, 100, 80, now, now);
  const children = [];
  const spawn = (script, args) => {
    const child = fork(join(here, script), args, { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    children.push(child);
    return child;
  };
  try {
    const engine = spawn("engine.mjs", [file, arch, JSON.stringify({ batch, slowMs, limit, busyMs })]);
    const { port } = await new Promise((resolve) => engine.once("message", resolve));
    const procs = await Promise.all(
      Array.from({ length: agents }, (_, i) => {
        const child = spawn("agent.mjs", [file, arch, String(port), "a" + i, String(busyMs)]);
        return new Promise((resolve) => child.once("message", () => resolve(child)));
      }),
    );
    await get(port, "/reset", "POST");
    const startAt = Date.now() + 300,
      endAt = startAt + seconds * 1000;
    const results = Promise.all(
      procs.map(
        (child, i) =>
          new Promise((resolve) => {
            child.once("message", (m) => resolve(m.result));
            child.send({ op: "go", startAt, endAt, seed: 11 + i, workload: WORKLOADS[workload], own: `task-${i}`, shared: `shared-${i % FUNDS}` });
          }),
      ),
    );
    // What a person at the workbench sees: an API call every 25 ms, and a Stop every 250 ms.
    const pings = [],
      cancels = [];
    await wait(300);
    for (let i = 0; Date.now() < endAt; i++) {
      let started = performance.now();
      await get(port, "/ping");
      pings.push(performance.now() - started);
      if (i % 10 === 0) {
        started = performance.now();
        if (arch === "direct") {
          try {
            cancel(db, "probe");
          } catch {}
        } else await get(port, "/op", "POST", JSON.stringify({ op: "cancel", task: "probe" }));
        cancels.push(performance.now() - started);
      }
      await wait(25);
    }
    const out = await results;
    const engineStats = JSON.parse(await get(port, "/stats"));
    const admit = out.flatMap((r) => r.admit).sort((a, b) => a - b);
    const settle = out.flatMap((r) => r.settle).sort((a, b) => a - b);
    const sum = (k) => out.reduce((n, r) => n + r[k], 0);
    const reasons = {};
    for (const r of out) for (const [k, v] of Object.entries(r.reasons)) reasons[k] = (reasons[k] ?? 0) + v;
    const cycles = out.map((r) => r.cycles).sort((a, b) => a - b);
    const agentP95 = out.map((r) => pct(r.admit.sort((a, b) => a - b), 95)).sort((a, b) => a - b);
    const writers = arch === "direct" ? out.map((r) => r.sqlite) : [engineStats.writer];
    pings.sort((a, b) => a - b);
    cancels.sort((a, b) => a - b);
    // Financial correctness, read from the ledger itself.
    const holds = Number(db.prepare("SELECT COUNT(*) n FROM billing_requests").get().n);
    const left = Number(db.prepare("SELECT COUNT(*) n FROM billing_requests WHERE state<>'settled'").get().n);
    const over = Number(db.prepare("SELECT COUNT(*) n FROM billing_requests WHERE charged>ceiling").get().n);
    const limits = Array.from({ length: FUNDS }, (_, f) => invariants(db, `fund${f}`, Number.MAX_SAFE_INTEGER).ok).every(Boolean);
    const correct = holds === sum("forwards") && left === 0 && over === 0 && limits && sum("anomalies") === 0;
    return {
      arch: arch + (batch ? "+batch" : ""),
      agents,
      workload,
      slowMs,
      perSecond: round(sum("decisions") / seconds, 0),
      admittedPerSecond: round(sum("admitted") / seconds, 0),
      admitMs: { p50: round(pct(admit, 50), 2), p95: round(pct(admit, 95), 2), p99: round(pct(admit, 99), 2), max: round(admit.at(-1) ?? 0) },
      settleMs: { p50: round(pct(settle, 50), 2), p99: round(pct(settle, 99), 2) },
      loopMs: { p99: round(engineStats.loop.p99), max: round(engineStats.loop.max) },
      streamLateMs: { p99: round(engineStats.jitter.p99), max: round(engineStats.jitter.max) },
      pingMs: { p50: round(pct(pings, 50), 2), p99: round(pct(pings, 99), 2), max: round(pings.at(-1) ?? 0) },
      cancelMs: { p50: round(pct(cancels, 50), 2), max: round(cancels.at(-1) ?? 0) },
      otherWritesMs: { p99: round(engineStats.writes.p99), max: round(engineStats.writes.max), busy: engineStats.writeBusy },
      queue: engineStats.depth,
      refused: reasons,
      contention: {
        waitsOver1ms: writers.reduce((n, w) => n + w.waits, 0) + (arch === "worker" ? engineStats.main.waits : 0),
        maxWaitMs: round(Math.max(...writers.map((w) => w.maxWaitMs), arch === "direct" ? 0 : engineStats.main.maxWaitMs)),
        busyErrors: writers.reduce((n, w) => n + w.busy, 0) + engineStats.main.busy,
      },
      fairness: { slowestAgentCycles: cycles[0], medianCycles: pct(cycles, 50), worstAgentP95Ms: round(agentP95.at(-1) ?? 0, 2), medianAgentP95Ms: round(pct(agentP95, 50), 2) },
      cpuMs: { engine: round(engineStats.cpuMs, 0), agents: round(sum("cpuMs"), 0) },
      rssMb: { engine: round(engineStats.rssMb, 0), agents: round(sum("rssMb"), 0) },
      correct,
      check: { holds, forwards: sum("forwards"), left, over, limits, anomalies: sum("anomalies") },
    };
  } finally {
    for (const c of children) c.kill();
    await wait(150);
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

if (process.argv[1] === import.meta.filename) {
  const quick = process.argv[2] === "quick";
  const rows = [];
  const add = async (config) => {
    const row = await run(config);
    rows.push(row);
    console.log(
      `${row.arch.padEnd(13)} ${String(row.agents).padStart(3)} ${row.workload.padEnd(8)} slow=${row.slowMs} ${String(row.perSecond).padStart(6)}/s admit p50 ${row.admitMs.p50} p95 ${row.admitMs.p95} p99 ${row.admitMs.p99} loop max ${row.loopMs.max} ping p99 ${row.pingMs.p99} cancel max ${row.cancelMs.max} correct=${row.correct}` +
        (row.correct ? "" : " " + JSON.stringify(row.check)),
    );
    if (!quick) writeFileSync(join(here, "results.json"), JSON.stringify(rows, null, 1));
  };
  const archs = ["direct", "main", "worker"];
  if (quick) {
    for (const arch of archs) for (const workload of ["steady", "overload"]) await add({ arch, agents: 5, workload, seconds: 2 });
  } else {
    for (const workload of ["steady", "burst", "overload"]) for (const agents of [1, 5, 10, 20, 50, 100]) for (const arch of archs) await add({ arch, agents, workload });
    // Slow storage: every commit holds the write lock for 5 ms or 20 ms. Batching shares one commit among waiting requests.
    for (const slowMs of [5, 20])
      for (const workload of ["steady", "burst", "overload"])
        for (const [arch, batch] of [["direct", false], ["main", false], ["worker", false], ["main", true], ["worker", true]]) await add({ arch, batch, agents: 20, workload, slowMs });
    // Batching on fast storage at the largest size, for comparison.
    for (const workload of ["burst", "overload"]) for (const [arch, batch] of [["main", true], ["worker", true]]) await add({ arch, batch, agents: 100, workload });
  }
}
