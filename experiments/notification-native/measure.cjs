// Electron metrics include the inert Workbench and the in-process synthetic transport for every style.
const { app } = require("electron");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: sleep } = require("node:timers/promises");
const round = (n) => Math.round(n * 1000) / 1000;

async function gpu(powershell, pids) {
  // Only read per-engine counters for our own processes. Never infer GPU utilization from GPU process CPU.
  try {
    const command = `$ErrorActionPreference='Stop'
      $paths=@(${pids.join(",")}) | ForEach-Object { '\\GPU Engine(pid_'+$_+'_*)\\Utilization Percentage' }
      $c=Get-Counter -Counter $paths -SampleInterval 1 -MaxSamples 4 -ErrorAction SilentlyContinue
      $values=@($c|ForEach-Object {
        $max=($_.CounterSamples | Where-Object {$_.Status -in 0,1} | Measure-Object -Property CookedValue -Maximum).Maximum
        if ($null -ne $max) {[math]::Round($max,3)}
      })
      ConvertTo-Json -InputObject $values -Compress`;
    const { stdout } = await promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true, timeout: 12000 });
    const samples = JSON.parse(stdout);
    if (samples.length) return { busiestProcessEnginePercent: samples };
  } catch {}
  return { unavailable: "Windows GPU engine counters unavailable for these processes." };
}

module.exports = async (powershell, server, active, prefix = "strip") => {
  await sleep(1250);
  const initial = app.getAppMetrics();
  const readings = gpu(
    powershell,
    initial.map((m) => m.pid),
  );
  const readStart = server.counts.sessions;
  let events = 0;
  const start = performance.now();
  const timer =
    active &&
    setInterval(() => {
      server.set(53 + (events % 2));
      server.message(events % 2 ? "observed" : "queued", prefix + Math.floor(events++ / 2));
    }, 50);
  const seconds = [];
  for (let i = 0; i < 6; i++) {
    await sleep(1000);
    const data = app.getAppMetrics();
    seconds.push({
      elapsedMs: Math.round(performance.now() - start),
      cpuPercent: round(data.reduce((n, v) => n + v.cpu.percentCPUUsage, 0)),
      privateMiB: round(data.reduce((n, v) => n + v.memory.privateBytes, 0) / 1024),
      workingMiB: round(data.reduce((n, v) => n + v.memory.workingSetSize, 0) / 1024),
      gpuProcessCpuPercent: data.find((m) => m.type === "GPU")?.cpu.percentCPUUsage ?? null,
      processes: data.length,
    });
  }
  clearInterval(timer);
  const mean = (k) => round(seconds.reduce((n, v) => n + v[k], 0) / seconds.length);
  return {
    events,
    sessionReads: server.counts.sessions - readStart,
    cpuPercent: mean("cpuPercent"),
    privateMiB: mean("privateMiB"),
    workingMiB: mean("workingMiB"),
    gpu: await readings,
    seconds,
  };
};
