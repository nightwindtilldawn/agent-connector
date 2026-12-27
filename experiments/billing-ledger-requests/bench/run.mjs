// Runs one configuration, or the whole matrix, and checks the ledger after every run.
// node run.mjs            the full matrix -> results.json
// node run.mjs quick      a short smoke run
import { fork } from "node:child_process";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { cancel, install, invariants, open, stats } from "../request-holds.mjs";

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
  // Each agent starts a cycle every 200 ms: reserve, 100 ms provider call, settle. Five a second per agent, offered on schedule.
  steady: { periodMs: 200, providerMs: 100, events: true, perAgentPerSecond: 5 },
  // Every agent sends five reservations at the same instant, once a second.
  burst: { periodMs: 1000, burst: 5, providerMs: 100, events: true, perAgentPerSecond: 5 },
  // No schedule and no provider time: every agent asks as fast as it is answered.
  overload: { providerMs: 0, events: false },
};

// Count each Engine and agent connection once. The runner's direct Stop probe is reported separately.
// On the main thread the service and the Engine are two views of the same connection.
export function contention(arch, engine, agents) {
  const writers = [engine.main];
  if (arch === "worker") writers.push(engine.writer);
  if (arch === "direct") writers.push(...agents.map((agent) => agent.sqlite));
  return {
    waitsOver1ms: writers.reduce((n, w) => n + w.waits, 0),
    maxWaitMs: round(Math.max(...writers.map((w) => w.maxWaitMs))),
    busyErrors: writers.reduce((n, w) => n + w.busy, 0),
  };
}

