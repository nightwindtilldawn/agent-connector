// The single logical writer: one place where billing operations meet the ledger.
// Used on the engine's main thread, or inside a dedicated worker thread.
import { Worker } from "node:worker_threads";
import { admit, cancel, EXACT, mayStart, missing, report, settle, stats, tx } from "../request-holds.mjs";

export function apply(db, m, policy = EXACT) {
  switch (m.op) {
    case "admit":
      return admit(db, m.request);
    case "settle":
      return settle(db, m.receipt, Date.now(), policy);
    case "cancel":
      return { ok: cancel(db, m.task) };
    case "missing":
      return { ok: missing(db, m.task, m.attempt, Date.now(), policy) };
    case "report":
      return report(db, m.receipt);
    case "mayStart":
      return { ok: mayStart(db, m.task) };
  }
  return { ok: false, reason: "unknown operation" };
}
const refusal = (error) => ({ ok: false, reason: error?.errcode === 5 ? "busy" : "unavailable" });

/** Runs operations on the calling thread. With `batch`, operations that arrive together share one commit. */
export function localService(db, { batch = false, limit = Infinity, batchMax = 64, policy = EXACT } = {}) {
  const queue = [];
  const depth = { max: 0, refused: 0 };
  let scheduled = false;
  function drain() {
    const items = queue.splice(0, batchMax);
    let results;
    try {
      results = tx(db, () => items.map((i) => apply(db, i.m, policy)));
    } catch (error) {
      results = items.map(() => refusal(error)); // the whole batch rolled back: nothing was admitted
    }
    items.forEach((item, i) => item.resolve(results[i]));
    if (queue.length) setImmediate(drain);
    else scheduled = false;
  }
  return {
    depth,
    stats: async () => ({ ...stats }),
    submit(m) {
      if (!batch) {
        try {
          return Promise.resolve(apply(db, m, policy));
        } catch (error) {
          return Promise.resolve(refusal(error));
        }
      }
      if (queue.length >= limit) {
        depth.refused++;
        return Promise.resolve({ ok: false, reason: "busy" });
      }
      return new Promise((resolve) => {
        queue.push({ m, resolve });
        depth.max = Math.max(depth.max, queue.length);
        if (!scheduled) {
          scheduled = true;
          setImmediate(drain);
        }
      });
    },
  };
}

/** Sends operations to a worker thread that owns the billing connection. At most `limit` wait at once. */
export function threadedService(file, { batch = false, limit = 128, slowMs = 0, busyMs = 2000 } = {}) {
  const depth = { max: 0, refused: 0, restarts: 0 };
  const pending = new Map();
  let worker,
    seq = 0,
    closed = false;
  function start() {
    worker = new Worker(new URL("./ledger-thread.mjs", import.meta.url), { workerData: { file, batch, slowMs, busyMs } });
    worker.on("message", ({ id, r }) => {
      const resolve = pending.get(id);
      pending.delete(id);
      resolve?.(r);
    });
    worker.on("error", () => {});
    worker.on("exit", () => {
      // Whatever the worker had not answered is unknown to the caller, and refused. Its open transaction rolled back.
      for (const resolve of pending.values()) resolve({ ok: false, reason: "unavailable" });
      pending.clear();
      if (closed) return;
      depth.restarts++;
      start();
    });
  }
  start();
  const send = (m) =>
    new Promise((resolve) => {
      const id = ++seq;
      pending.set(id, resolve);
      depth.max = Math.max(depth.max, pending.size);
      worker.postMessage({ id, m });
    });
  return {
    depth,
    stats: () => send({ op: "stats" }),
    submit(m) {
      if (pending.size >= limit) {
        depth.refused++;
        return Promise.resolve({ ok: false, reason: "busy" });
      }
      return send(m);
    },
    close() {
      closed = true;
      return worker.terminate();
    },
  };
}
