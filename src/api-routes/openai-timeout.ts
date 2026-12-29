// Transport timeouts never supply a meter sample or extend a billing hold.
// Start timing inactivity at the paid POST, including the wait for headers.
// Only a validated response.created or nonempty text can reset that timer.
const idleMs = 30_000;
const totalMs = 115_000;

export function gptTimeout(owner: AbortSignal) {
  const timeout = new AbortController();
  const signal = AbortSignal.any([owner, timeout.signal]);
  const start = Date.now();
  let last: number | undefined;
  let idle: NodeJS.Timeout | undefined;
  const total = setTimeout(() => timeout.abort("total"), totalMs);
  function current() {
    // A delayed event loop must not let a late frame revive an expired turn.
    const now = Date.now();
    if (now < start || now - start >= totalMs) timeout.abort("total");
    else if (last !== undefined && (now < last || now - last >= idleMs)) timeout.abort("inactive");
    return !signal.aborted;
  }
  function progress() {
    if (!current()) throw Error("GPT stream expired.");
    last = Date.now();
    clearTimeout(idle);
    idle = setTimeout(() => timeout.abort("inactive"), idleMs);
  }
  return {
    signal,
    expiresAt: start + totalMs,
    current,
    progress,
    drained() {
      if (!current()) throw Error("GPT stream expired.");
      clearTimeout(idle);
      last = undefined;
    },
    close() {
      clearTimeout(idle);
      clearTimeout(total);
    },
  };
}

// Some transports can leave a pending read even after abort. Stop waiting
// without giving late responses a path to report usage or start another send.
export async function untilAbort<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  let cancel: () => void;
  const aborted = new Promise<never>((_, reject) => {
    cancel = () => reject(Error("GPT request stopped."));
    if (signal.aborted) cancel();
    else signal.addEventListener("abort", cancel, { once: true });
  });
  try {
    return await Promise.race([aborted, work]);
  } finally {
    signal.removeEventListener("abort", cancel!);
  }
}
