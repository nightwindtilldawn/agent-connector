// The dedicated worker thread: its own connection to the ledger, nothing else.
import { parentPort, workerData } from "node:worker_threads";
import { open, stats } from "../request-holds.mjs";
import { localService } from "./service.mjs";

const db = open(workerData.file, { busyMs: workerData.busyMs });
stats.slowMs = workerData.slowMs;
const service = localService(db, { batch: workerData.batch });
parentPort.on("message", ({ id, m }) => {
  if (m.op === "stats") return parentPort.postMessage({ id, r: { ...stats } });
  if (m.op === "crash") {
    // Test only: die inside a write transaction, with a hold inserted and not committed.
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO billing_requests(task,attempt,fingerprint,ceiling,owner,opened,state) VALUES(?,?,?,?,?,?,'held')").run(m.task, "lost", "f", 1, "thread", 0);
    process.exit(1);
  }
  service.submit(m).then((r) => parentPort.postMessage({ id, r }));
});
