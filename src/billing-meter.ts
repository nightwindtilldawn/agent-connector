import type { PaidSource } from "./billing-types.ts";

// Trusted Connector-managed transports only. Bind the engine-supplied id to
// exactly one turn. read must never launch work or fund an account. At is
// the provider observation time, not the time we retrieved a cached sample.
export interface Reading {
  id: string;
  source: PaidSource;
  currency: "USD";
  kind: "estimate" | "actual"; // actual means a definitive final charge for this id
  cents: number;
  at: number;
}
export interface Meter {
  sources: readonly PaidSource[];
  guaranteed?: readonly PaidSource[];
  read(id: string, signal: AbortSignal): Promise<Reading>;
  cancel(id: string): Promise<void>;
}
export function fresh(at: number) {
  const age = Date.now() - at;
  return Number.isSafeInteger(at) && age >= 0 && age < 10000;
}
export async function readMeter(meter: Meter, id: string, source: PaidSource): Promise<Reading | undefined> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  try {
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        resolve(undefined);
        abort.abort();
      }, 3000);
    });
    const r = await Promise.race([meter.read(id, abort.signal), timeout]);
    if (
      r &&
      Object.keys(r).length === 6 &&
      r.id === id &&
      r.source === source &&
      r.currency === "USD" &&
      // Historical final charges can arrive after a disconnect. They are
      // matched to the reservation's original time and id, never used for admission.
      (r.kind === "actual" ? Number.isSafeInteger(r.at) && r.at <= Date.now() : r.kind === "estimate" && fresh(r.at)) &&
      Number.isSafeInteger(r.cents) &&
      r.cents >= 0
    )
      return r;
  } catch {
    /* Losing usage telemetry is a stop condition. */
  } finally {
    clearTimeout(timer);
  }
  return undefined;
}

// Continue asking for the actual charge after requesting cancellation.
// No cancellation acknowledgement, timeout or restart releases a reservation.
export function watch(
  meter: Meter,
  id: string,
  source: PaidSource,
  observe: (sample?: Reading) => "continue" | "stop" | "done",
  log: (result: string) => void,
  recover: boolean,
) {
  let stopping = false,
    done = false;
  function stop() {
    if (stopping || done) return;
    stopping = true;
    try {
      observe();
    } catch {
      /* Even a ledger failure must trigger cancellation. */
    }
    void Promise.resolve()
      .then(() => meter.cancel(id))
      .then(
        () => log("requested"),
        () => log("unconfirmed"),
      )
      .catch(() => {});
  }
  async function tick() {
    const reading = await readMeter(meter, id, source);
    try {
      const action = observe(reading);
      if (action === "done") {
        done = true;
        return;
      }
      if (action === "stop") stop();
    } catch {
      stop();
    }
    setTimeout(tick, stopping ? 5000 : 1000).unref();
  }
  if (recover) stop();
  setTimeout(tick, 1000).unref();
  return stop;
}
