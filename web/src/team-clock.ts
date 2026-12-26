// The one clock of the Team room's ages ("18s ago", "queued 4m"). It ticks once a second, only while something that
// shows an age is on the page, and draws only those parts again. It reads nothing: an age is worked out here from a
// time that the page already has, so watching one costs no request.
import { useSyncExternalStore } from "react";

const heard = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;
let at = 0;

function subscribe(tell: () => void): () => void {
  heard.add(tell);
  if (!timer) {
    at = Date.now();
    timer = setInterval(() => {
      at = Date.now();
      for (const each of heard) each();
    }, 1000);
  }
  return () => {
    heard.delete(tell);
    if (heard.size) return;
    clearInterval(timer);
    timer = undefined;
  };
}
/**
 * While nobody listens the clock stands still, so it is read anew once it is a second old. Between two ticks it is
 * always the same. It isn't rounded: an age is rounded down where it is said, and twice would make it look younger.
 */
const read = (): number => {
  if (!timer && Date.now() - at >= 1000) at = Date.now();
  return at;
};

/** The clock without the page, for its tests. */
export const ticking = { subscribe, read };

/** Now, and never more than a tick old. `fixed`: the time that made-up data says it is. */
export function useNow(fixed?: number): number {
  const now = useSyncExternalStore(subscribe, read, read);
  return fixed ?? now;
}
