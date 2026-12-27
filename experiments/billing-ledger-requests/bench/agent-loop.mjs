// What one agent does in a run, apart from how it reaches the ledger. Kept separate so its window rules can be tested.

// Integer-safe hash of (seed, request number, field): the same trace whatever was refused or how fast answers came.
export function draw(seed, n, salt, k) {
  let x = (Math.imul(seed, 0x9e3779b1) ^ Math.imul(n, 0x85ebca6b) ^ Math.imul(salt, 0xc2b2ae35)) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x7feb352d);
  x = Math.imul(x ^ (x >>> 15), 0x846ca68b);
  return ((x ^ (x >>> 16)) >>> 0) % k;
}
const retryable = (r) => !r.ok && (r.reason === "busy" || r.reason === "unavailable" || r.reason === "connection");

/**
 * Window rules:
 * - a scheduled slot that is already a whole period late is skipped and counted as missed, never run late. That is
 *   checked before waiting for the slot and again after waking, because a wait can oversleep;
 * - the cutoff is checked before every request, so nothing starts at or after `endAt`;
 * - latency runs from the slot's scheduled time (from the call, when there is no schedule) to the answer;
 * - an answer at or after the cutoff is counted as late, apart from answers inside the window;
 * - every hold is settled whatever the time, and settlements begun after the cutoff are drain;
 * - a timer can wake a moment before its deadline, so every wait is a wait until the clock shows the deadline. No
 *   request starts before its slot, and no latency is negative.
 */
export async function agentLoop({ call, post, wait, m, name, now = Date.now }) {
  const w = m.workload;
  const size = w.burst || 1;
  let n = 0;
  const out = {
    name,
    okMs: [],
    refusedMs: [],
    settleMs: [],
    started: 0,
    missed: 0,
    accepted: 0,
    acceptedLate: 0,
    refused: 0,
    refusedLate: 0,
    forwards: 0,
    cycles: 0,
    anomalies: 0,
    reasons: {},
    mix: { shared: 0, duplicateAdmits: 0, duplicateReceipts: 0, duplicateRetryable: 0 },
    drainMs: 0,
  };
  const until = async (deadline) => {
    while (now() < deadline) await wait(Math.max(1, deadline - now()));
  };
  await until(m.startAt);
  for (let slot = 0; ; slot++) {
    let scheduled;
    if (w.periodMs) {
      scheduled = m.startAt + (m.phaseMs ?? 0) + slot * w.periodMs;
      if (scheduled >= m.endAt) break;
      if (now() >= scheduled + w.periodMs) {
        out.missed += size;
        continue;
      }
      await until(scheduled);
      // The wait itself can oversleep by a whole period. Then this slot is missed too, and the next one is looked at.
      if (now() >= scheduled + w.periodMs) {
        out.missed += size;
        continue;
      }
    }
    if (now() >= m.endAt) {
      if (w.periodMs) out.missed += size;
      else break;
      continue;
    }
    const held = [];
    await Promise.all(
      Array.from({ length: size }, async () => {
        // Checked per request: with a blocking writer the items of one burst run one after another.
        if (now() >= m.endAt) return out.missed++;
        const i = ++n;
        const shared = draw(m.seed, i, 1, 10) === 0;
        if (shared) out.mix.shared++;
        const request = { task: shared ? m.shared : m.own, attempt: `${name}-${i}`, fingerprint: "f", ceiling: 1 + draw(m.seed, i, 2, 100), owner: name };
        const origin = scheduled ?? now();
        out.started++;
        const result = call({ op: "admit", request });
        // A direct write has already returned. Capture its time before another burst item can block.
        // Still yield so all original calls start before a duplicate. A loopback call returns a promise.
        const returnedAt = typeof result.then === "function" ? undefined : now();
        const r = await result;
        const answered = returnedAt ?? now();
        const late = answered >= m.endAt;
        if (!r.ok) {
          late ? out.refusedLate++ : out.refused++;
          out.refusedMs.push(answered - origin);
          return (out.reasons[r.reason] = (out.reasons[r.reason] ?? 0) + 1);
        }
        // Only a first admission may be forwarded. A replay means this attempt is already held.
        if (r.replayed) return out.anomalies++;
        late ? out.acceptedLate++ : out.accepted++;
        out.okMs.push(answered - origin);
        out.forwards++;
        held.push({ i, request });
        if (draw(m.seed, i, 3, 20) === 0) {
          out.mix.duplicateAdmits++;
          const again = await call({ op: "admit", request }); // a duplicated send
          if (retryable(again)) out.mix.duplicateRetryable++;
          else if (!(again.ok && again.replayed)) out.anomalies++;
        }
      }),
    );
    await Promise.all([w.providerMs ? until(now() + w.providerMs) : null, w.events ? post("/event", {}) : null]);
    for (const { i, request: h } of held) {
      const receipt = { task: h.task, attempt: h.attempt, receipt: "r-" + h.attempt, cents: draw(m.seed, i, 4, h.ceiling + 1) };
      const began = now();
      let r = await call({ op: "settle", receipt });
      // A refused settlement is retried with the same receipt: the charge is real whatever the queue says.
      for (let tries = 0; retryable(r) && tries < 500; tries++) {
        await until(now() + 20);
        r = await call({ op: "settle", receipt });
      }
      if (began >= m.endAt) out.drainMs += now() - began;
      else out.settleMs.push(now() - began);
      if (!r.ok) out.anomalies++;
      else if (draw(m.seed, i, 5, 20) === 0) {
        out.mix.duplicateReceipts++;
        const again = await call({ op: "settle", receipt }); // a duplicated receipt
        if (retryable(again)) out.mix.duplicateRetryable++;
        else if (!again.replayed) out.anomalies++;
      }
    }
    out.cycles++;
  }
  return out;
}