export async function run({ arch, agents, workload, seconds = 4, batch = false, slowMs = 0, limit = 128, busyMs = 2000, relaxedSync = false }) {
  const dir = mkdtempSync(join(tmpdir(), "billing-bench-"));
  const file = join(dir, "ledger.db");
  const db = open(file, { busyMs });
  install(db);
  stats.slowMs = slowMs; // this process writes too: the Stop probe of the direct form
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
    const engine = spawn("engine.mjs", [file, arch, JSON.stringify({ batch, slowMs, limit, busyMs, relaxedSync })]);
    const { port } = await new Promise((resolve) => engine.once("message", resolve));
    const procs = await Promise.all(
      Array.from({ length: agents }, (_, i) => {
        const child = spawn("agent.mjs", [file, arch, String(port), "a" + i, String(busyMs)]);
        return new Promise((resolve) => child.once("message", () => resolve(child)));
      }),
    );
    const startAt = Date.now() + 300,
      endAt = startAt + seconds * 1000;
    const results = Promise.all(
      procs.map(
        (child, i) =>
          new Promise((resolve) => {
            child.once("message", (m) => resolve(m.result));
            child.send({ op: "go", startAt, endAt, slowMs, phaseMs: workload === "steady" ? Math.floor((i * 200) / agents) : 0, seed: 11 + i, workload: WORKLOADS[workload], own: `task-${i}`, shared: `shared-${i % FUNDS}` });
          }),
      ),
    );
    // Wait 25 ms between probes. Try a Stop after the first ping and every tenth ping thereafter.
    const pings = [],
      cancels = [];
    let cancelFailed = 0;
    // The Engine resets its own figures at the start and reads them at the cutoff, by its own timers, and reports the
    // span they really cover (engineWindowMs). The runs of 21 December in results.json were made before this: there
    // the runner asked for the reset and the read over HTTP, and the Engine answered when it got to them.
    await get(port, "/window", "POST", JSON.stringify({ startAt, endAt }));
    while (Date.now() < startAt) await wait(Math.max(1, startAt - Date.now())); // a timer can wake a moment early
    for (let i = 0; Date.now() < endAt; i++) {
      let started = performance.now();
      await get(port, "/ping");
      pings.push(performance.now() - started);
      if (i % 10 === 0) {
        started = performance.now();
        let ok = false;
        try {
          ok = arch === "direct" ? cancel(db, "probe") : JSON.parse(await get(port, "/op", "POST", JSON.stringify({ op: "cancel", task: "probe" }))).ok;
        } catch {}
        // Only a Stop that was recorded counts as a Stop.
        if (ok) cancels.push(performance.now() - started);
        else cancelFailed++;
      }
      await wait(25);
    }
    let engineStats = JSON.parse(await get(port, "/stats"));
    // The read is taken by the Engine's timer at the cutoff. A blocked event loop can delay it past this request.
    for (let tries = 0; !engineStats.window && tries < 200; tries++) {
      await wait(25);
      engineStats = JSON.parse(await get(port, "/stats"));
    }
    if (!engineStats.window) throw Error("The Engine never read its figures at the cutoff.");
    const out = await results;
    const sorted = (k) => out.flatMap((r) => r[k]).sort((a, b) => a - b);
    // Admission latencies include late answers. The accepted and refused rates below exclude them.
    const okMs = sorted("okMs"),
      refusedMs = sorted("refusedMs"),
      settle = sorted("settleMs");
    const sum = (k) => out.reduce((n, r) => n + r[k], 0);
    const reasons = {},
      mix = {};
    for (const r of out) for (const [k, v] of Object.entries(r.reasons)) reasons[k] = (reasons[k] ?? 0) + v;
    for (const r of out) for (const [k, v] of Object.entries(r.mix)) mix[k] = (mix[k] ?? 0) + v;
    const cycles = out.map((r) => r.cycles).sort((a, b) => a - b);
    const agentP95 = out.map((r) => pct(r.okMs.sort((a, b) => a - b), 95)).sort((a, b) => a - b);
    const writers = arch === "direct" ? out.map((r) => r.sqlite) : [engineStats.writer];
    // Every process that writes the ledger must have paid the same simulated disk delay.
    const delays = [engineStats.main.slowMs, stats.slowMs, ...writers.map((w) => w.slowMs)];
    if (!delays.every((d) => d === slowMs)) throw Error("Unequal disk delay: " + delays.join(","));
    pings.sort((a, b) => a - b);
    cancels.sort((a, b) => a - b);
    // Financial correctness, read from the ledger itself. Task limits and counts only: these tasks were inserted
    // directly, so the monthly limit (enforced by Billing.reserve, see processes.test.mjs) is not under test here.
    const holds = Number(db.prepare("SELECT COUNT(*) n FROM billing_requests").get().n);
    const left = Number(db.prepare("SELECT COUNT(*) n FROM billing_requests WHERE state<>'settled'").get().n);
    const over = Number(db.prepare("SELECT COUNT(*) n FROM billing_requests WHERE charged>ceiling").get().n);
    const limits = Array.from({ length: FUNDS }, (_, f) => invariants(db, `fund${f}`, Number.MAX_SAFE_INTEGER).overTask === 0).every(Boolean);
    const correct = holds === sum("forwards") && left === 0 && over === 0 && limits && sum("anomalies") === 0;
    const target = WORKLOADS[workload].perAgentPerSecond;
    const lat = (a) => ({ p50: round(pct(a, 50), 2), p95: round(pct(a, 95), 2), p99: round(pct(a, 99), 2), max: round(a.at(-1) ?? 0) });
    return {
      arch: arch + (batch ? "+batch" : "") + (relaxedSync ? "+relaxed" : ""),
      agents,
      workload,
      slowMs,
      // target: what the schedule asks for. started: requests begun inside the window. accepted and refused: answered
      // inside it. late: begun inside and answered after the cutoff. missed: scheduled and never begun.
      targetPerSecond: target ? target * agents : null,
      startedPerSecond: round(sum("started") / seconds, 0),
      acceptedPerSecond: round(sum("accepted") / seconds, 0),
      refusedPerSecond: round(sum("refused") / seconds, 0),
      latePerSecond: round((sum("acceptedLate") + sum("refusedLate")) / seconds, 0),
      missedPerSecond: round(sum("missed") / seconds, 0),
      counts: { started: sum("started"), accepted: sum("accepted"), acceptedLate: sum("acceptedLate"), refused: sum("refused"), refusedLate: sum("refusedLate"), missed: sum("missed") },
      acceptedMs: lat(okMs),
      refusedMs: lat(refusedMs),
      settleMs: { p50: round(pct(settle, 50), 2), p99: round(pct(settle, 99), 2) },
      drainMsMax: round(Math.max(...out.map((r) => r.drainMs))),
      loopMs: { p99: round(engineStats.loop.p99), max: round(engineStats.loop.max) },
      streamLateMs: { p99: round(engineStats.jitter.p99), max: round(engineStats.jitter.max) },
      pingMs: { p50: round(pct(pings, 50), 2), p99: round(pct(pings, 99), 2), max: round(pings.at(-1) ?? 0) },
      stop: { p50: round(pct(cancels, 50), 2), max: round(cancels.at(-1) ?? 0), recorded: cancels.length, failed: cancelFailed },
      otherWritesMs: { p99: round(engineStats.writes.p99), max: round(engineStats.writes.max), busy: engineStats.writeBusy },
      queue: engineStats.depth,
      refused: reasons,
      mix: { requests: sum("started"), ...mix },
      contention: contention(arch, engineStats, out),
      fairness: { slowestAgentCycles: cycles[0], medianCycles: pct(cycles, 50), worstAgentP95Ms: round(agentP95.at(-1) ?? 0, 2), medianAgentP95Ms: round(pct(agentP95, 50), 2) },
      // What the Engine's figures cover: from its reset to its read, with how late each was against the window.
      engineWindowMs: { span: round(engineStats.spanMs), resetLate: round(engineStats.window.resetLateMs), readLate: round(engineStats.window.readLateMs) },
      // Engine CPU is for that span. Agent CPU includes each agent's drain.
      cpuMs: { engine: round(engineStats.cpuMs, 0), agents: round(sum("cpuMs"), 0) },
      rssMb: { engine: round(engineStats.rssMb, 0), agents: round(sum("rssMb"), 0) },
      correct,
      check: { holds, forwards: sum("forwards"), left, over, limits, anomalies: sum("anomalies") },
    };
  } finally {
    for (const c of children) c.kill();
    await wait(150);
    stats.slowMs = 0;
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
      `${row.arch.padEnd(13)} ${String(row.agents).padStart(3)} ${row.workload.padEnd(8)} slow=${row.slowMs} target ${row.targetPerSecond ?? "-"} started ${row.startedPerSecond} accepted ${row.acceptedPerSecond} refused ${row.refusedPerSecond} late ${row.latePerSecond} missed ${row.missedPerSecond} | ok p50 ${row.acceptedMs.p50} p95 ${row.acceptedMs.p95} p99 ${row.acceptedMs.p99} | loop ${row.loopMs.max} cpu ${row.cpuMs.engine} stop ${row.stop.max}/${row.stop.failed} correct=${row.correct}` +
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
