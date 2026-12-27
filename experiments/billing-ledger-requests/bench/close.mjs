// What unsynced hold commits buy on the Engine's main thread (close-budget.md). The same runner, agents, workloads and
// four-second window as run.mjs, at sizes that fit beside other work on this machine.
// node close.mjs    -> close-results.json
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "./run.mjs";

const rows = [];
for (const workload of ["steady", "burst", "overload"])
  for (const agents of [1, 20])
    for (const [batch, relaxedSync] of [
      [false, false], // one synced commit for each request
      [true, false], // requests that arrive together share one synced commit
      [false, true], // one commit for each request, synced by the Engine's next own write
    ]) {
      const row = await run({ arch: "main", agents, workload, batch, relaxedSync });
      rows.push(row);
      console.log(
        `${row.arch.padEnd(13)} ${String(row.agents).padStart(3)} ${row.workload.padEnd(8)} target ${row.targetPerSecond ?? "-"} started ${row.startedPerSecond} accepted ${row.acceptedPerSecond} refused ${row.refusedPerSecond} late ${row.latePerSecond} missed ${row.missedPerSecond} | ok p50 ${row.acceptedMs.p50} p95 ${row.acceptedMs.p95} p99 ${row.acceptedMs.p99} | loop ${row.loopMs.max} ping p99 ${row.pingMs.p99} other writes ${row.otherWritesMs.max} cpu ${row.cpuMs.engine} correct=${row.correct}` +
          (row.correct ? "" : " " + JSON.stringify(row.check)),
      );
      writeFileSync(join(import.meta.dirname, "close-results.json"), JSON.stringify(rows, null, 1));
    }
